// Advertises the supported locales without their texts, then loads the page's active catalog (and plugin titles).

import {
	contribute,
	defineFacet,
	reportError,
	type Translation,
	Translations,
	untilAborted,
} from "@earendil-works/pi-roam/v1";
import { PluginTexts, type PluginTextsEntry } from "@earendil-works/pi-roam/v1/web";
import { CatalogLoaders, followCatalog, translationsPlugin } from "./catalog-loaders.ts";

export default defineFacet((host) => {
	contribute(host, translationsPlugin.id("active-catalog"), (self) => {
		const loaders = self.registry(CatalogLoaders);
		const catalogs = self.writable<readonly Translation[]>([]);
		const texts = self.writable<readonly PluginTextsEntry[]>([]);
		self.contribute(Translations, catalogs);
		self.contribute(PluginTexts, texts);
		self.onLive(async (ctx) => {
			const available = loaders.value;
			const advertised: readonly Translation[] = [...available.keys()].map((locale) => ({
				namespace: translationsPlugin.name,
				locale,
				messages: {},
				deferred: true,
			}));
			// The host already follows LocaleChoice and navigator.languages. Its resolved tag covers live changes
			// from another tab and aliases such as zh-TW without resolving the preferences a second time.
			const root = document.documentElement;
			const active = followCatalog(
				available,
				() => navigator.onLine,
				(catalog) => {
					if (ctx.abortSignal?.aborted === true) return;
					if (catalog === undefined) {
						catalogs.set(advertised);
						texts.set([]);
					} else if (root.lang === catalog.locale) {
						catalogs.set([...advertised.filter((entry) => entry.locale !== catalog.locale), ...catalog.catalogs]);
						texts.set([catalog.pluginTexts]);
					}
				},
				(locale, error) => reportError(`translations: could not load ${locale}`, error, ctx),
			);
			const update = () => active.select(root.lang);
			const changes = new MutationObserver(update);
			changes.observe(root, { attributes: true, attributeFilter: ["lang"] });
			addEventListener("online", active.reconnected);
			try {
				update();
				await untilAborted(ctx);
			} finally {
				active.stop();
				removeEventListener("online", active.reconnected);
				changes.disconnect();
			}
		});
	});
});
