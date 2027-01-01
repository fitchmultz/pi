import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as hostPiAi from "@earendil-works/pi-ai/compat";
import * as hostPiTui from "@earendil-works/pi-tui";
import * as hostTypebox from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearExtensionCache, loadExtensions } from "../src/core/extensions/loader.ts";
import * as hostPiCodingAgent from "../src/index.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function runSdk(cwd: string, script: string, sdk = "bundle") {
	const entrypoints = new Map([
		["source", "../src/index.ts"],
		["unbundled", "../dist/index.js"],
	]);
	const sdkUrl = new URL(entrypoints.get(sdk) ?? "../dist/bundle/index.js", import.meta.url).href;
	execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`import assert from "node:assert/strict";
		import { writeFileSync } from "node:fs";
		import * as hostSdk from ${JSON.stringify(sdkUrl)};
		const load = (...paths) => hostSdk.discoverAndLoadExtensions(paths, process.cwd(), process.cwd());
		${script}`,
		],
		{ cwd },
	);
}

function runBundledSdk(cwd: string, script: string) {
	runSdk(cwd, script);
}

const reloadPublicationFixture = `
	import { mkdirSync } from "node:fs";
	import { join } from "node:path";
	const { DefaultResourceLoader, SessionManager, createAgentSession } = hostSdk;
	const sessions = [];
	const gates = new Map();
	globalThis.pauseFactory = async revision => {
		const gate = gates.get(revision);
		gate?.started();
		await gate?.wait;
	};
	function fixture(name) {
		const cwd = join(process.cwd(), name);
		const agentDir = join(cwd, "agent");
		mkdirSync(agentDir, { recursive: true });
		const entry = join(cwd, "version.mjs");
		function write(revision) {
			writeFileSync(entry, \`export default async pi => {
				await globalThis.pauseFactory(\${revision});
				pi.registerTool({
					name: "cache_revision", label: "Revision", description: "Read the imported revision",
					parameters: { type: "object", properties: {} },
					async execute() { return { content: [{ type: "text", text: "\${revision}" }], details: {} }; },
				});
			};\`);
		}
		async function open(options = {}, directory = cwd) {
			const loader = new DefaultResourceLoader({
				cwd: directory, agentDir, additionalExtensionPaths: [entry], ...options,
			});
			await loader.reload();
			assert.deepEqual(loader.getExtensions().errors, []);
			return loader;
		}
		async function openSession(loader) {
			const { session } = await createAgentSession({
				cwd, agentDir, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd),
			});
			sessions.push(session);
			await session.bindExtensions({});
			return session;
		}
		write(0);
		return { cwd, write, open, openSession };
	}
	async function version(loader) {
		const { definition: tool } = loader.getExtensions().extensions[0].tools.get("cache_revision");
		return Number((await tool.execute("probe", {})).content[0].text);
	}
	async function stage(revision, reload) {
		const started = Promise.withResolvers();
		const wait = Promise.withResolvers();
		gates.set(revision, { started: started.resolve, wait: wait.promise, release: wait.resolve });
		const pending = reload();
		await Promise.race([started.promise, pending]);
		return () => {
			gates.delete(revision);
			wait.resolve();
			return pending;
		};
	}
`;

