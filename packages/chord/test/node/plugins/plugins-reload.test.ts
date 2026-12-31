// Component load and reload on real hosts, including the closure rule and facet lifetimes.

import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "../../../src/context/index.ts";
import { hostKind, int, local, method, remote, str } from "../../../src/contracts/index.ts";
import { ChordHost } from "../../../src/host/host.ts";
import { createHost, defineFacet } from "../../../src/host/index.ts";
import { memoryLinkPair } from "../../../src/link/index.ts";
import { createPlugins, PluginError } from "../../../src/node/plugins/index.ts";
import { constant } from "../../../src/state/index.ts";
import {
	changesOf,
	delivered,
	expectCollected,
	flushed,
	rejection,
	settledHeap,
	transported,
	valuesOf,
} from "../../support.ts";
import { waitFor } from "../../wait-for.ts";
import { component, failedNames, itemPlugin, itemSource, reportOf } from "./plugins-fixtures.ts";
import { HOST_PACKAGES, kindsOf, settleFileEvents, tempRoot, writeFiles, writePlugin } from "./support.ts";

/** The fixtures' contracts, as the `contracts` fixture declares them. */
const Worker = hostKind("test.worker");
const Notes = remote("test.notes", {
	version: 1,
	params: {},
	hostAddress: () => Worker(),
	state: { label: str(), count: int() },
	methods: { add: method(undefined, int()) },
});
const Index = local("test.index", { version: 1, params: {}, members: { label: str() } });
const Item = local("test.item", { version: 1, params: {}, members: { label: str() } });

describe("per plugin at startup", () => {
	it("leaves out a plugin whose build fails, whose evaluation throws or whose setup throws; loads the others and core", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "good", "good");
		await writePlugin(root, "syntax", { "worker.ts": "export default {" });
		await writePlugin(root, "throws", {
			"worker.ts": 'throw new Error("at import");\nexport default {};',
		});
		await writePlugin(root, "setup", {
			"worker.ts":
				'import { defineFacet } from "@earendil-works/chord";\nexport default defineFacet(() => { throw new Error("in setup"); });',
		});
		const { plugins } = await component(root);
		const host = createHost({ onError: () => {} });
		const core = defineFacet((h) => h.serve(Item, () => ({ label: constant("core") })));
		const report = await plugins.load(
			host,
			{ kind: "worker", core: [{ name: "@app/core", facet: core }], modules: HOST_PACKAGES },
			context,
		);
		expect(
			report.failed.map(({ plugin, error }) => [plugin, error instanceof Error ? error.message : error]),
		).toEqual([
			["syntax", expect.stringMatching(/^plugin "syntax": its worker facet failed to build:\nworker\.ts:1:/)],
			["throws", "at import"],
			["setup", 'plugin "setup": in setup'],
		]);
		const Good = local("test.good", { version: 1, params: {}, members: { label: str() } });
		expect((await host.get(Good, {}, context)).label.value).toBe("good");
		expect((await host.get(Item, {}, context)).label.value).toBe("core");
		await host.close(context);
		plugins.close();
	});
});

