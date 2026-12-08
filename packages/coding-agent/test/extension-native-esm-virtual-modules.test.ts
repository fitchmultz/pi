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
		runBundledSdk(root, `assert.deepEqual((await load("first.cjs", "second.mjs")).errors, []);`);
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
		runBundledSdk(
			root,
			`globalThis.runs = 0;
			const { errors } = await load(${JSON.stringify(name)});
			assert.match(errors[0].error, /JSON|extension error/);
			assert.equal(globalThis.runs, 1);`,
		);
	});

	it.each([
		["extension.ts", "function decorate() {};\n@decorate class Example {}\nexport default () => {};"],
		["extension.cjs", "export default () => {};"],
	])("still transpiles %s when Node cannot parse the module", (name, code) => {
		const root = createTempDir("pi-ext-parse-");
		writeFileSync(join(root, "package.json"), '{"type":"module"}');
		writeFileSync(join(root, name), code);
		runBundledSdk(root, `assert.deepEqual((await load(${JSON.stringify(name)})).errors, []);`);
	});

	it("still loads a named CommonJS export that Node cannot link statically", () => {
		const root = createTempDir("pi-ext-link-");
		writeFileSync(join(root, "dep.cjs"), 'module.exports = Object.fromEntries([["factory", () => {}]]);');
		writeFileSync(join(root, "extension.ts"), 'import { factory } from "./dep.cjs"; export default factory;');
		runBundledSdk(root, `assert.deepEqual((await load("extension.ts")).errors, []);`);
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
		runBundledSdk(
			root,
			`assert.deepEqual((await load("extension.cjs")).errors, []); assert.ok(globalThis.text.includes("ok"));`,
		);
	});

	it("unwraps a CommonJS default without __esModule, and rejects an ES module exporting a nested default", () => {
		const root = createTempDir("pi-ext-default-");
		writeFileSync(join(root, "extension.cjs"), "exports.default = () => { globalThis.ran = true; };");
		writeFileSync(join(root, "extension.mjs"), "export default { default: () => {} };");
		runBundledSdk(
			root,
			`
			assert.deepEqual((await load("extension.cjs")).errors, []);
			assert.equal(globalThis.ran, true);
			assert.match((await load("extension.mjs")).errors[0].error, /valid factory/);`,
		);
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
		runBundledSdk(
			root,
			`assert.deepEqual((await load("extension.ts")).errors, []);
			assert.equal(globalThis.same, true);`,
		);
	});

	it("loads edited entrypoints, relative imports and file URL imports on repeated SDK discovery", () => {
		const root = createTempDir("pi-ext-discover-");
		writeFileSync(join(root, "package.json"), '{"type":"module","imports":{"#helper":"./static.ts"}}');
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
		);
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
		runBundledSdk(
			root,
			`globalThis.counts = [];
			for (let i = 0; i < 2; ++i) assert.deepEqual((await load("first.mjs", "second.mjs")).errors, []);
			assert.deepEqual(globalThis.counts, [1, 2, 1, 2]);`,
		);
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
		);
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
		runBundledSdk(
			root,
			`for (let i = 0; i < 2; ++i) {
			assert.deepEqual((await load("entry.mjs")).errors, []);
			assert.equal(globalThis.same, true);
		}`,
		);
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

		delete (globalThis as Record<string, unknown>).__piNativeEsmProbe;
		const result = await loadExtensions([extensionPath], root);
		expect(result.errors).toEqual([]);
		expect(result.extensions).toHaveLength(1);

		const probe = (globalThis as Record<string, unknown>).__piNativeEsmProbe as {
			truncateToWidth: unknown;
			registerFauxProvider: unknown;
			mjsRefs: { formatDimensionNote: unknown; resizeImage: unknown; Type: unknown };
			cjsRefs: { formatDimensionNote: unknown };
		};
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

	it("exposes the boundary compaction capability to source and bundled SDK extensions", async () => {
		const root = createTempDir("pi-ext-compact-boundary-");
		const extensionPath = join(root, "extension.ts");
		writeFileSync(
			extensionPath,
			`import * as codingAgent from "@earendil-works/pi-coding-agent";
			export default () => {
				if (Reflect.get(codingAgent, "supportsCompactBoundary") !== true) throw Error("Missing boundary compaction");
			};`,
		);
		expect((await loadExtensions([extensionPath], root)).errors).toEqual([]);
		runBundledSdk(root, `assert.deepEqual((await load("extension.ts")).errors, []);`);
	});
});