afterEach(() => {
	vi.unstubAllEnvs();
	clearExtensionCache();
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("extension native ESM and CJS host module fallback", () => {
	// #1036: reloads publish in generation order even when both started from the same cache.
	it.each([
		["source", "resource"],
		["source", "session"],
		["bundle", "resource"],
		["bundle", "session"],
	])("publishes the latest successful reload regardless of completion order (%s, %s)", (sdk, kind) => {
		const root = createTempDir("pi-ext-reload-publication-");
		expect(() =>
			runSdk(
				root,
				`${reloadPublicationFixture}
			try {
				const useSession = ${JSON.stringify(kind === "session")};
				for (const order of [[1, 2, 3], [3, 2, 1], [1, 3, 2]]) {
					const { write, open, openSession } = fixture(order.join(""));
					const loaders = [await open(), await open(), await open()];
					const complete = [];
					const reloading = useSession ? await Promise.all(loaders.map(openSession)) : loaders;
					for (const [i, target] of reloading.entries()) {
						write(i + 1);
						complete.push(await stage(i + 1, () => target.reload()));
					}
					let expected = 0;
					for (const revision of order) {
						await complete[revision - 1]();
						assert.equal(await version(loaders[revision - 1]), revision);
						expected = Math.max(expected, revision);
						assert.equal(await version(await open()), expected, "Completion order: " + order.join(","));
					}
				}
			} finally {
				for (const gate of gates.values()) gate.release();
				for (const session of sessions) await session.dispose();
			}`,
				sdk,
			),
		).not.toThrow();
	});

	it.each(["source", "bundle"])("does not publish cancelled, failed, or different-key reloads (%s)", (sdk) => {
		const root = createTempDir("pi-ext-reload-publication-boundaries-");
		expect(() =>
			runSdk(
				root,
				`${reloadPublicationFixture}
			try {
				for (const kind of ["cancelled", "failed"]) {
					const { write, open, openSession } = fixture(kind);
					let fail = false;
					const old = await open();
					const newer = await open({ extensionsOverride(result) {
						if (fail) throw new Error(kind);
						return result;
					} });
					const session = await openSession(newer);
					write(1);
					const publish = await stage(1, () => old.reload());
					write(2);
					const abort = await stage(2, () => kind === "cancelled"
						? session.reload({ beforeRetire() { throw new Error(kind); } })
						: newer.reload());
					fail = kind === "failed";
					await publish();
					await assert.rejects(abort(), new RegExp(kind));
					assert.equal(await version(await open()), 1, kind);
				}
				for (const key of ["cwd", "mode"]) {
					const { cwd, write, open } = fixture(key);
					const otherCwd = key === "cwd" ? join(cwd, "other") : cwd;
					mkdirSync(otherCwd, { recursive: true });
					const other = { trackLoadedSources: key !== "mode" };
					const earlier = await open(other, otherCwd);
					const later = await open();
					write(1);
					const publish = await stage(1, () => earlier.reload());
					write(2);
					const finish = await stage(2, () => later.reload());
					await publish();
					await finish();
					assert.equal(await version(later), 2);
					assert.equal(await version(await open(other, otherCwd)), 1, key);
				}
			} finally {
				for (const gate of gates.values()) gate.release();
				for (const session of sessions) await session.dispose();
			}`,
				sdk,
			),
		).not.toThrow();
	});

	it("does not publish a staged reload across a clear while the cache is empty", () => {
		const loaderModule = new URL("../src/core/extensions/loader.ts", import.meta.url).href;
		expect(() =>
			runSdk(
				createTempDir("pi-ext-reload-publication-clear-"),
				`${reloadPublicationFixture}
			const { clearExtensionCache } = await import(${JSON.stringify(loaderModule)});
			const { write, open } = fixture("explicit-clear");
			const loader = await open();
			clearExtensionCache();
			write(1);
			const finish = await stage(1, () => loader.reload());
			clearExtensionCache();
			await finish();
			assert.equal(await version(loader), 1);
			write(2);
			assert.equal(await version(await open()), 2);`,
				"source",
			),
		).not.toThrow();
	});

	// #670: native import wraps a transpiled CommonJS default in module.exports.
	it("runs a compiled CommonJS default factory before evaluating the next extension", () => {
		const root = createTempDir("pi-ext-order-");
		writeFileSync(
			join(root, "first.cjs"),
			`exports.__esModule = true;
			exports.default = async () => { await Promise.resolve(); globalThis.ready = true; };`,
		);
		writeFileSync(
			join(root, "second.mjs"),
			`if (!globalThis.ready) throw Error("factory not ready");
			export default () => {};`,
		);
		expect(() =>
			runBundledSdk(root, `assert.deepEqual((await load("first.cjs", "second.mjs")).errors, []);`),
		).not.toThrow();
	});

	it.each([
		["extension.ts", "await Promise.resolve(); JSON.parse('{'); export default () => {};"],
		["extension.cjs", "JSON.parse('{');"],
		["extension.mjs", "await Promise.resolve(); throw new SyntaxError('extension error');"],
		["extension.cjs", "throw new SyntaxError('extension error');"],
	])("evaluates %s only once when its top level throws SyntaxError", (name, code) => {
		const root = createTempDir("pi-ext-syntax-");
		writeFileSync(join(root, "package.json"), '{"type":"module"}');
		writeFileSync(join(root, name), `globalThis.runs++; ${code}`);
		expect(() =>
			runBundledSdk(
				root,
				`globalThis.runs = 0;
			const { errors } = await load(${JSON.stringify(name)});
			assert.match(errors[0].error, /JSON|extension error/);
			assert.equal(globalThis.runs, 1);`,
			),
		).not.toThrow();
	});

	it.each([
		["extension.ts", "function decorate() {};\n@decorate class Example {}\nexport default () => {};"],
		["extension.cjs", "export default () => {};"],
	])("still transpiles %s when Node cannot parse the module", (name, code) => {
		const root = createTempDir("pi-ext-parse-");
		writeFileSync(join(root, "package.json"), '{"type":"module"}');
		writeFileSync(join(root, name), code);
		expect(() =>
			runBundledSdk(root, `assert.deepEqual((await load(${JSON.stringify(name)})).errors, []);`),
		).not.toThrow();
	});

	it("still loads a named CommonJS export that Node cannot link statically", () => {
		const root = createTempDir("pi-ext-link-");
		writeFileSync(join(root, "dep.cjs"), 'module.exports = Object.fromEntries([["factory", () => {}]]);');
		writeFileSync(join(root, "extension.ts"), 'import { factory } from "./dep.cjs"; export default factory;');
		expect(() => runBundledSdk(root, `assert.deepEqual((await load("extension.ts")).errors, []);`)).not.toThrow();
	});

	it("falls back when require links an ES module to a computed CommonJS export", () => {
		const root = createTempDir("pi-ext-require-link-");
		mkdirSync(join(root, "node_modules"));
		const require = createRequire(import.meta.url);
		symlinkSync(dirname(require.resolve("picocolors/package.json")), join(root, "node_modules/picocolors"), "dir");
		writeFileSync(join(root, "helper.mjs"), 'import { bold } from "picocolors"; export const text = bold("ok");');
		writeFileSync(
			join(root, "extension.cjs"),
			'const {text} = require("./helper.mjs"); module.exports = () => { globalThis.text = text; };',
		);
		expect(() =>
			runBundledSdk(
				root,
				`assert.deepEqual((await load("extension.cjs")).errors, []); assert.ok(globalThis.text.includes("ok"));`,
			),
		).not.toThrow();
	});

	it("unwraps a CommonJS default without __esModule, and rejects an ES module exporting a nested default", () => {
		const root = createTempDir("pi-ext-default-");
		writeFileSync(join(root, "extension.cjs"), "exports.default = () => { globalThis.ran = true; };");
		writeFileSync(join(root, "extension.mjs"), "export default { default: () => {} };");
		expect(() =>
			runBundledSdk(
				root,
				`
			assert.deepEqual((await load("extension.cjs")).errors, []);
			assert.equal(globalThis.ran, true);
			assert.match((await load("extension.mjs")).errors[0].error, /valid factory/);`,
			),
		).not.toThrow();
	});

	it("resolves symlinked .js-to-.ts imports to the same module", () => {
		const root = createTempDir("pi-ext-alias-");
		writeFileSync(join(root, "real.ts"), "export const singleton = {};");
		symlinkSync("real.ts", join(root, "alias.ts"));
		writeFileSync(
			join(root, "extension.ts"),
			`import { singleton } from "./real.js";
			import { singleton as alias } from "./alias.js";
			export default () => { globalThis.same = singleton === alias; };`,
		);
		expect(() =>
			runBundledSdk(
				root,
				`assert.deepEqual((await load("extension.ts")).errors, []);
			assert.equal(globalThis.same, true);`,
			),
		).not.toThrow();
	});

	it("loads edited entrypoints, relative imports and file URL imports on repeated SDK discovery", () => {
		const root = createTempDir("pi-ext-discover-");
		writeFileSync(join(root, "package.json"), '{"type":"module","imports":{"#helper":"./static.ts"}}');
		expect(() =>
			runBundledSdk(
				root,
				`for (const revision of [1, 2, 3]) {
			writeFileSync("static.ts", "export default { revision: " + revision + " };");
			writeFileSync("dynamic.ts", "export default " + revision);
			writeFileSync("extension.ts", \`import value from "./static.ts";
				import packageValue from "#helper";
				const dynamic = await import(new URL("./dynamic.ts", import.meta.url).href);
				export default () => {
					globalThis.versions = [\${revision}, value.revision, dynamic.default, packageValue.revision, value === packageValue];
				};\`);
			assert.deepEqual((await load("extension.ts")).errors, []);
			assert.deepEqual(globalThis.versions, [revision, revision, revision, revision, true]);
		}`,
			),
		).not.toThrow();
	});

	it.each(["source", "unbundled", "bundle"])("loads concurrent discoveries of the same CommonJS entry (%s)", (sdk) => {
		const root = createTempDir("pi-ext-cjs-overlap-");
		writeFileSync(
			join(root, "entry.cjs"),
			"globalThis.evaluations = (globalThis.evaluations ?? 0) + 1; module.exports = () => { globalThis.factories = (globalThis.factories ?? 0) + 1; };",
		);
		expect(() =>
			runSdk(
				root,
				`const results = await Promise.all([load("entry.cjs"), load("entry.cjs")]);
				assert.deepEqual(results.map(result => result.errors), [[], []]);
				assert.equal(globalThis.factories, 2);
				assert.equal(globalThis.evaluations, 1);
				assert.deepEqual((await load("entry.cjs")).errors, []);
				assert.equal(globalThis.evaluations, 2);`,
				sdk,
			),
		).not.toThrow();
	});

	it.each(["source", "unbundled", "bundle"])(
		"keeps overlapping CommonJS default exports with their own version (%s)",
		(sdk) => {
			const root = createTempDir("pi-ext-cjs-default-overlap-");
			writeFileSync(join(root, "seed.mjs"), "export default () => {};");
			writeFileSync(join(root, "helper.cjs"), "module.exports = 1;");
			writeFileSync(
				join(root, "entry.cjs"),
				`const version = require("./helper.cjs");
			if (version === 1) globalThis.saveHelper();
			module.exports = { default: pi => pi.registerTool({
				name: "version_" + version, label: "Version", description: "Report the loaded helper version",
				parameters: { type: "object", properties: {} },
				async execute() { return { content: [], details: {} }; },
			}) };`,
			);
			expect(() =>
				runSdk(
					root,
					`assert.deepEqual((await load("seed.mjs")).errors, []);
				const saved = Promise.withResolvers();
				globalThis.saveHelper = () => {
					writeFileSync("helper.cjs", "module.exports = 2;");
					saved.resolve();
				};
				const first = load("entry.cjs");
				await Promise.race([saved.promise, first.then(result => assert.deepEqual(result.errors, []))]);
				const second = load("entry.cjs");
				const results = await Promise.all([first, second]);
				assert.deepEqual(results.map(result => result.errors), [[], []]);
				assert.deepEqual(results.map(result => [...result.extensions[0].tools.keys()]), [["version_1"], ["version_2"]]);`,
					sdk,
				),
			).not.toThrow();
		},
	);

	it("shares local helper state between sibling extensions in each discovery", () => {
		const root = createTempDir("pi-ext-shared-");
		writeFileSync(join(root, "helper.mjs"), "export const state = { count: 0 };");
		for (const name of ["first.mjs", "second.mjs"]) {
			writeFileSync(
				join(root, name),
				`import { state } from "./helper.mjs";
				export default () => globalThis.counts.push(++state.count);`,
			);
		}
		expect(() =>
			runBundledSdk(
				root,
				`globalThis.counts = [];
			for (let i = 0; i < 2; ++i) assert.deepEqual((await load("first.mjs", "second.mjs")).errors, []);
			assert.deepEqual(globalThis.counts, [1, 2, 1, 2]);`,
			),
		).not.toThrow();
	});

	it("keeps native import generations and loaded provenance distinct across the two public SDK entries", () => {
		const root = createTempDir("pi-sdk-native-import-");
		const publicRoot = new URL("../dist/index.js", import.meta.url).href;
		const sdk = new URL("../dist/bundle/index.js", import.meta.url).href;
		expect(() =>
			runBundledSdk(
				root,
				`import * as root from ${JSON.stringify(publicRoot)};
			import * as sdk from ${JSON.stringify(sdk)};
			import { mkdirSync } from "node:fs";
			import { createHash } from "node:crypto";
			import { join } from "node:path";
			assert.notEqual(root.DefaultResourceLoader, sdk.DefaultResourceLoader);
			const cwd = process.cwd();
			const agentDir = join(cwd, "agent");
			const file = join(cwd, "extension.mjs");
			mkdirSync(agentDir);
			globalThis.probeLoads = [];
			globalThis.probeFactories = [];
			function write(version) {
				writeFileSync("helper.mjs", "export default " + version);
				const code = \`import version from "./helper.mjs";
					globalThis.probeLoads.push(version);
					export default pi => {
						globalThis.probeFactories.push(version);
						pi.registerTool({
							name: "source_probe", label: "Probe", description: "Read code version",
							parameters: { type: "object", properties: {} },
							async execute() { return { content: [{ type: "text", text: String(version) }], details: {} }; },
						});
					};
					// \${version}\`;
				writeFileSync(file, code);
				return createHash("sha256").update(code).digest("hex");
			}
			const sessions = [];
			async function open(loaderHost, sessionHost) {
				const resourceLoader = new loaderHost.DefaultResourceLoader({ cwd, agentDir, additionalExtensionPaths: [file] });
				await resourceLoader.reload();
				assert.deepEqual(resourceLoader.getExtensions().errors, []);
				const { session } = await sessionHost.createAgentSession({
					cwd, agentDir, resourceLoader, sessionManager: sessionHost.SessionManager.create(cwd, join(cwd, "sessions")),
				});
				sessions.push(session);
				return session;
			}
			async function inspect(session, version, loaded, current = loaded) {
				await session.bindExtensions({});
				const tool = session.agent.state.tools.find(tool => tool.name === "source_probe");
				assert.equal((await tool.execute("probe", {})).content[0].text, String(version));
				const record = session.sessionManager.getEntries().findLast(entry => entry.customType === "pi.runtime");
				assert.equal(record.data.extensions[0].sha256, loaded);
				const stale = await session.getStaleSources();
				assert.deepEqual(stale.map(source => [source.loaded.sha256, source.current.sha256]),
					loaded === current ? [] : [[loaded, current]]);
			}
			try {
				const v1 = write(1);
				const a = await open(root, sdk);
				const v2 = write(2);
				await inspect(a, 1, v1, v2);
				const b = await open(sdk, root);
				const v3 = write(3);
				await inspect(b, 2, v2, v3);
				await a.reload();
				await inspect(a, 3, v3);
				await inspect(b, 2, v2, v3);
				assert.deepEqual(globalThis.probeLoads, [1, 2, 3]);
				assert.deepEqual(globalThis.probeFactories, [1, 2, 3]);
			} finally {
				for (const session of sessions) await session.dispose();
			}`,
			),
		).not.toThrow();
	});

	it("switches cached package entries to a fresh native generation with shared helpers when selected explicitly", () => {
		const root = createTempDir("pi-sdk-native-ownership-");
		const sdk = new URL("../dist/bundle/index.js", import.meta.url).href;
		expect(() =>
			runBundledSdk(
				root,
				`import { DefaultResourceLoader } from ${JSON.stringify(sdk)};
			import { mkdirSync } from "node:fs";
			import { join } from "node:path";
			const cwd = process.cwd(), agentDir = join(cwd, "agent"), pkg = join(cwd, "fixture-package");
			mkdirSync(agentDir);
			mkdirSync(pkg);
			const entries = ["a", "b"].map(name => join(pkg, name + ".mjs"));
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkg] }));
			writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "probe", pi: { extensions: ["a.mjs", "b.mjs"] } }));
			globalThis.helperLoads = [];
			for (const [index, path] of entries.entries()) {
				writeFileSync(path, \`import { version, next } from "./helper.mjs";
					export default pi => pi.registerFlag("probe\${index}", { type: "string", default: version + ":" + next() });\`);
			}
			function write(revision) {
				writeFileSync(join(pkg, "helper.mjs"), \`globalThis.helperLoads.push(\${revision});
					export const version = \${revision}; let count = 0; export const next = () => ++count;\`);
			}
			async function loadOwner(explicit) {
				const loader = new DefaultResourceLoader({ cwd, agentDir, additionalExtensionPaths: explicit ? entries : [] });
				await loader.reload();
				const { runtime, errors } = loader.getExtensions();
				assert.deepEqual(errors, []);
				return [...runtime.flagValues.values()];
			}
			write(1);
			assert.deepEqual(await loadOwner(false), ["1:1", "1:2"]);
			write(2);
			assert.deepEqual(await loadOwner(true), ["2:1", "2:2"]);
			write(3);
			assert.deepEqual(await loadOwner(true), ["2:3", "2:4"]);
			assert.deepEqual(await loadOwner(false), ["1:3", "1:4"]);
			assert.deepEqual(globalThis.helperLoads, [1, 2]);`,
			),
		).not.toThrow();
	});

	it.each(["source", "bundle"])("keeps session source baselines through aliases and reloads (%s)", (sdk) => {
		const root = createTempDir("pi-ext-owner-alias-");
		expect(() =>
			runSdk(
				root,
				`const { DefaultResourceLoader, SessionManager, createAgentSession } = hostSdk;
			import { createHash } from "node:crypto";
			import { mkdirSync, symlinkSync } from "node:fs";
			import { join } from "node:path";
			const cwd = process.cwd(), agentDir = join(cwd, "agent"), pkg = join(cwd, "package");
			mkdirSync(pkg);
			mkdirSync(join(agentDir, "extensions"), { recursive: true });
			symlinkSync(pkg, join(cwd, "alias"), "dir");
			const entry = join(pkg, "entry.mjs");
			const alias = join(cwd, "alias", "entry.mjs");
			const loose = join(agentDir, "extensions", "loose.ts");
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkg] }));
			writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "fixture", pi: { extensions: ["entry.mjs"] } }));
			const loads = globalThis.reloadLoads = [];
			function write(file, tool, version) {
				const code = \`globalThis.reloadLoads.push("\${tool}:\${version}");
					export default pi => pi.registerTool({
						name: "\${tool}", label: "Probe", description: "Read version",
						parameters: { type: "object", properties: {} },
						async execute() { return { content: [{ type: "text", text: "\${version}" }], details: {} }; },
					});\`;
				writeFileSync(file, code);
				return createHash("sha256").update(code).digest("hex");
			}
			const sessions = [];
			async function open(additionalExtensionPaths = []) {
				const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, additionalExtensionPaths });
				await resourceLoader.reload();
				assert.deepEqual(resourceLoader.getExtensions().errors, []);
				const { session } = await createAgentSession({
					cwd, agentDir, resourceLoader, sessionManager: SessionManager.inMemory(cwd),
				});
				sessions.push(session);
				await session.bindExtensions({});
				return session;
			}
			async function version(session, name) {
				const tool = session.agent.state.tools.find(tool => tool.name === name);
				return (await tool.execute("probe", {})).content[0].text;
			}
			try {
				write(entry, "entry_probe", 1);
				write(loose, "loose_probe", 1);
				const installed = await open();
				const v2 = write(entry, "entry_probe", 2);
				write(loose, "loose_probe", 2);
				const explicitAlias = await open([alias]);
				const v3 = write(entry, "entry_probe", 3);
				const explicitReal = await open([entry]);
				assert.deepEqual(await Promise.all([
					version(installed, "entry_probe"), version(explicitAlias, "entry_probe"), version(explicitReal, "entry_probe"),
					version(explicitAlias, "loose_probe"), version(explicitReal, "loose_probe"),
				]), ["1", "2", "2", "1", "1"]);
				for (const session of [explicitAlias, explicitReal]) {
					const stale = (await session.getStaleSources()).find(source => source.kind === "extension" && source.path.endsWith("entry.mjs"));
					assert.deepEqual([stale?.loaded.sha256, stale?.current.sha256], [v2, v3]);
				}
				assert.deepEqual(loads, ["loose_probe:1", "entry_probe:1", "entry_probe:2"]);

				await assert.rejects(explicitReal.reload({ beforeRetire() { throw new Error("veto"); } }), /veto/);
				assert.equal(await version(explicitReal, "entry_probe"), "2");
				const peer = await open([entry]);
				assert.equal(await version(peer, "entry_probe"), "2");
				assert.equal(await version(peer, "loose_probe"), "1");
				write(entry, "entry_probe", 4);
				await explicitReal.reload();
				const afterPublish = await open([alias]);
				assert.equal(await version(explicitReal, "entry_probe"), "4");
				assert.equal(await version(afterPublish, "entry_probe"), "4");
				assert.equal(await version(peer, "entry_probe"), "2");
				assert.deepEqual(await afterPublish.getStaleSources(), []);
			} finally {
				for (const session of sessions) await session.dispose();
			}`,
				sdk,
			),
		).not.toThrow();
	});

	it.each(["source", "bundle"])("does not stamp an older native CommonJS load with a newer discovery (%s)", (sdk) => {
		const root = createTempDir("pi-ext-cjs-overlap-");
		writeFileSync(
			join(root, "older.mjs"),
			`globalThis.olderStarted.resolve();
			await globalThis.unblockOlder.promise;
			const { default: value } = await import("./value.cjs");
			export default () => { globalThis.olderValue = value; };`,
		);
		writeFileSync(
			join(root, "newer.mjs"),
			`export default async () => {
				globalThis.newerStarted.resolve();
				await globalThis.unblockNewer.promise;
				globalThis.newerValue = (await import("./value.cjs")).default;
			};`,
		);
		expect(() =>
			runSdk(
				root,
				`for (const key of ["olderStarted", "newerStarted", "unblockOlder", "unblockNewer"])
				globalThis[key] = Promise.withResolvers();
			writeFileSync("value.cjs", "module.exports = 1;");
			const older = load("older.mjs");
			await globalThis.olderStarted.promise;
			const newer = load("newer.mjs");
			await globalThis.newerStarted.promise;
			globalThis.unblockOlder.resolve();
			assert.deepEqual((await older).errors, []);
			writeFileSync("value.cjs", "module.exports = 2;");
			globalThis.unblockNewer.resolve();
			assert.deepEqual((await newer).errors, []);
			assert.deepEqual([globalThis.olderValue, globalThis.newerValue], [1, 2]);`,
				sdk,
			),
		).not.toThrow();
	});

	it.each(["source", "unbundled", "bundle"])(
		"keeps a newer CommonJS factory coherent when trust resumes (%s)",
		(sdk) => {
			const root = createTempDir("pi-ext-cjs-trust-");
			expect(() =>
				runSdk(
					root,
					`import { mkdirSync } from "node:fs";
				const { DefaultResourceLoader, SettingsManager } = hostSdk;
				const cwd = process.cwd(), agentDir = cwd + "/agent", pkg = cwd + "/pkg";
				for (const dir of [".pi", "agent", "pkg"]) mkdirSync(dir);
				writeFileSync("agent/settings.json", JSON.stringify({ packages: [{ source: pkg, extensions: ["first.cjs"] }] }));
				writeFileSync(".pi/settings.json", JSON.stringify({ packages: [pkg] }));
				const manifest = (...extensions) => writeFileSync("pkg/package.json", JSON.stringify({ pi: { extensions } }));
				const writeHelper = version => writeFileSync("pkg/helper.cjs", "module.exports = " + version);
				writeFileSync("pkg/first.cjs", "module.exports = () => {};");
				writeFileSync("pkg/entry.cjs", \`
					const first = require("./helper.cjs");
					module.exports = async () => {
						const gate = globalThis.factoryGate;
						if (gate) {
							globalThis.factoryGate = undefined;
							gate.entered.resolve();
							await gate.resume.promise;
						}
						const second = require("./helper.cjs");
						if (gate) globalThis.values = [first, second];
					};\`);
				manifest("first.cjs");
				const openLoader = projectTrusted => new DefaultResourceLoader({
					cwd, agentDir, settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted }),
				});
				const older = openLoader(false), newer = openLoader(true);
				const trustEntered = Promise.withResolvers(), trustResume = Promise.withResolvers();
				const waiting = older.reload({ resolveProjectTrust: async () => {
					trustEntered.resolve(); await trustResume.promise; return true;
				}});
				await trustEntered.promise;
				await newer.reload();
				manifest("first.cjs", "entry.cjs");
				writeHelper(2);
				const gate = { entered: Promise.withResolvers(), resume: Promise.withResolvers() };
				globalThis.factoryGate = gate;
				const reloading = newer.reload();
				await gate.entered.promise;
				try {
					writeHelper(3);
					trustResume.resolve();
					await waiting;
				} finally {
					gate.resume.resolve();
					await reloading;
				}
				assert.deepEqual(older.getExtensions().errors, []);
				assert.deepEqual(newer.getExtensions().errors, []);
				assert.deepEqual(globalThis.values, [2, 2]);`,
					sdk,
				),
			).not.toThrow();
		},
	);

	it.each([
		["bundle", "jiti"],
		["bundle", "commonjs"],
		["bundle", "commonjs-esm"],
		["bundle", "commonjs-loose"],
		["bundle", "commonjs-factory"],
		["source", "jiti"],
		["source", "commonjs"],
		["source", "commonjs-esm"],
		["source", "commonjs-loose"],
		["source", "commonjs-factory"],
		["unbundled", "jiti"],
		["unbundled", "commonjs-esm"],
		["unbundled", "commonjs-factory"],
	])("compares the code actually loaded through cached helpers (%s, %s)", (sdk, loader) => {
		const root = createTempDir("pi-ext-helper-baseline-");
		expect(() =>
			runSdk(
				root,
				`import { mkdirSync } from "node:fs";
		import { join } from "node:path";
		const { DefaultResourceLoader, SessionManager, createAgentSession } = hostSdk;
		const cwd = process.cwd(), agentDir = join(cwd, "agent"), pkg = join(cwd, "pkg");
		mkdirSync(agentDir);
		mkdirSync(pkg);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkg] }));
		const mode = ${JSON.stringify(loader)}, jiti = mode === "jiti", loose = mode === "commonjs-loose";
		const first = jiti ? "first.ts" : mode === "commonjs-esm" ? "first.mjs" : "first.cjs";
		const helper = jiti ? "helper.mjs" : "helper.cjs";
		const writeHelper = version => writeFileSync(join(pkg, jiti ? "leaf.mjs" : helper), (jiti ? "export default " : "module.exports = ") + version);
		if (jiti) writeFileSync(join(pkg, helper), 'export { default } from "./leaf.mjs";');
		const writeManifest = name => writeFileSync(join(pkg, "package.json"),
			JSON.stringify({ name: "fixture", pi: { extensions: [name] } }));
		const factory = \`pi => pi.registerTool({
			name: "helper_version", label: "Probe", description: "Read the loaded helper",
			parameters: { type: "object", properties: {} },
			async execute() { return { content: [{ type: "text", text: String(version) }], details: {} }; },
		})\`;
		const code = jiti
			? \`import version from "./\${helper}"; enum ForcesJiti { Value }; export default \${factory}\`
			: \`const version = require("./\${helper}"); module.exports = \${factory}\`;
		writeFileSync(join(pkg, first), mode === "commonjs-esm"
			? \`import version from "./\${helper}"; export default \${factory}\`
			: code);
		writeManifest(first);
		writeHelper(1);
		const sessions = [];
		async function open(cwd, loose = false) {
			const resourceLoader = new DefaultResourceLoader({
				cwd, agentDir, noExtensions: loose, additionalExtensionPaths: loose ? [join(pkg,first)] : [],
			});
			await resourceLoader.reload();
			assert.deepEqual(resourceLoader.getExtensions().errors, []);
			const { session } = await createAgentSession({
				cwd, agentDir, resourceLoader, sessionManager: SessionManager.inMemory(cwd),
			});
			sessions.push(session);
			await session.bindExtensions({});
			return session;
		}
		async function version(session) {
			const tool = session.agent.state.tools.find(tool => tool.name === "helper_version");
			return Number((await tool.execute("probe", {})).content[0].text);
		}
		try {
			const original = await open(cwd, loose);
			assert.equal(await version(original), 1);
			assert.deepEqual(await original.getStaleSources(), []);
			writeHelper(2);
			let current = original;
			if (jiti) {
				await original.reload();
			} else {
				// Start a new generation without loading the original CommonJS entry.
				writeFileSync(join(pkg, "second.cjs"), mode === "commonjs-factory"
					? \`module.exports = pi => {
						const version = require("./\${helper}");
						(\${factory})(pi);
					};\`
					: code);
				writeManifest("second.cjs");
				const other = join(cwd, "other");
				mkdirSync(other);
				current = await open(other);
			}
			const actual = await version(current);
			assert.ok(actual === 1 || actual === 2);
			const stale = await current.getStaleSources();
			assert.equal(stale.length, actual === 1 ? 1 : 0);
			if (actual === 1) assert.notEqual(stale[0].loaded.sha256, stale[0].current.sha256);
			writeHelper(actual);
			assert.deepEqual(await current.getStaleSources(), []);
		} finally {
			for (const session of sessions) await session.dispose();
		}`,
				sdk,
			),
		).not.toThrow();
	});

	it.each(["source", "bundle"])("reloads local CommonJS dependencies but keeps linked packages shared (%s)", (sdk) => {
		const root = createTempDir("pi-ext-cjs-reload-");
		const workspace = join(root, "workspace");
		mkdirSync(workspace);
		mkdirSync(join(root, "node_modules"));
		symlinkSync(workspace, join(root, "node_modules", "workspace"), "dir");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ imports: { "#helper": "./helper.cjs", "#workspace": "workspace" } }),
		);
		writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "workspace", main: "index.js" }));
		writeFileSync(join(workspace, "index.js"), "module.exports = class Workspace {};");
		writeFileSync(
			join(root, "middle.cjs"),
			'module.exports = { value: require("#helper"), Workspace: require("workspace"), Alias: require("#workspace") };',
		);
		writeFileSync(
			join(root, "sibling.mjs"),
			'import middle from "./middle.cjs"; export default () => { globalThis.sibling = middle; };',
		);
		expect(() =>
			runSdk(
				root,
				`import { createRequire } from "node:module";
			import { join } from "node:path";
			const require = createRequire(join(process.cwd(), "host.cjs"));
			for (const revision of [1, 2, 3]) {
			writeFileSync("helper.cjs", "module.exports = " + revision);
			writeFileSync("entry.cjs", \`const middle = require("./middle.cjs"); module.exports = () => { globalThis.revision = \${revision}; globalThis.middle = middle; };\`);
			assert.deepEqual((await load("entry.cjs", "sibling.mjs")).errors, []);
			assert.equal(globalThis.revision, revision);
			assert.equal(globalThis.middle.value, revision);
			assert.equal(globalThis.sibling, globalThis.middle);
			assert.equal(globalThis.middle.Alias, globalThis.middle.Workspace);
			globalThis.instance ??= new (require("workspace"))();
			assert.ok(globalThis.instance instanceof globalThis.middle.Workspace);
		}`,
				sdk,
			),
		).not.toThrow();
	});

	it.each([
		["source", "entry.js"],
		["source", "entry.cjs"],
		["unbundled", "entry.cjs"],
		["bundle", "entry.js"],
		["bundle", "entry.cjs"],
	])("reloads native imports reached through an entry (%s, %s)", (sdk, entry) => {
		const root = createTempDir("pi-ext-reload-delegation-");
		const workspace = join(root, "workspace");
		mkdirSync(workspace);
		mkdirSync(join(root, "node_modules"));
		mkdirSync(join(root, "sub"));
		symlinkSync(workspace, join(root, "node_modules", "workspace"), "dir");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ type: "module", imports: { "#helper": "./sub/helper.mjs" } }),
		);
		writeFileSync(join(root, "sub", "package.json"), '{"type":"module"}');
		writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "workspace", exports: "./index.mjs" }));
		writeFileSync(join(workspace, "index.mjs"), "export default class Workspace {};");
		writeFileSync(
			join(root, entry),
			entry === "entry.js"
				? `import helper from "#helper"; import Workspace from "workspace";
				export default () => { globalThis.observed = { helper, same: true, Workspace }; };`
				: `const atLoad = import("./sub/helper.mjs");
				module.exports = async () => {
					const helper = (await import("#helper")).default;
					const { default: Workspace } = await import("workspace");
					globalThis.observed = { helper, same: helper === (await atLoad).default, Workspace };
				};`,
		);
		expect(() =>
			runSdk(
				root,
				`import { pathToFileURL } from "node:url";
				import { join } from "node:path";
				const entry = ${JSON.stringify(entry)};
				for (const revision of [1, 2]) {
					writeFileSync("sub/helper.mjs", "export default { revision: " + revision + " };");
					assert.deepEqual((await load(entry)).errors, []);
					assert.equal(globalThis.observed.helper.revision, revision);
					assert.equal(globalThis.observed.same, true);
					const { default: Workspace } = await import(pathToFileURL(join(process.cwd(), "workspace/index.mjs")));
					assert.equal(globalThis.observed.Workspace, Workspace);
				}`,
				sdk,
			),
		).not.toThrow();
	});

	it("preserves instanceof for bare imports from a symlinked workspace package across discovery", () => {
		const root = createTempDir("pi-ext-workspace-");
		mkdirSync(join(root, "node_modules", "@earendil-works"), { recursive: true });
		symlinkSync(new URL("../../mcp", import.meta.url), join(root, "node_modules/@earendil-works/pi-mcp"), "dir");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ imports: { "#workspace": "@earendil-works/pi-mcp" } }),
		);
		writeFileSync(
			join(root, "entry.mjs"),
			`import { McpError } from "@earendil-works/pi-mcp";
			import { McpError as aliased } from "#workspace";
			const direct = await import(new URL("./node_modules/@earendil-works/pi-mcp/dist/index.js", import.meta.url));
			export default () => {
				globalThis.error ??= new McpError(-32602, "probe");
				globalThis.same = globalThis.error instanceof McpError && globalThis.error instanceof direct.McpError
					&& globalThis.error instanceof aliased;
			};`,
		);
		expect(() =>
			runBundledSdk(
				root,
				`for (let i = 0; i < 2; ++i) {
			assert.deepEqual((await load("entry.mjs")).errors, []);
			assert.equal(globalThis.same, true);
		}`,
			),
		).not.toThrow();
	});

	it.each(["source", "bundle"])("reloads the selected local alias with its relative import (%s)", (sdk) => {
		const root = createTempDir("pi-ext-local-aliases-");
		mkdirSync(join(root, "src"));
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				imports: {
					"#*": "fallback/*",
					"#local/*": "./src/*",
					"#conditional": { node: "./src/dep.mjs", default: "fallback/dep.mjs" },
					"#array": ["./src/dep.mjs", "fallback/dep.mjs"],
					"#array-pattern/*": [{ browser: "fallback/*" }, { node: [null, "./src/*", "fallback/*"] }],
				},
			}),
		);
		writeFileSync(
			join(root, "entry.mjs"),
			`import pattern from "#local/dep.mjs";
			import conditional from "#conditional";
			import array from "#array";
			import arrayPattern from "#array-pattern/dep.mjs";
			import relative from "./src/dep.mjs";
			export default () => { globalThis.aliases = { relative, aliases: [pattern, conditional, array, arrayPattern] }; };`,
		);
		expect(() =>
			runSdk(
				root,
				`for (const revision of [1, 2]) {
					writeFileSync("src/dep.mjs", "export default { revision: " + revision + " };");
					assert.deepEqual((await load("entry.mjs")).errors, []);
					const { relative, aliases } = globalThis.aliases;
					assert.equal(relative.revision, revision);
					for (const alias of aliases) assert.equal(alias, relative);
				}`,
				sdk,
			),
		).not.toThrow();
	});

	it.each(["source", "bundle"])("shares a linked package reached by conditional and patterned aliases (%s)", (sdk) => {
		const root = createTempDir("pi-ext-workspace-aliases-");
		const workspace = join(root, "packages/workspace");
		mkdirSync(workspace, { recursive: true });
		mkdirSync(join(root, "node_modules"));
		symlinkSync(workspace, join(root, "node_modules/workspace"), "dir");
		writeFileSync(
			join(workspace, "package.json"),
			JSON.stringify({ name: "workspace", exports: { "./index.mjs": "./index.mjs" } }),
		);
		writeFileSync(join(workspace, "index.mjs"), "export default class Workspace {};");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				imports: {
					"#*": "./packages/*",
					"#workspace/*": "workspace/*",
					"#conditional": { node: "workspace/index.mjs", default: "./packages/workspace/index.mjs" },
					"#array": ["workspace/index.mjs", "./packages/workspace/index.mjs"],
					"#invalid-first": ["./packages/./workspace/index.mjs", "workspace/index.mjs"],
				},
			}),
		);
		writeFileSync(
			join(root, "entry.mjs"),
			`import Workspace from "workspace/index.mjs";
			import pattern from "#workspace/index.mjs";
			import conditional from "#conditional";
			import array from "#array";
			import invalidFirst from "#invalid-first";
			export default () => {
				globalThis.instance ??= new Workspace();
				globalThis.shared = [pattern, conditional, array, invalidFirst].map(Alias => globalThis.instance instanceof Alias);
			};`,
		);
		expect(() =>
			runSdk(
				root,
				`for (let i = 0; i < 2; ++i) {
					assert.deepEqual((await load("entry.mjs")).errors, []);
					assert.deepEqual(globalThis.shared, [true, true, true, true]);
				}`,
				sdk,
			),
		).not.toThrow();
	});

	it("resolves host packages in compiled type=module .js, dynamic .mjs imports, and .cjs helpers without node_modules", async () => {
		const root = createTempDir("pi-ext-native-esm-");
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "compiled-ext-pkg", type: "module" }));

		writeFileSync(
			join(root, "dynamic-helper.mjs"),
			[
				'import { formatDimensionNote } from "@earendil-works/pi-coding-agent";',
				'import { resizeImage } from "@mariozechner/pi-coding-agent";',
				'import { Type } from "typebox";',
				"export const mjsRefs = { formatDimensionNote, resizeImage, Type };",
			].join("\n"),
		);

		writeFileSync(
			join(root, "helper.cjs"),
			[
				'const { formatDimensionNote } = require("@earendil-works/pi-coding-agent");',
				"module.exports = { formatDimensionNote };",
			].join("\n"),
		);

		const extensionPath = join(root, "index.js");
		writeFileSync(
			extensionPath,
			[
				'import { truncateToWidth } from "@earendil-works/pi-tui";',
				'import { registerFauxProvider } from "@earendil-works/pi-ai";',
				'import cjsRefs from "./helper.cjs";',
				"",
				"export default async function (pi) {",
				'\tconst { mjsRefs } = await import("./dynamic-helper.mjs");',
				"\tglobalThis.__piNativeEsmProbe = { truncateToWidth, registerFauxProvider, mjsRefs, cjsRefs };",
				'\tpi.registerCommand("probe", { description: "probe", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		Reflect.deleteProperty(globalThis, "__piNativeEsmProbe");
		const result = await loadExtensions([extensionPath], root);
		expect(result.errors).toEqual([]);
		expect(result.extensions).toHaveLength(1);

		const probe: unknown = Reflect.get(globalThis, "__piNativeEsmProbe");
		if (!isRecord(probe) || !isRecord(probe.mjsRefs) || !isRecord(probe.cjsRefs)) {
			throw new Error("Expected native ESM probe object");
		}
		expect(probe.truncateToWidth).toBe(hostPiTui.truncateToWidth);
		expect(probe.registerFauxProvider).toBe(hostPiAi.registerFauxProvider);
		expect(probe.mjsRefs.formatDimensionNote).toBe(hostPiCodingAgent.formatDimensionNote);
		expect(probe.mjsRefs.resizeImage).toBe(hostPiCodingAgent.resizeImage);
		expect(probe.mjsRefs.Type).toBe(hostTypebox.Type);
		expect(probe.cjsRefs.formatDimensionNote).toBe(hostPiCodingAgent.formatDimensionNote);
	});

	it("persists jiti transpile cache entries under XDG_CACHE_HOME/pi/jiti", async () => {
		const root = createTempDir("pi-ext-jiti-cache-");
		const xdgCache = join(root, "xdg-cache");
		vi.stubEnv("XDG_CACHE_HOME", xdgCache);
		clearExtensionCache();
		const extensionPath = join(root, "cached-ext.ts");
		writeFileSync(
			extensionPath,
			'export default function (pi: { registerCommand: (n: string, o: unknown) => void }): void { pi.registerCommand("cached", { description: "c", handler: async () => {} }); }\n',
		);

		const result = await loadExtensions([extensionPath], root);
		expect(result.errors).toEqual([]);

		const jitiCacheDir = join(xdgCache, "pi", "jiti");
		expect(existsSync(jitiCacheDir)).toBe(true);
		expect(readdirSync(jitiCacheDir).length).toBeGreaterThan(0);
	});
});
