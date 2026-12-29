// Every language's catalogs cover every key of the built-in plugins' catalogs and the base's, reporting all missing
// keys together rather than stopping at the first, and name no other namespace; every language has a title and
// description of each built-in plugin (`PluginTexts`) and names no other plugin; the sources list every catalog of the
// built-in plugins. The catalogs' functions in each language (plurals, dates, amounts) render through `Translations`.

import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	createHost,
	createLanguage,
	defineFacet,
	type PiRoamPrincipal,
	Server,
	type Translation,
	Translations,
	translationsFacet,
	until,
} from "@earendil-works/pi-roam/v1";
import { messages as backup } from "@earendil-works/pi-roam/v1/backup";
import { messages as docs } from "@earendil-works/pi-roam/v1/docs";
import { messages as search } from "@earendil-works/pi-roam/v1/search";
import { within } from "@earendil-works/pi-roam/v1/testing";
import { messages as thingsPage } from "@earendil-works/pi-roam/v1/things";
import { messages as transcript } from "@earendil-works/pi-roam/v1/transcript";
import { PluginTexts } from "@earendil-works/pi-roam/v1/web";
import { messages as chrome } from "@earendil-works/pi-roam/v1/web/chrome";
import { catalogLoadersFacet } from "../catalog-facet.ts";
import { languages } from "../languages.ts";
import { sources, untranslated } from "../sources.ts";
import translations from "../web.ts";

for (const language of languages)
	describe(language.name, () => {
		it("translates every key of the built-in plugins and the base, and names no other namespace", () => {
			const byNamespace = new Map<string, Translation>(
				language.catalogs.map((catalog) => [catalog.namespace, catalog]),
			);
			assert.equal(byNamespace.size, language.catalogs.length, `one ${language.name} catalog per namespace`);
			for (const catalog of language.catalogs) assert.equal(catalog.locale, language.locale, catalog.namespace);
			for (const source of sources) byNamespace.delete(source.messages.namespace);
			assert.deepEqual([...byNamespace.keys()], [], `${language.name} catalogs must name existing namespaces`);
			const missing = untranslated(language.catalogs).map(
				({ source, key }) => `${source.messages.namespace}.${key}`,
			);
			assert.equal(missing.length, 0, `Untranslated ${language.name} keys:\n${missing.join("\n")}`);
		});

		it("gives every built-in plugin a title and description, and names no other plugin", () => {
			assert.equal(language.pluginTexts.locale, language.locale);
			assert.deepEqual(Object.keys(language.pluginTexts.plugins).sort(), builtInNames());
			for (const [name, words] of Object.entries(language.pluginTexts.plugins))
				assert.ok(
					words.title !== undefined &&
						words.title !== "" &&
						words.description !== undefined &&
						words.description !== "",
					name,
				);
		});

		it("never formats rounded debug durations as 60 seconds", () => {
			const debugCatalog = language.catalogs.find((catalog) => catalog.namespace === "pi.debug");
			assert.ok(debugCatalog !== undefined, `${language.name}: missing pi.debug catalog`);
			const duration = debugCatalog.messages.duration as (ms: number) => string;
			assert.doesNotMatch(duration(299_600), /\b60\b/, `${language.locale}: 299.6s carries to 5 min 0 s`);
			assert.match(duration(299_600), /5.*0/, `${language.locale}: 299.6s -> 5m 0s`);
			assert.doesNotMatch(duration(59_960), /\b60\b/, `${language.locale}: 59.96s carries to 1 min 0 s`);
			assert.match(duration(59_960), /1.*0/, `${language.locale}: 59.96s -> 1m 0s`);
			assert.doesNotMatch(duration(999.6), /1[,.]?000/, `${language.locale}: 999.6ms carries to 1 s`);
		});
	});

it("lists every catalog of the built-in plugins among the sources", () => {
	const files = globSync("*/*messages.ts", { cwd: fileURLToPath(new URL("../..", import.meta.url)) });
	assert.deepEqual(
		sources
			.filter((source) => source.file.startsWith("plugins/"))
			.map((source) => source.file.slice("plugins/".length))
			.sort(),
		files.sort(),
		"include new catalog declarations in sources.ts",
	);
});