describe("per plugin at reload", () => {
	/** A host loaded with plugins `a`, `b` and `c` (worker facets), and the component. */
	async function loaded() {
		const root = await tempRoot();
		for (const dir of ["a", "b", "c"]) {
			await itemPlugin(root, dir, `${dir}1`);
		}
		const { plugins } = await component(root);
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules: HOST_PACKAGES }, context);
		const label = async (dir: string) =>
			(await host.get(local(`test.${dir}`, { version: 1, params: {}, members: { label: str() } }), {}, context))
				.label.value;
		return { root, plugins, host, label };
	}

	it("rebuilds one plugin of three: only it changes; the others are passed as the same facets, untouched", async () => {
		const { root, plugins, host, label } = await loaded();
		await itemPlugin(root, "b", "b2");
		const built = await plugins.build(["b"], context);
		expect(built.facets.map(({ plugin, facet }) => [plugin, facet])).toEqual([["b", "worker"]]);
		const report = await plugins.reload(host, built, context);
		expect(report.plugins).toEqual({ added: [], changed: ["b"], removed: [] });
		expect(report.objects).toEqual([{ object: "test.b", kind: "restarted" }]);
		expect([await label("a"), await label("b"), await label("c")]).toEqual(["a1", "b2", "c1"]);
		// Built again unchanged: the same digest, nothing reloaded.
		const again = await plugins.reload(host, await plugins.build(["b"], context), context);
		expect(again.plugins).toEqual({ added: [], changed: [], removed: [] });
		await host.close(context);
		plugins.close();
	});

	it("keeps the loaded facet of a plugin whose build fails or whose evaluation throws; the others apply", async () => {
		const { root, plugins, host, label } = await loaded();
		await writeFiles(join(root, "a"), { "worker.ts": "export default {" });
		await writeFiles(join(root, "b"), { "worker.ts": 'throw new Error("at import");\nexport default {};' });
		await itemPlugin(root, "c", "c2");
		const report = await plugins.reload(host, await plugins.build(["a", "b", "c"], context), context);
		expect(report.plugins).toEqual({ added: [], changed: ["c"], removed: [] });
		expect(failedNames(report)).toEqual(["a", "b"]);
		expect([await label("a"), await label("b"), await label("c")]).toEqual(["a1", "b1", "c2"]);
		await host.close(context);
		plugins.close();
	});

	it("adds a plugin discovered since, removes one no longer there; an added plugin that fails is left out", async () => {
		const { root, plugins, host, label } = await loaded();
		await itemPlugin(root, "d", "d1");
		await writePlugin(root, "e", { "worker.ts": "export default {" });
		await rm(join(root, "c"), { recursive: true });
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value).toMatchObject({ set: true }));
		const built = await plugins.build([], context);
		expect(built.removed).toEqual(["c"]);
		const report = await plugins.reload(host, built, context);
		expect(report.plugins).toEqual({ added: ["d"], changed: [], removed: ["c"] });
		expect(failedNames(report)).toEqual(["e"]);
		expect(await label("d")).toBe("d1");
		await host.close(context);
		plugins.close();
	});

	it("discovers again for a named plugin the watcher has not reported yet: removed, or new", async () => {
		const { root, plugins, host } = await loaded();
		// Built in the same tick as the change, before any file event can arrive: the watcher has marked nothing yet.
		rmSync(join(root, "c"), { recursive: true });
		const removed = await plugins.build(["c"], context);
		expect(removed.removed).toEqual(["c"]);
		expect(Object.keys(removed.plugins)).toEqual([]);
		expect((await plugins.reload(host, removed, context)).plugins.removed).toEqual(["c"]);
		await settleFileEvents();
		mkdirSync(join(root, "f"));
		writeFileSync(join(root, "f", "package.json"), JSON.stringify({ name: "f", type: "module" }));
		writeFileSync(join(root, "f", "worker.ts"), itemSource("f", "f1"));
		const added = await plugins.build(["f"], context);
		expect(Object.keys(added.plugins)).toEqual(["f"]);
		expect((await plugins.reload(host, added, context)).plugins.added).toEqual(["f"]);
		await host.close(context);
		plugins.close();
	});

	it("keeps a consumer edited together with a provider whose new build fails (the closure rule through builds)", async () => {
		const root = await tempRoot();
		const provider = (version: number) =>
			[
				'import { constant, defineFacet, local, int } from "@earendil-works/chord";',
				`export const P = local("test.provider", { version: ${version}, params: {}, members: { n: int() } });`,
				`export default defineFacet((host) => host.serve(P, () => ({ n: constant(${version}) })));`,
			].join("\n");
		const consumer = (version: number) =>
			[
				'import { defineFacet, local, int, str } from "@earendil-works/chord";',
				`const P = local("test.provider", { version: ${version}, params: {}, members: { n: int() } });`,
				'const C = local("test.consumer", { version: 1, params: {}, members: { label: str() } });',
				`export default defineFacet((host) => host.serve(C, (_, self) => ({ label: self.derive([self.get(P, {}).n], ([n]) => "v${version} " + n) })));`,
			].join("\n");
		await writePlugin(root, "provider", { "worker.ts": provider(1) });
		await writePlugin(root, "consumer", { "worker.ts": consumer(1) });
		const { plugins } = await component(root);
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules: HOST_PACKAGES }, context);
		const C = local("test.consumer", { version: 1, params: {}, members: { label: str() } });
		const shown = await host.get(C, {}, context);
		await writeFiles(join(root, "provider"), { "worker.ts": `${provider(2)}\nexport const broken = ;` });
		await writeFiles(join(root, "consumer"), { "worker.ts": consumer(2) });
		const report = await plugins.reload(host, await plugins.build(["provider", "consumer"], context), context);
		expect(failedNames(report)).toEqual(["provider", "consumer"]);
		expect(report.failed[1].error).toHaveProperty(
			"message",
			'plugin "consumer": needs test.provider v2, which plugin "provider" serves on its old code',
		);
		expect(shown.label.value).toBe("v1 1");
		await host.close(context);
		plugins.close();
	});
});

