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

// Source-mode tests use Jiti. Run the bundled SDK under Node to exercise native imports.
function runBundledSdk(cwd: string, script: string) {
	const sdkUrl = new URL("../dist/bundle/index.js", import.meta.url).href;
	execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`import assert from "node:assert/strict";
		import { writeFileSync } from "node:fs";
		import { discoverAndLoadExtensions } from ${JSON.stringify(sdkUrl)};
		const load = (...paths) => discoverAndLoadExtensions(paths, process.cwd(), process.cwd());
		${script}`,
		],
		{ cwd },
	);
}

afterEach(() => {
	vi.unstubAllEnvs();
	clearExtensionCache();
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("extension native ESM and CJS host module fallback", () => {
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
			writeFileSync("static.ts", "export default " + revision);
			writeFileSync("dynamic.ts", "export default " + revision);
			writeFileSync("extension.ts", \`import value from "./static.ts";
				import packageValue from "#helper";
				const dynamic = await import(new URL("./dynamic.ts", import.meta.url).href);
				export default () => { globalThis.versions = [\${revision}, value, dynamic.default, packageValue]; }\`);
			assert.deepEqual((await load("extension.ts")).errors, []);
			assert.deepEqual(globalThis.versions, [revision, revision, revision, 1]);
		}`,
			),
		).not.toThrow();
	});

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

	it("reloads edited CommonJS factories and transitive local require dependencies", () => {
		const root = createTempDir("pi-ext-cjs-reload-");
		const workspace = join(root, "workspace");
		mkdirSync(workspace);
		mkdirSync(join(root, "node_modules"));
		symlinkSync(workspace, join(root, "node_modules", "workspace"), "dir");
		writeFileSync(join(workspace, "index.js"), "module.exports = class Workspace {};");
		writeFileSync(
			join(root, "middle.cjs"),
			'module.exports = { value: require("./helper.cjs"), Workspace: require("workspace") };',
		);
		writeFileSync(
			join(root, "sibling.mjs"),
			'import middle from "./middle.cjs"; export default () => { globalThis.sibling = middle; };',
		);
		expect(() =>
			runBundledSdk(
				root,
				`writeFileSync("first.mjs", "export default () => {};");
			assert.deepEqual((await load("first.mjs")).errors, []);
			for (const revision of [1, 2, 3]) {
			writeFileSync("helper.cjs", "module.exports = " + revision);
			writeFileSync("entry.cjs", \`const middle = require("./middle.cjs"); module.exports = () => { globalThis.revision = \${revision}; globalThis.middle = middle; };\`);
			assert.deepEqual((await load("entry.cjs", "sibling.mjs")).errors, []);
			assert.equal(globalThis.revision, revision);
			assert.equal(globalThis.middle.value, revision);
			assert.equal(globalThis.sibling, globalThis.middle);
			globalThis.instance ??= new globalThis.middle.Workspace();
			assert.ok(globalThis.instance instanceof globalThis.middle.Workspace);
		}`,
			),
		).not.toThrow();
	});

	it("preserves instanceof for bare imports from a symlinked workspace package across discovery", () => {
		const root = createTempDir("pi-ext-workspace-");
		mkdirSync(join(root, "node_modules", "@earendil-works"), { recursive: true });
		symlinkSync(new URL("../../mcp", import.meta.url), join(root, "node_modules/@earendil-works/pi-mcp"), "dir");
		writeFileSync(
			join(root, "entry.mjs"),
			`import { McpError } from "@earendil-works/pi-mcp";
			const direct = await import(new URL("./node_modules/@earendil-works/pi-mcp/dist/index.js", import.meta.url));
			export default () => {
				globalThis.error ??= new McpError(-32602, "probe");
				globalThis.same = globalThis.error instanceof McpError && globalThis.error instanceof direct.McpError;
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