it("loads only the document's selected catalog and renders its functions and plugin texts", async (test) => {
	const setLocale = documentLanguage(test);
	const host = createHost<PiRoamPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		onError: (error) => assert.fail(JSON.stringify(error)),
	});
	try {
		const loaded = await host.load(
			[
				{ name: "chord.translations", facet: translationsFacet() },
				catalogLoadersFacet,
				{
					name: "test.plugin-texts",
					facet: defineFacet((host) =>
						host.serve(PluginTexts, {
							compose: (table) =>
								new Map(
									table.flatMap(({ value }) =>
										value.map(({ locale, plugins }) => [locale, new Map(Object.entries(plugins))]),
									),
								),
						}),
					),
				},
				{ name: "pi.translations", facet: translations },
				{
					name: "test.english",
					facet: defineFacet((_host, self) =>
						self.contribute(
							Translations,
							sources.flatMap(({ messages }) => messages.translations),
						),
					),
				},
			],
			context,
		);
		assert.deepEqual(loaded.failed, []);
		const texts = await host.registry(PluginTexts, context);
		const catalogs = await host.registry(Translations, context);
		const available = languages.map(({ locale }) => locale).sort();
		const advertised = await until(
			catalogs,
			(index) => index.locales.length === available.length + 1,
			within("the offered locales", context),
		);
		assert.deepEqual(advertised.locales, ["en", ...available].sort());
		assert.deepEqual([...(advertised.deferred ?? [])].sort(), available);
		assert.deepEqual([...(advertised.catalogs.get(chrome.namespace)?.keys() ?? [])], ["en"]);
		assert.equal(texts.value.size, 0);
		const select = async (locale: string, title: string) => {
			setLocale(locale);
			const index = await until(
				catalogs,
				(value) => value.catalogs.get(chrome.namespace)?.has(locale) === true,
				within(`the ${locale} catalog`, context),
			);
			const words = await until(texts, (value) => value.has(locale), within(`the ${locale} plugin texts`, context));
			assert.deepEqual([...words.keys()], [locale]);
			const translated = words.get(locale);
			assert.deepEqual(
				Object.fromEntries(translated ?? []),
				languages.find((language) => language.locale === locale)?.pluginTexts.plugins,
			);
			assert.equal(translated?.get("pi.markdown-documents")?.title, title);
			assert.deepEqual(
				[...(index.deferred ?? [])].sort(),
				available.filter((other) => other !== locale),
			);
			const active = ["en", locale].sort();
			for (const { messages } of sources) {
				const { namespace } = messages;
				assert.deepEqual([...(index.catalogs.get(namespace)?.keys() ?? [])].sort(), active, namespace);
			}
			return createLanguage(locale, index, (report) => assert.fail(JSON.stringify(report)));
		};
		const language = await select("de", "Markdown-Dokumente");
		assert.equal(chrome.in(language)("language"), "Sprache");
		assert.equal(docs.in(language)("kindTitle"), "Dokumentationswerkzeuge");
		assert.equal(search.in(language)("searchMessagesFor", "Plan"), "Nachrichten nach „Plan“ durchsuchen");
		assert.equal(thingsPage.in(language)("days", 1), "1 Tag");
		assert.equal(thingsPage.in(language)("days", 3), "3 Tage");
		const at = new Date(2026, 10, 3, 14, 5).getTime();
		assert.equal(backup.in(language)("since", at), "Seit 03.11.2026, 14:05");
		const t = transcript.in(language);
		assert.equal(t("costLessThan", 0.01), "<0,01\u00a0$");
		assert.equal(t("costCents", 12.4), "12,40\u00a0$");
		assert.equal(t("costDollars", 100.4), "100\u00a0$");
		assert.equal(t("costCompact", 1_234), "1,2\u00a0Tsd.\u00a0$");
		assert.equal(t("costFigureName", 0.031), "Kosten dieser Sitzung: 0,031\u00a0$");
		const ja = await select("ja", "Markdownドキュメント");
		assert.equal(chrome.in(ja)("language"), "言語");
		assert.equal(thingsPage.in(ja)("days", 1), "1日");
		assert.equal(thingsPage.in(ja)("days", 3), "3日");
		assert.equal(backup.in(ja)("since", at), "2026/11/03 14:05から");
		assert.equal(transcript.in(ja)("costCents", 12.4), "$12.40");
		assert.equal(transcript.in(ja)("costFigureName", 0.031), "このセッションのコスト：$0.031");
		const hans = await select("zh-Hans", "Markdown 文档");
		const hant = await select("zh-Hant", "Markdown 文件");
		assert.equal(chrome.in(hans)("language"), "语言");
		assert.equal(chrome.in(hant)("language"), "語言");
		assert.equal(thingsPage.in(hans)("days", 3), "3 天");
		assert.equal(backup.in(hans)("since", at), "自 2026年11月3日 14:05 起");
		assert.equal(backup.in(hant)("since", at), "自 2026年11月3日 下午2:05 起");
		const fr = await select("fr", "Documents Markdown");
		assert.equal(chrome.in(fr)("language"), "Langue");
		assert.equal(thingsPage.in(fr)("days", 0), "0 jour");
		assert.equal(thingsPage.in(fr)("days", 3), "3 jours");
		assert.equal(backup.in(fr)("since", at), "Depuis le 3 nov. 2026, 14:05");
		assert.equal(transcript.in(fr)("costCents", 12.4), "12,40\u00a0$US");
		const ko = await select("ko", "Markdown 문서");
		assert.equal(chrome.in(ko)("language"), "언어");
		assert.equal(thingsPage.in(ko)("days", 3), "3일");
		assert.equal(backup.in(ko)("since", at), "2026. 11. 3. 오후 2:05부터");
		const es = await select("es", "Documentos Markdown");
		assert.equal(chrome.in(es)("language"), "Idioma");
		assert.equal(thingsPage.in(es)("days", 1), "1 día");
		assert.equal(thingsPage.in(es)("days", 3), "3 días");
		assert.equal(backup.in(es)("since", at), "Desde el 3 nov 2026, 14:05");
		assert.equal(transcript.in(es)("costCents", 12.4), "12,40\u00a0US$");
		setLocale("en");
		const english = await until(
			catalogs,
			(index) => index.deferred?.size === available.length,
			within("the English catalog", context),
		);
		assert.deepEqual([...(english.catalogs.get(chrome.namespace)?.keys() ?? [])], ["en"]);
		await until(texts, (value) => value.size === 0, within("only English plugin texts", context));
	} finally {
		await host.close(context);
	}
});