describe("the app's API and required roots (slice 12 §1)", () => {
	it("checks plugins' imports against the app's API, and its required root makes load reject", async () => {
		const app = await tempRoot();
		const user = await tempRoot();
		const facet = (version: string) =>
			`import { defineFacet } from "@acme/app/${version}";\nexport default defineFacet(() => {});`;
		await writePlugin(app, "core", { "worker.ts": facet("v3") });
		await writePlugin(app, "old", { "worker.ts": facet("v1") });
		await writePlugin(user, "mine", { "worker.ts": facet("v1") });
		const modules = { "@acme/app/v3": { defineFacet } };
		const plugins = createPlugins(
			{
				roots: [{ path: app, required: true }, user],
				api: { name: "@acme/app", versions: ["v3"] },
				kinds: kindsOf(modules),
				onError: () => {},
			},
			context,
		);
		const host = createHost({ onError: () => {} });
		const error = await rejection(plugins.load(host, { kind: "worker", core: [], modules }, context));
		assert(error instanceof PluginError);
		expect(error.required.map(({ plugin }) => plugin)).toEqual(["old"]);
		expect(error.failed.map(({ plugin }) => plugin).sort()).toEqual(["mine", "old"]);
		expect(error.required[0].error).toHaveProperty(
			"message",
			expect.stringContaining('"@acme/app/v1": @acme/app/v1 is not available: this app provides v3'),
		);
		await host.close(context);
		plugins.close();
	});

	it("rejects load when a required root is missing, holds a broken package or loses a name to an earlier root (Opus M3)", async () => {
		const facet = 'import { defineFacet } from "@earendil-works/chord";\nexport default defineFacet(() => {});';
		const broken = await tempRoot();
		await writePlugin(broken, "core", { "server.ts": facet });
		await writeFile(join(broken, "core", "package.json"), "{ not json");
		const user = await tempRoot();
		const app = await tempRoot();
		await writePlugin(user, "core", { "server.ts": facet });
		await writePlugin(app, "core", { "server.ts": facet });
		const cases = [
			{ roots: [{ path: broken, required: true }], problem: /package\.json: / },
			{ roots: [{ path: join(broken, "missing"), required: true }], problem: /the required root does not exist/ },
			{ roots: [user, { path: app, required: true }], problem: /plugin "core" is in .* already/ },
		];
		for (const { roots, problem } of cases) {
			const plugins = createPlugins({ roots, kinds: kindsOf(HOST_PACKAGES), onError: () => {} }, context);
			const host = createHost({ onError: () => {} });
			const error = await rejection(
				plugins.load(host, { kind: "server", core: [], modules: HOST_PACKAGES }, context),
			);
			assert(error instanceof PluginError);
			expect(error.problems.map(({ error: why }) => why)).toEqual([expect.stringMatching(problem)]);
			await host.close(context);
			plugins.close();
		}
	});

	it("rebuilds a plugin of another root that copied a file the API publishes, at one apply after its edit (ERNDL-1704)", async () => {
		// The app's package: its plugins' root and, through an `exports` pattern, their contracts as `@acme/app/v3/<p>`.
		const app = await realpath(await tempRoot());
		const contract = (votes: number) =>
			[
				'import { constant, defineFacet, int, local } from "@acme/app/v3";',
				`export const VOTES = ${votes};`,
				'export const Tally = local("polls.tally", { version: 1, params: {}, members: { votes: int() } });',
			].join("\n");
		await writeFiles(app, {
			"package.json": JSON.stringify({
				name: "@acme/app",
				exports: { "./v3/*": { source: "./plugins/*/contract.ts", default: "./dist/plugins/*/contract.js" } },
			}),
			"plugins/package.json": JSON.stringify({ chord: { plugins: ["*"] } }),
			"plugins/polls/contract.ts": contract(1),
			"plugins/polls/worker.ts": [
				'import { constant, defineFacet } from "@acme/app/v3";',
				'import { Tally, VOTES } from "./contract.ts";',
				"export default defineFacet((host) => host.serve(Tally, () => ({ votes: constant(VOTES) })));",
			].join("\n"),
		});
		const user = await tempRoot();
		await writePlugin(user, "shower", {
			"worker.ts": [
				'import { defineFacet, local, str } from "@acme/app/v3";',
				'import { Tally, VOTES } from "@acme/app/v3/polls";',
				'const Shown = local("c.shown", { version: 1, params: {}, members: { label: str() } });',
				"export default defineFacet((host) => host.serve(Shown, (_, self) => ({",
				'  label: self.derive([self.get(Tally, {}).votes], ([votes]) => VOTES + " " + votes),',
				"})));",
			].join("\n"),
		});
		const Shown = local("c.shown", { version: 1, params: {}, members: { label: str() } });
		const modules = { "@acme/app/v3": HOST_PACKAGES["@earendil-works/chord"] };
		await settleFileEvents();
		const plugins = createPlugins(
			{
				roots: [join(app, "plugins"), user],
				api: {
					name: "@acme/app",
					versions: ["v3"],
					files: { dir: app, modules: ["worker"], conditions: ["source"] },
				},
				kinds: kindsOf(modules),
				onError: () => {},
			},
			context,
		);
		await settleFileEvents();
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules }, context);
		const shown = await host.get(Shown, {}, context);
		expect(shown.label.value).toBe("1 1");
		await writeFile(join(app, "plugins", "polls", "contract.ts"), contract(2));
		// Both readers of the edited file: its own plugin and the other root's copy.
		await waitFor(() => expect(plugins.state.value.dirty).toEqual(["polls", "shower"]));
		const rolled = await plugins.apply([plugins.step("worker", host)], context);
		expect(reportOf(rolled.steps[0].hosts).plugins.changed).toEqual(["polls", "shower"]);
		await waitFor(() => expect(shown.label.value).toBe("2 2"));
		await host.close(context);
		plugins.close();
	});
});