/** The document's language and the window events the web facet observes, for a Node host. */
function documentLanguage(test: TestContext): (locale: string) => void {
	const root = { lang: "en" };
	const changes = new EventTarget();
	const window = new EventTarget();
	const globals = {
		document: { documentElement: root },
		MutationObserver: class {
			readonly #changed: () => void;
			constructor(changed: () => void) {
				this.#changed = changed;
			}
			observe(): void {
				changes.addEventListener("lang", this.#changed);
			}
			disconnect(): void {
				changes.removeEventListener("lang", this.#changed);
			}
		},
		addEventListener: window.addEventListener.bind(window),
		removeEventListener: window.removeEventListener.bind(window),
	};
	for (const [name, value] of Object.entries(globals)) {
		const previous = Object.getOwnPropertyDescriptor(globalThis, name);
		Object.defineProperty(globalThis, name, { configurable: true, value });
		test.after(() => {
			if (previous === undefined) Reflect.deleteProperty(globalThis, name);
			else Object.defineProperty(globalThis, name, previous);
		});
	}
	return (locale) => {
		root.lang = locale;
		changes.dispatchEvent(new Event("lang"));
	};
}

/** The names of the built-in plugins, from their manifests. */
function builtInNames(): string[] {
	return globSync("*/plugin.json", { cwd: fileURLToPath(new URL("../..", import.meta.url)) })
		.map(
			(file) =>
				(JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")) as { name: string }).name,
		)
		.sort();
}