describe("plugins whose files move, and removed plugins (slice 12 fix round 2, Sol)", () => {
	it("rebuilds a single-file plugin that gains a same-named directory (the directory wins) without being named", async () => {
		const root = await tempRoot();
		const facet = (label: string) =>
			[
				'import { constant, defineFacet, local, str } from "@earendil-works/chord";',
				'const Item = local("test.hello", { version: 1, params: {}, members: { label: str() } });',
				`export default defineFacet((host) => host.serve(Item, () => ({ label: constant(${JSON.stringify(label)}) })));`,
			].join("\n");
		await writeFiles(root, { "hello.worker.ts": facet("from a file") });
		const { plugins } = await component(root);
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules: HOST_PACKAGES }, context);
		const Hello = local("test.hello", { version: 1, params: {}, members: { label: str() } });
		expect((await host.get(Hello, {}, context)).label.value).toBe("from a file");
		await writePlugin(root, "hello", { "worker.ts": facet("from a directory") });
		await waitFor(() => expect(plugins.state.value.set).toBe(true));
		const built = await plugins.build([], context);
		expect(Object.keys(built.plugins)).toEqual(["hello"]);
		await plugins.rollout([plugins.step("worker", host)], built, context);
		expect((await host.get(Hello, {}, context)).label.value).toBe("from a directory");
		await host.close(context);
		plugins.close();
	});

	it("forgets what a removed plugin's builds read: a change there no longer dirties it", async () => {
		const root = await tempRoot();
		await writePlugin(root, "contracts", { "contract.ts": "export const c = 1;" });
		await writePlugin(root, "user", {
			"worker.ts": 'import { c } from "../contracts/contract.ts";\nexport default { setup: () => c };',
		});
		const { plugins } = await component(root);
		await plugins.build(["user"], context);
		await rm(join(root, "user"), { recursive: true });
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value).toMatchObject({ set: true }));
		// The removal rolled out (no host here): its mark clears.
		await plugins.rollout([], await plugins.build([], context), context);
		expect(plugins.state.value.dirty).toEqual([]);
		await writeFile(join(root, "contracts", "contract.ts"), "export const c = 2;");
		await settleFileEvents();
		// The edit is seen by a verify: what no running facet read dirties nothing.
		await plugins.changedBase(context);
		expect(plugins.state.value.dirty).toEqual([]);
		plugins.close();
	});

	// ERNDL-1548 (ERNDL-1542 round 1, Astra 6): one content digest, another directory for `pluginFile`.
	it("moves a plugin whose winning root's copy is removed to the next root's, its identical script evaluated for the new directory", async () => {
		const [first, second] = [await tempRoot(), await tempRoot()];
		const source = [
			'import { constant, defineFacet, local, str } from "@earendil-works/chord";',
			'import { pluginFile } from "@earendil-works/chord/plugins";',
			'const LocalNotes = local("test.notes", { version: 1, params: {}, members: { file: str() } });',
			'export default defineFacet((host) => host.serve(LocalNotes, () => ({ file: constant(pluginFile("notes.txt")) })));',
		].join("\n");
		for (const root of [first, second]) {
			await writePlugin(root, "reader", { "worker.ts": source });
		}
		await settleFileEvents();
		const plugins = createPlugins(
			{ roots: [first, second], kinds: kindsOf(HOST_PACKAGES), onError: () => {} },
			context,
		);
		const host = createHost({ onError: () => {} });
		const LocalNotes = local("test.notes", { version: 1, params: {}, members: { file: str() } });
		await plugins.load(host, { kind: "worker", core: [], modules: HOST_PACKAGES }, context);
		expect((await host.get(LocalNotes, {}, context)).file.value).toBe(
			join(await realpath(first), "reader", "notes.txt"),
		);
		await rm(join(first, "reader"), { recursive: true });
		await plugins.apply([plugins.step("worker", host)], context);
		expect((await plugins.scripts("worker", context))[0].plugin.root).toBe(await realpath(second));
		expect((await host.get(LocalNotes, {}, context)).file.value).toBe(
			join(await realpath(second), "reader", "notes.txt"),
		);
		await host.close(context);
		plugins.close();
	});
});

describe("copied contracts and removed plugins (ERNDL-1292, D98 Q3, D60 Q-13)", () => {
	/** The polls plugin's contract file: a contract of version `version` and data labelled `label`. */
	const pollsContract = (version: number, label: string) =>
		[
			'import { int, local } from "@earendil-works/chord";',
			`export const Tally = local("polls.tally", { version: ${version}, params: {}, members: { votes: int() } });`,
			`export const PollsInfo = { name: "polls.poll", label: ${JSON.stringify(label)} };`,
		].join("\n");
	const Shown = local("c.shown", { version: 1, params: {}, members: { label: str() } });

	/** A facet serving `Shown`, labelled with the polls data's label and its contract's version (from its copy). */
	const showsPolls = [
		'import { constant, defineFacet, local, str } from "@earendil-works/chord";',
		'import { PollsInfo, Tally } from "../polls/contract.ts";',
		'const Shown = local("c.shown", { version: 1, params: {}, members: { label: str() } });',
		'export default defineFacet((host) => host.serve(Shown, () => ({ label: constant(PollsInfo.label + " v" + Tally.version) })));',
	].join("\n");

	it("matches a copied contract by name across two importers' copies; one apply of it rebuilds both", async () => {
		const a = await tempRoot();
		await writePlugin(a, "polls", { "contract.ts": pollsContract(1, "first") });
		// Each importer inlines its own copy of the contract: the server of the contract and its user share no object.
		await writePlugin(a, "counter", {
			"worker.ts": [
				'import { constant, defineFacet } from "@earendil-works/chord";',
				'import { Tally } from "../polls/contract.ts";',
				"export default defineFacet((host) => host.serve(Tally, () => ({ votes: constant(Tally.version * 10) })));",
			].join("\n"),
		});
		await writePlugin(a, "shower", {
			"worker.ts": [
				'import { defineFacet, local, str } from "@earendil-works/chord";',
				'import { PollsInfo, Tally } from "../polls/contract.ts";',
				'const Shown = local("c.shown", { version: 1, params: {}, members: { label: str() } });',
				"export default defineFacet((host) => host.serve(Shown, (_, self) => ({",
				'  label: self.derive([self.get(Tally, {}).votes], ([votes]) => PollsInfo.label + " " + votes),',
				"})));",
			].join("\n"),
		});
		const { plugins } = await component(a);
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules: HOST_PACKAGES }, context);
		const copies = (await plugins.scripts("worker", context)).map(({ built }) =>
			built.kind === "script" ? built.copied.map((file) => basename(file)) : [],
		);
		expect(copies).toEqual([["contract.ts"], ["contract.ts"]]);
		const shown = await host.get(Shown, {}, context);
		expect(shown.label.value).toBe("first 10");
		await writeFile(join(a, "polls", "contract.ts"), pollsContract(2, "second"));
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value.dirty).toEqual(["counter", "shower"]));
		const rolled = await plugins.apply([plugins.step("worker", host)], context);
		expect(reportOf(rolled.steps[0].hosts).plugins.changed).toEqual(["counter", "shower"]);
		expect(failedNames(reportOf(rolled.steps[0].hosts))).toEqual([]);
		// The old attempt of the reader serves until its successor's request of the new contract binds (a restart).
		await waitFor(() => expect(shown.label.value).toBe("second 20"));
		await host.close(context);
		plugins.close();
	});

	it("builds again what copied a removed plugin's file, unnamed: it fails naming the file, keeps its facet, stays dirty", async () => {
		const a = await tempRoot();
		const facet = 'import { defineFacet } from "@earendil-works/chord";\nexport default defineFacet(() => {});';
		await writePlugin(a, "polls", { "contract.ts": pollsContract(1, "first"), "server.ts": facet });
		await writePlugin(a, "near", { "server.ts": showsPolls });
		const { plugins } = await component(a);
		const server = createHost({ onError: () => {} });
		await plugins.load(server, { kind: "server", core: [], modules: HOST_PACKAGES }, context);
		const steps = [plugins.step("server", server)];
		// The plugin goes with its folder: the readers rule builds and marks its reader though nothing named it (the
		// build runs before any event of the removal).
		rmSync(join(a, "polls"), { recursive: true });
		const built = await plugins.build(["polls"], context);
		expect(built.removed).toEqual(["polls"]);
		expect(built.facets.map((entry) => [entry.plugin, entry.kind === "failed" ? entry.errors : []])).toEqual([
			["near", [expect.stringMatching(/^server\.ts:2:34: Could not resolve "\.\.\/polls\/contract\.ts"/)]],
		]);
		const rolled = await plugins.rollout(steps, built, context);
		expect(rolled.steps.map(({ hosts }) => failedNames(reportOf(hosts)))).toEqual([["near"]]);
		expect((await server.get(Shown, {}, context)).label.value).toBe("first v1");
		expect(plugins.state.value.dirty).toEqual(["near"]);
		// The plugin returns: the next apply builds its reader again, and its mark clears.
		// The apply discovers it again whatever the scans saw: made again at once, a folder can keep its identity.
		await writePlugin(a, "polls", { "contract.ts": pollsContract(2, "back"), "server.ts": facet });
		await settleFileEvents();
		const back = await plugins.apply(steps, context);
		expect(back.steps.map(({ hosts }) => reportOf(hosts).plugins.changed)).toEqual([["near"]]);
		expect((await server.get(Shown, {}, context)).label.value).toBe("back v2");
		expect(plugins.state.value.dirty).toEqual([]);
		await server.close(context);
		plugins.close();
	});
});

describe("GC", () => {
	it("collects old facets over 200 reloads; the heap stays flat after warm-up", async () => {
		const root = await tempRoot();
		const made: WeakRef<object>[] = [];
		const probe = {
			made: (closure: object) => {
				made.push(new WeakRef(closure));
			},
		};
		const source = (label: string) =>
			[
				'import { constant, defineFacet, local, str } from "@earendil-works/chord";',
				'import { made } from "@test/probe";',
				'const Item = local("test.gc", { version: 1, params: {}, members: { label: str() } });',
				// A closure per evaluation, which only this evaluation's code holds.
				`const state = { label: ${JSON.stringify(label)}, big: new Array(10_000).fill(${JSON.stringify(label)}) };`,
				"made(state);",
				"export default defineFacet((host) => host.serve(Item, () => ({ label: constant(state.label) })));",
			].join("\n");
		await writePlugin(root, "gc", { "worker.ts": source("a") });
		const modules = { ...HOST_PACKAGES, "@test/probe": probe };
		const plugins = createPlugins({ roots: [root], kinds: kindsOf(modules), onError: () => {} }, context);
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules }, context);
		const first = await plugins.build(["gc"], context);
		await writeFiles(join(root, "gc"), { "worker.ts": source("b") });
		const second = await plugins.build(["gc"], context);
		const reload = async (count: number) => {
			for (let i = 0; i < count; i++) {
				await plugins.reload(host, i % 2 === 0 ? second : first, context);
			}
		};
		await reload(20);
		const warm = await settledHeap();
		await reload(200);
		const after = await settledHeap();
		expect(after - warm).toBeLessThan(2 * 1024 * 1024);
		await expectCollected(...made.slice(0, made.length - 2));
		await host.close(context);
		plugins.close();
	});
});

describe("end to end: a server and a worker", () => {
	it("loads plugin directories, rolls an edit out (server, then worker), and keeps a broken edit old on both", async () => {
		type P = { readonly kind: "server" } | { readonly kind: "worker" };
		const root = await tempRoot(["contracts", "notes"]);
		const { plugins } = await component(root);
		const [up, down] = memoryLinkPair();
		const worker = createHost<P>({ address: Worker(), principal: { kind: "worker" }, onError: () => {} });
		worker.connect(up, { principal: { kind: "server" } }, context);
		const server = createHost<P>({ principal: { kind: "server" }, onError: () => {} });
		server.route(
			Worker,
			{ authorize: () => true, resolve: async () => ({ link: down, principal: { kind: "worker" } }) },
			context,
		);
		await plugins.load(worker, { kind: "worker", core: [], modules: HOST_PACKAGES }, context);
		await plugins.load(server, { kind: "server", core: [], modules: HOST_PACKAGES }, context);
		const notes = await server.get(Notes, {}, context);
		const index = await server.get(Index, {}, context);
		expect([notes.label.value, index.label.value]).toEqual(["v1", "v1"]);
		await notes.add(context);
		const frames = changesOf(await notes.label.watch(context));
		const steps = [plugins.step("server", server), plugins.step("worker", worker)];

		await writeFile(join(root, "notes", "label.ts"), 'export const label = "v2";\n');
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value).toMatchObject({ dirty: ["notes"] }));
		const rolled = await plugins.rollout(steps, await plugins.build(plugins.state.value.dirty, context), context);
		expect(
			rolled.steps.map(({ name, hosts }) => [name, reportOf(hosts).plugins.changed, reportOf(hosts).objects]),
		).toEqual([
			["server", ["notes"], [{ object: "test.index", kind: "restarted" }]],
			["worker", ["notes"], [{ object: "test.notes", kind: "restarted" }]],
		]);
		await transported();
		await delivered();
		expect(valuesOf(frames)).toEqual(["v2"]);
		expect([notes.label.value, notes.count.value, index.label.value]).toEqual(["v2", 1, "v2"]);
		expect(plugins.state.value).toMatchObject({ dirty: [] });

		await writeFile(join(root, "notes", "label.ts"), "export const label = ;\n");
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value).toMatchObject({ dirty: ["notes"] }));
		const broken = await plugins.rollout(steps, await plugins.build(plugins.state.value.dirty, context), context);
		expect(broken.steps.map(({ name, hosts }) => [name, failedNames(reportOf(hosts))])).toEqual([
			["server", ["notes"]],
			["worker", ["notes"]],
		]);
		await transported();
		expect([notes.label.value, index.label.value, notes.state.value]).toEqual(["v2", "v2", { kind: "live" }]);
		expect(plugins.state.value).toMatchObject({ dirty: ["notes"] });
		await server.close(context);
		await worker.close(context);
		plugins.close();
	});
});

describe("fix round 1", () => {
	it("serializes reloads of one host: two started together keep both changes (Astra, Sol, Opus S1)", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		await itemPlugin(root, "b", "b1");
		const { plugins } = await component(root);
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules: HOST_PACKAGES }, context);
		await itemPlugin(root, "a", "a2");
		const builtA = await plugins.build(["a"], context);
		await itemPlugin(root, "b", "b2");
		const builtB = await plugins.build(["b"], context);
		const reports = await Promise.all([plugins.reload(host, builtA, context), plugins.reload(host, builtB, context)]);
		expect(reports.map(({ plugins: { changed } }) => changed)).toEqual([["a"], ["b"]]);
		const label = async (dir: string) =>
			(await host.get(local(`test.${dir}`, { version: 1, params: {}, members: { label: str() } }), {}, context))
				.label.value;
		expect([await label("a"), await label("b")]).toEqual(["a2", "b2"]);
		await host.close(context);
		plugins.close();
	});

	it("applies the removals of the build it was given, never a later discovery's (Astra)", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		await itemPlugin(root, "b", "b1");
		const { plugins } = await component(root);
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules: HOST_PACKAGES }, context);
		await itemPlugin(root, "a", "a2");
		const first = await plugins.build(["a"], context);
		await rm(join(root, "b"), { recursive: true });
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value).toMatchObject({ set: true }));
		const later = await plugins.build([], context);
		expect([first.removed, later.removed]).toEqual([[], ["b"]]);
		const report = await plugins.reload(host, first, context);
		expect(report.plugins).toEqual({ added: [], changed: ["a"], removed: [] });
		expect((await plugins.reload(host, later, context)).plugins.removed).toEqual(["b"]);
		await host.close(context);
		plugins.close();
	});

	it("adopts what a reload committed when its wait aborts after the commit: a later reload keeps it (Astra)", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		await itemPlugin(root, "b", "b1");
		const { plugins } = await component(root);
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules: HOST_PACKAGES }, context);
		const FirstItem = local("test.a", { version: 1, params: {}, members: { label: str() } });
		const item = await host.get(FirstItem, {}, context);
		await itemPlugin(root, "a", "a2");
		const first = await plugins.build(["a"], context);
		// The abort lands right after the reload's commit (its publication batch), while it waits for its report.
		assert(host instanceof ChordHost);
		const { batch } = host;
		const commit = batch.commit.bind(batch);
		const controller = new AbortController();
		const aborting = withAbortSignal(controller.signal, context);
		const hook = vi.spyOn(batch, "commit").mockImplementation((adopt, ctx) => {
			commit(adopt, ctx);
			if (ctx === aborting) {
				controller.abort();
			}
		});
		expect(await rejection(plugins.reload(host, first, aborting))).toMatchObject({
			code: "aborted",
			details: { committed: { added: [], changed: ["a"], removed: [], failed: [] } },
		});
		hook.mockRestore();
		// Restarted: the new attempt goes live once the old one ended.
		await flushed();
		expect(item.label.value).toBe("a2");
		await itemPlugin(root, "b", "b2");
		await plugins.reload(host, await plugins.build(["b"], context), context);
		await flushed();
		expect(item.label.value).toBe("a2");
		await host.close(context);
		plugins.close();
	});

	it("leaves a plugin out of a host whose kind its rebuilt facets no longer have (Opus recheck R1)", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const { plugins } = await component(root);
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules: HOST_PACKAGES }, context);
		// The plugin keeps a server facet only.
		await rm(join(root, "a", "worker.ts"));
		await writeFiles(join(root, "a"), {
			"server.ts": 'import { defineFacet } from "@earendil-works/chord";\nexport default defineFacet(() => {});',
		});
		await waitFor(() => expect(plugins.state.value).toMatchObject({ set: true }));
		const built = await plugins.build(["a"], context);
		expect(built.removed).toEqual([]);
		expect((await plugins.reload(host, built, context)).plugins).toEqual({
			added: [],
			changed: [],
			removed: ["a"],
		});
		await host.close(context);
		plugins.close();
	});

	it("reloads a structured clone of a build as the build itself: it is plain data (Astra)", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const { plugins } = await component(root);
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules: HOST_PACKAGES }, context);
		const item = await host.get(local("test.a", { version: 1, params: {}, members: { label: str() } }), {}, context);
		await itemPlugin(root, "a", "a2");
		await waitFor(() => expect(plugins.state.value).toMatchObject({ dirty: ["a"] }));
		const built = await plugins.build(["a"], context);
		expect((await plugins.reload(host, structuredClone(built), context)).plugins.changed).toEqual(["a"]);
		await flushed();
		expect(item.label.value).toBe("a2");
		// The marks clear only through the build object itself (a copy carries no snapshot).
		const result = await plugins.rollout([plugins.step("worker", host)], structuredClone(built), context);
		expect(result.stopped).toBeUndefined();
		expect(plugins.state.value).toMatchObject({ dirty: ["a"] });
		await host.close(context);
		plugins.close();
	});
});

describe("the reload queues and garbage collection", () => {
	it("lets a rejected new facet go once its report is dropped, the kept old one live (Sol)", async () => {
		const root = await tempRoot();
		const made: WeakRef<object>[] = [];
		const probe = { made: (value: object) => made.push(new WeakRef(value)) };
		const source = (bad: boolean) =>
			[
				'import { constant, defineFacet, int, local } from "@earendil-works/chord";',
				'import { made } from "@test/probe";',
				`const state = { bad: ${bad}, big: new Array(10000).fill("payload") };`,
				"made(state);",
				'const Type = local("test.failed-gc", { version: 1, params: {}, members: { n: int() } });',
				"export default defineFacet((h) => {",
				'\tif (state.bad) throw new Error("bad setup");',
				"\th.serve(Type, () => ({ n: constant(state.big.length) }));",
				"});",
			].join("\n");
		const dir = await writePlugin(root, "failed", { "worker.ts": source(false) });
		const modules = { ...HOST_PACKAGES, "@test/probe": probe };
		const plugins = createPlugins({ roots: [root], kinds: kindsOf(modules), onError: () => {} }, context);
		const host = createHost({ onError: () => {} });
		await plugins.load(host, { kind: "worker", core: [], modules }, context);
		await writeFiles(dir, { "worker.ts": source(true) });
		const built = await plugins.build(["failed"], context);
		// The report (its failure's error holds the new facet's closure) is dropped here; the queues must not keep it.
		expect((await plugins.reload(host, built, context)).failed.map(({ plugin }) => plugin)).toEqual(["failed"]);
		await expectCollected(made[1]);
		expect(made[0].deref()).toBeDefined();
		await host.close(context);
		plugins.close();
	});
});
