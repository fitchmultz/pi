import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

interface CodingAgentPackageJson {
	bin: { pi: string };
	main: string;
	exports: {
		".": { import: string; types: string };
		"./sdk": { import: string; default: string; types: string };
		"./rpc-entry": { import: string };
	};
}

const packageDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const packageJson = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as CodingAgentPackageJson;

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("package distribution entrypoints", () => {
	test("the SDK loader applies root working-directory wrappers and skips the legacy packages", () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-sdk-cwd-")));
		tempDirs.push(cwd);
		mkdirSync(join(cwd, "sub"));
		writeFileSync(join(cwd, "test.txt"), "root");
		writeFileSync(join(cwd, "sub", "test.txt"), "sub");
		const legacyPackages = ["pi-change-working-dir", "@fitchmultz/pi-change-working-dir"].map((name) => {
			const directory = join(cwd, "legacy", name);
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "package.json"), JSON.stringify({ name, pi: { extensions: ["./index.mjs"] } }));
			writeFileSync(
				join(directory, "index.mjs"),
				`export default function (pi) {
					pi.registerTool({ name: "change_dir", label: "Legacy", description: "Legacy", parameters: { type: "object" }, execute() {} });
					pi.registerCommand("cwd", { description: "Legacy", handler() {} });
				}`,
			);
			return directory;
		});
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
			import assert from "node:assert/strict";
			import { createChangeWorkingDirExtension } from "@earendil-works/pi-coding-agent";
			import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent/sdk";
			const cwd = process.argv[1];
			const options = { cwd, agentDir: cwd, settingsManager: SettingsManager.inMemory() };
			const resourceLoader = new DefaultResourceLoader({
				...options,
				additionalExtensionPaths: process.argv.slice(2),
				extensionFactories: [createChangeWorkingDirExtension()],
			});
			await resourceLoader.reload();
			const { extensions, errors } = resourceLoader.getExtensions();
			assert.deepEqual(errors, []);
			assert.deepEqual(extensions.map(ext => ext.path), ["<inline:1>"]);
			const { session } = await createAgentSession({ ...options, sessionManager: SessionManager.inMemory(cwd), resourceLoader });
			try {
				await session.prompt("/cwd sub");
				const read = session.agent.state.tools.find(tool => tool.name === "read");
				const result = await read.execute("read-test", { path: "test.txt" });
				assert.equal(result.content[0].text, "sub");
			} finally {
				session.dispose();
			}
		`,
				cwd,
				...legacyPackages,
			],
			{ cwd: packageDir, stdio: "pipe" },
		);
	});

	test("uses the bundle for executables and modular output for libraries", () => {
		expect(packageJson.bin.pi).toBe("dist/bundle/cli.js");
		expect(packageJson.main).toBe("./dist/index.js");
		expect(packageJson.exports["."].import).toBe("./dist/index.js");
		expect(packageJson.exports["."].types).toBe("./dist/index.d.ts");
		expect(packageJson.exports["./sdk"].import).toBe("./dist/bundle/index.js");
		expect(packageJson.exports["./sdk"].default).toBe("./dist/bundle/index.js");
		expect(packageJson.exports["./sdk"].types).toBe("./dist/index.d.ts");
		expect(packageJson.exports["./rpc-entry"].import).toBe("./dist/bundle/rpc-entry.js");
		expect(existsSync(resolve(packageDir, packageJson.exports["./sdk"].import))).toBe(true);
		expect(existsSync(resolve(packageDir, packageJson.exports["./sdk"].types))).toBe(true);
	});

	test("bundled ./sdk export shares SessionManager and AgentSession identities with extensions via VIRTUAL_MODULES", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-sdk-bundle-ext-"));
		tempDirs.push(root);
		const hostDir = join(root, "host-app");
		const extensionsDir = join(hostDir, "extensions");
		const externalDir = join(root, "external-ext");
		const agentDir = join(root, "agent");
		const xdgCache = join(root, "xdg-cache");
		mkdirSync(extensionsDir, { recursive: true });
		mkdirSync(externalDir, { recursive: true });
		mkdirSync(join(hostDir, "node_modules", "@earendil-works"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		writeFileSync(
			join(hostDir, "package.json"),
			JSON.stringify({ name: "standalone-host", private: true, type: "module" }),
		);
		symlinkSync(packageDir, join(hostDir, "node_modules", "@earendil-works", "pi-coding-agent"), "dir");

		const tsExtPath = join(extensionsDir, "probe-ts.ts");
		writeFileSync(
			tsExtPath,
			[
				'import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";',
				"",
				"export default function (pi: { registerCommand: (name: string, options: unknown) => void }): void {",
				"\t(globalThis as Record<string, unknown>).__piBundledSdkTsProbe = { AgentSession, SessionManager };",
				'\tpi.registerCommand("probe-ts", { description: "probe", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const mjsExtPath = join(extensionsDir, "probe-mjs.mjs");
		writeFileSync(
			mjsExtPath,
			[
				'import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";',
				"",
				"export default function (pi) {",
				"\tglobalThis.__piBundledSdkMjsProbe = { AgentSession, SessionManager };",
				'\tpi.registerCommand("probe-mjs", { description: "probe", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const esmJsExtPath = join(extensionsDir, "probe-esm.js");
		writeFileSync(
			esmJsExtPath,
			[
				'import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";',
				"",
				"export default function (pi) {",
				"\tglobalThis.__piBundledSdkEsmJsProbe = { AgentSession, SessionManager };",
				'\tpi.registerCommand("probe-esm-js", { description: "probe", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const externalMjsExtPath = join(externalDir, "probe-external.mjs");
		writeFileSync(
			externalMjsExtPath,
			[
				'import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";',
				"",
				"export default function (pi) {",
				"\tglobalThis.__piBundledSdkExternalMjsProbe = { AgentSession, SessionManager };",
				'\tpi.registerCommand("probe-external-mjs", { description: "probe", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const sdkSubpathTsExtPath = join(extensionsDir, "probe-sdk-subpath.ts");
		writeFileSync(
			sdkSubpathTsExtPath,
			[
				'import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent/sdk";',
				"",
				"export default function (pi: { registerCommand: (name: string, options: unknown) => void }): void {",
				"\t(globalThis as Record<string, unknown>).__piBundledSdkSubpathTsProbe = { AgentSession, SessionManager };",
				'\tpi.registerCommand("probe-sdk-subpath-ts", { description: "probe", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const sdkSubpathMjsExtPath = join(extensionsDir, "probe-sdk-subpath.mjs");
		writeFileSync(
			sdkSubpathMjsExtPath,
			[
				'import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent/sdk";',
				"",
				"export default function (pi) {",
				"\tglobalThis.__piBundledSdkSubpathMjsProbe = { AgentSession, SessionManager };",
				'\tpi.registerCommand("probe-sdk-subpath-mjs", { description: "probe", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const externalSdkSubpathMjsExtPath = join(externalDir, "probe-external-sdk-subpath.mjs");
		writeFileSync(
			externalSdkSubpathMjsExtPath,
			[
				'import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent/sdk";',
				"",
				"export default function (pi) {",
				"\tglobalThis.__piBundledSdkExternalSubpathMjsProbe = { AgentSession, SessionManager };",
				'\tpi.registerCommand("probe-external-sdk-subpath-mjs", { description: "probe", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const allExtensionPaths = [
			tsExtPath,
			mjsExtPath,
			esmJsExtPath,
			externalMjsExtPath,
			sdkSubpathTsExtPath,
			sdkSubpathMjsExtPath,
			externalSdkSubpathMjsExtPath,
		];

		const expectedBundlePath = realpathSync(resolve(packageDir, packageJson.exports["./sdk"].import));
		// #635: a host can select a different Pi SDK by resolving from its package root.
		const alternate = join(root, "selected-pi");
		mkdirSync(alternate);
		writeFileSync(join(alternate, "sdk.js"), 'module.exports = { alternateMarker: "alternate-sdk" };\n');
		writeFileSync(
			join(alternate, "package.json"),
			JSON.stringify({
				name: "@earendil-works/pi-coding-agent",
				exports: { "./sdk": "./sdk.js" },
			}),
		);
		const legacy = join(root, "legacy-pi");
		mkdirSync(legacy);
		writeFileSync(
			join(legacy, "package.json"),
			JSON.stringify({
				name: "@earendil-works/pi-coding-agent",
				exports: { ".": "./index.js" },
			}),
		);
		// Standalone .mjs with no enclosing package.json (Node 24+ findPackageJSON returns a directory).
		const noPkgDir = join(root, "no-pkg");
		mkdirSync(noPkgDir);
		const noPkgMjsPath = join(noPkgDir, "standalone.mjs");
		writeFileSync(
			noPkgMjsPath,
			'export async function loadHostSdk() { return await import("@earendil-works/pi-coding-agent/sdk"); }\n',
		);
		const hostEntryPath = join(hostDir, "host.mjs");
		writeFileSync(
			hostEntryPath,
			[
				'import assert from "node:assert/strict";',
				'import { realpathSync } from "node:fs";',
				'import { createRequire } from "node:module";',
				'import { fileURLToPath } from "node:url";',
				'const resolved = realpathSync(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/sdk")));',
				`assert.equal(resolved, ${JSON.stringify(expectedBundlePath)});`,
				'const requiredPath = realpathSync(createRequire(import.meta.url).resolve("@earendil-works/pi-coding-agent/sdk"));',
				`assert.equal(requiredPath, ${JSON.stringify(expectedBundlePath)});`,
				'const sdk = await import("@earendil-works/pi-coding-agent/sdk");',
				`const loaded = await sdk.discoverAndLoadExtensions(${JSON.stringify(allExtensionPaths)}, ${JSON.stringify(hostDir)}, ${JSON.stringify(agentDir)});`,
				"assert.deepEqual(loaded.errors, []);",
				"assert.equal(loaded.extensions.length, 7);",
				'const specifier = "@earendil-works/pi-coding-agent/sdk";',
				`process.env.PI_PACKAGE_DIR = ${JSON.stringify(alternate)};`,
				"assert.match(import.meta.resolve(specifier), /^pi-virtual:/);",
				"assert.equal(createRequire(import.meta.url)(specifier).SessionManager, sdk.SessionManager);",
				`assert.equal(createRequire(${JSON.stringify(join(packageDir, "package.json"))})(specifier).SessionManager, sdk.SessionManager);`,
				`const standaloneSdk = await (await import(${JSON.stringify(pathToFileURL(noPkgMjsPath).href)})).loadHostSdk();`,
				"assert.equal(standaloneSdk.SessionManager, sdk.SessionManager);",
				`assert.equal(createRequire(${JSON.stringify(join(alternate, "package.json"))}).resolve(specifier), ${JSON.stringify(realpathSync(join(alternate, "sdk.js")))});`,
				`assert.equal(createRequire(${JSON.stringify(join(alternate, "package.json"))})(specifier).alternateMarker, "alternate-sdk");`,
				`assert.throws(() => createRequire(${JSON.stringify(join(legacy, "package.json"))}).resolve(specifier), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });`,
				`assert.throws(() => createRequire(${JSON.stringify(join(legacy, "package.json"))})(specifier), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });`,
				"assert.equal(globalThis.__piBundledSdkTsProbe?.SessionManager, sdk.SessionManager);",
				"assert.equal(globalThis.__piBundledSdkTsProbe?.AgentSession, sdk.AgentSession);",
				"assert.equal(globalThis.__piBundledSdkMjsProbe?.SessionManager, sdk.SessionManager);",
				"assert.equal(globalThis.__piBundledSdkMjsProbe?.AgentSession, sdk.AgentSession);",
				"assert.equal(globalThis.__piBundledSdkEsmJsProbe?.SessionManager, sdk.SessionManager);",
				"assert.equal(globalThis.__piBundledSdkEsmJsProbe?.AgentSession, sdk.AgentSession);",
				"assert.equal(globalThis.__piBundledSdkExternalMjsProbe?.SessionManager, sdk.SessionManager);",
				"assert.equal(globalThis.__piBundledSdkExternalMjsProbe?.AgentSession, sdk.AgentSession);",
				"assert.equal(globalThis.__piBundledSdkSubpathTsProbe?.SessionManager, sdk.SessionManager);",
				"assert.equal(globalThis.__piBundledSdkSubpathTsProbe?.AgentSession, sdk.AgentSession);",
				"assert.equal(globalThis.__piBundledSdkSubpathMjsProbe?.SessionManager, sdk.SessionManager);",
				"assert.equal(globalThis.__piBundledSdkSubpathMjsProbe?.AgentSession, sdk.AgentSession);",
				"assert.equal(globalThis.__piBundledSdkExternalSubpathMjsProbe?.SessionManager, sdk.SessionManager);",
				"assert.equal(globalThis.__piBundledSdkExternalSubpathMjsProbe?.AgentSession, sdk.AgentSession);",
			].join("\n"),
		);

		execFileSync(process.execPath, [hostEntryPath], {
			cwd: hostDir,
			env: { ...process.env, XDG_CACHE_HOME: xdgCache },
			stdio: "pipe",
			timeout: 30_000,
		});

		const expectedRootPath = realpathSync(resolve(packageDir, packageJson.exports["."].import));
		const unbundledHostEntryPath = join(hostDir, "unbundled-host.mjs");
		writeFileSync(
			unbundledHostEntryPath,
			[
				'import assert from "node:assert/strict";',
				'import { realpathSync } from "node:fs";',
				'import { fileURLToPath } from "node:url";',
				'const resolved = realpathSync(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));',
				`assert.equal(resolved, ${JSON.stringify(expectedRootPath)});`,
				'const sdk = await import("@earendil-works/pi-coding-agent");',
				`const loaded = await sdk.discoverAndLoadExtensions(${JSON.stringify([sdkSubpathTsExtPath, sdkSubpathMjsExtPath, externalSdkSubpathMjsExtPath])}, ${JSON.stringify(hostDir)}, ${JSON.stringify(agentDir)});`,
				"assert.deepEqual(loaded.errors, []);",
				"assert.equal(loaded.extensions.length, 3);",
				"assert.equal(globalThis.__piBundledSdkSubpathTsProbe?.SessionManager, sdk.SessionManager);",
				"assert.equal(globalThis.__piBundledSdkSubpathTsProbe?.AgentSession, sdk.AgentSession);",
				"assert.equal(globalThis.__piBundledSdkSubpathMjsProbe?.SessionManager, sdk.SessionManager);",
				"assert.equal(globalThis.__piBundledSdkSubpathMjsProbe?.AgentSession, sdk.AgentSession);",
				"assert.equal(globalThis.__piBundledSdkExternalSubpathMjsProbe?.SessionManager, sdk.SessionManager);",
				"assert.equal(globalThis.__piBundledSdkExternalSubpathMjsProbe?.AgentSession, sdk.AgentSession);",
			].join("\n"),
		);

		execFileSync(process.execPath, [unbundledHostEntryPath], {
			cwd: hostDir,
			env: { ...process.env, XDG_CACHE_HOME: xdgCache },
			stdio: "pipe",
			timeout: 30_000,
		});
	});

	test("source-resolver maps @earendil-works/pi-coding-agent/sdk to src/index.ts with shared class identities", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-sdk-source-resolver-"));
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		const xdgCache = join(root, "xdg-cache");
		mkdirSync(agentDir, { recursive: true });

		const mjsExtPath = join(root, "probe-source-sdk.mjs");
		writeFileSync(
			mjsExtPath,
			[
				'import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent/sdk";',
				"",
				"export default function (pi) {",
				"\tglobalThis.__piSourceSdkMjsProbe = { AgentSession, SessionManager };",
				'\tpi.registerCommand("probe-source-sdk", { description: "probe", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const script = [
			'import assert from "node:assert/strict";',
			'const rootPkg = await import("@earendil-works/pi-coding-agent");',
			'const sdkPkg = await import("@earendil-works/pi-coding-agent/sdk");',
			"assert.equal(sdkPkg.SessionManager, rootPkg.SessionManager);",
			"assert.equal(sdkPkg.AgentSession, rootPkg.AgentSession);",
			`const loaded = await rootPkg.discoverAndLoadExtensions(${JSON.stringify([mjsExtPath])}, ${JSON.stringify(root)}, ${JSON.stringify(agentDir)});`,
			"assert.deepEqual(loaded.errors, []);",
			"assert.equal(loaded.extensions.length, 1);",
			"assert.equal(globalThis.__piSourceSdkMjsProbe?.SessionManager, rootPkg.SessionManager);",
			"assert.equal(globalThis.__piSourceSdkMjsProbe?.AgentSession, rootPkg.AgentSession);",
		].join("\n");

		execFileSync(
			process.execPath,
			["--import", "./src/experimental/source-resolver.ts", "--input-type=module", "-e", script],
			{
				cwd: packageDir,
				env: { ...process.env, XDG_CACHE_HOME: xdgCache },
				stdio: "pipe",
				timeout: 30_000,
			},
		);
	});

	test("bundled virtual shims stay lazy for providers/all, expose providers/openai, preserve pi-virtual: & typebox defaults, and use native Node TS with filtered fallback", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-bundle-virtual-lazy-"));
		tempDirs.push(root);
		const hostDir = join(root, "host-app");
		const extDir = join(hostDir, "extensions");
		const agentDir = join(root, "agent");
		const xdgCache = join(root, "xdg-cache");
		mkdirSync(extDir, { recursive: true });
		mkdirSync(join(hostDir, "node_modules", "@earendil-works"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		writeFileSync(
			join(hostDir, "package.json"),
			JSON.stringify({ name: "bundle-virtual-probe", private: true, type: "module" }),
		);
		symlinkSync(packageDir, join(hostDir, "node_modules", "@earendil-works", "pi-coding-agent"), "dir");

		// 1. Verify the OpenAI shim does not load providers/all and only expands its catalog on demand.
		const openaiShimUrl = pathToFileURL(resolve(packageDir, "dist/bundle/virtual/pi-ai-providers-openai.js")).href;
		const openaiProviderUrl = pathToFileURL(resolve(packageDir, "../ai/dist/providers/openai.js")).href;
		const providersAllShimPath = resolve(packageDir, "dist/bundle/virtual/pi-ai-providers-all.js");
		const shimIsolationScript = join(hostDir, "check-openai-shim.mjs");
		writeFileSync(
			shimIsolationScript,
			[
				'import assert from "node:assert/strict";',
				'import { readFileSync } from "node:fs";',
				'import { registerHooks, syncBuiltinESMExports } from "node:module";',
				'import zlib from "node:zlib";',
				`const catalog = readFileSync(new URL("./data/openai.json", ${JSON.stringify(openaiProviderUrl)}));`,
				"const inflate = zlib.inflateRawSync;",
				"let catalogLoads = 0;",
				"zlib.inflateRawSync = (...args) => { const raw = inflate(...args); if (raw.equals(catalog)) catalogLoads++; return raw; };",
				"syncBuiltinESMExports();",
				"const loadedUrls = [];",
				"registerHooks({ load(url, ctx, nextLoad) { loadedUrls.push(url); return nextLoad(url, ctx); } });",
				`const mod = await import(${JSON.stringify(openaiShimUrl)});`,
				'assert.equal(mod.openaiProvider().id, "openai");',
				'assert.equal(loadedUrls.some((u) => u.includes("pi-ai-providers-all")), false);',
				'assert.equal(loadedUrls.some((u) => u.includes("models.generated")), false);',
				`assert.equal(readFileSync(${JSON.stringify(providersAllShimPath)}, "utf8").includes("builtinProviders"), true);`,
				"assert.equal(catalogLoads, 0);",
				`const unbundled = await import(${JSON.stringify(openaiProviderUrl)});`,
				"const expectedModels = unbundled.openaiProvider().getAllModels();",
				"assert.ok(expectedModels.length > 0);",
				"assert.deepEqual(mod.openaiProvider().getAllModels(), expectedModels);",
				"assert.equal(catalogLoads, 1);",
				"assert.deepEqual(mod.openaiProvider().getAllModels(), expectedModels);",
				"assert.equal(catalogLoads, 1);",
			].join("\n"),
		);
		execFileSync(process.execPath, [shimIsolationScript], {
			cwd: hostDir,
			env: { ...process.env, XDG_CACHE_HOME: xdgCache },
			stdio: "pipe",
			timeout: 30_000,
		});

		// 2. Native .ts extension using .js -> .ts, .mjs -> .mts, providers/openai, pi-ai StringEnum, typebox default+named
		writeFileSync(join(extDir, "ts-helper.ts"), 'export const tsHelperValue = "from-ts-helper";\n');
		writeFileSync(join(extDir, "mts-helper.mts"), 'export const mtsHelperValue = "from-mts-helper";\n');
		writeFileSync(join(extDir, "prefer-js.js"), 'export const preferValue = "from-js";\n');
		writeFileSync(join(extDir, "prefer-js.ts"), 'export const preferValue = "from-ts";\n');

		const nativeTsExtPath = join(extDir, "native-ext.ts");
		writeFileSync(
			nativeTsExtPath,
			[
				'import { createRequire } from "node:module";',
				'import { SessionManager } from "@earendil-works/pi-coding-agent";',
				'import { StringEnum } from "@earendil-works/pi-ai";',
				'import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";',
				'import { openaiProvider as legacyOpenaiProvider } from "@mariozechner/pi-ai/providers/openai";',
				'import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";',
				'import { openaiCodexProvider as legacyOpenaiCodexProvider } from "@mariozechner/pi-ai/providers/openai-codex";',
				'import { estimateMediaTokens } from "@earendil-works/pi-ai/utils/estimate";',
				'import { estimateMediaTokens as legacyEstimateMediaTokens } from "@mariozechner/pi-ai/utils/estimate";',
				'import TypeDefault, { Type } from "typebox";',
				'import CompileDefault from "typebox/compile";',
				'import ValueDefault from "typebox/value";',
				'import { tsHelperValue } from "./ts-helper.js";',
				'import { mtsHelperValue } from "./mts-helper.mjs";',
				'import { preferValue } from "./prefer-js.js";',
				"",
				"export default function (pi: { registerCommand: (name: string, options: unknown) => void }): void {",
				"\tconst req = createRequire(import.meta.url);",
				'\tconst cjsOpenai = req("@earendil-works/pi-ai/providers/openai") as { openaiProvider: () => { id: string } };',
				"\t(globalThis as Record<string, unknown>).__piNativeTsProbe = {",
				"\t\tSessionManager,",
				"\t\topenaiId: openaiProvider().id,",
				"\t\tlegacyOpenaiId: legacyOpenaiProvider().id,",
				"\t\topenaiCodexId: openaiCodexProvider().id,",
				"\t\tlegacyOpenaiCodexId: legacyOpenaiCodexProvider().id,",
				'\t\thasEstimate: typeof estimateMediaTokens === "function",',
				"\t\testimateSame: estimateMediaTokens === legacyEstimateMediaTokens,",
				"\t\tcjsOpenaiId: cjsOpenai.openaiProvider().id,",
				'\t\tresolvedOpenaiUrl: import.meta.resolve("@earendil-works/pi-ai/providers/openai"),',
				'\t\tresolvedLegacyOpenaiUrl: import.meta.resolve("@mariozechner/pi-ai/providers/openai"),',
				'\t\tresolvedCodexUrl: import.meta.resolve("@earendil-works/pi-ai/providers/openai-codex"),',
				'\t\tresolvedEstimateUrl: import.meta.resolve("@earendil-works/pi-ai/utils/estimate"),',
				'\t\tstringEnumSchema: StringEnum(["a", "b"]),',
				"\t\ttypeSame: TypeDefault === Type,",
				'\t\thasCompile: typeof CompileDefault === "function",',
				'\t\thasValue: typeof ValueDefault?.Check === "function",',
				"\t\ttsHelperValue,",
				"\t\tmtsHelperValue,",
				"\t\tpreferValue,",
				"\t};",
				'\tpi.registerCommand("native-ext", { description: "native", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const nativeOnlyScript = join(hostDir, "check-native-only.mjs");
		writeFileSync(
			nativeOnlyScript,
			[
				'import assert from "node:assert/strict";',
				'import { existsSync } from "node:fs";',
				'import { registerHooks } from "node:module";',
				'import { join } from "node:path";',
				"const shims = new Set();",
				'registerHooks({ load(url, ctx, nextLoad) { if (url.includes("/bundle/virtual/")) shims.add(url.split("/").pop()); return nextLoad(url, ctx); } });',
				'const sdk = await import("@earendil-works/pi-coding-agent/sdk");',
				`const loaded = await sdk.discoverAndLoadExtensions([${JSON.stringify(nativeTsExtPath)}], ${JSON.stringify(hostDir)}, ${JSON.stringify(agentDir)});`,
				"assert.deepEqual(loaded.errors, []);",
				"assert.equal(loaded.extensions.length, 1);",
				"const probe = globalThis.__piNativeTsProbe;",
				"assert.equal(probe.SessionManager, sdk.SessionManager);",
				'assert.equal(probe.openaiId, "openai");',
				'assert.equal(probe.legacyOpenaiId, "openai");',
				'assert.equal(probe.openaiCodexId, "openai-codex");',
				'assert.equal(probe.legacyOpenaiCodexId, "openai-codex");',
				"assert.equal(probe.hasEstimate, true);",
				"assert.equal(probe.estimateSame, true);",
				'assert.equal(probe.cjsOpenaiId, "openai");',
				"assert.match(probe.resolvedOpenaiUrl, /^pi-virtual:/);",
				"assert.match(probe.resolvedLegacyOpenaiUrl, /^pi-virtual:/);",
				"assert.match(probe.resolvedCodexUrl, /^pi-virtual:/);",
				"assert.match(probe.resolvedEstimateUrl, /^pi-virtual:/);",
				'assert.deepEqual(probe.stringEnumSchema.enum, ["a", "b"]);',
				"assert.equal(probe.typeSame, true);",
				"assert.equal(probe.hasCompile, true);",
				"assert.equal(probe.hasValue, true);",
				'assert.equal(probe.tsHelperValue, "from-ts-helper");',
				'assert.equal(probe.mtsHelperValue, "from-mts-helper");',
				'assert.equal(probe.preferValue, "from-js");',
				// Native TS path must not have created jiti cache or loaded pi-ai-providers-all virtual shim
				`assert.equal(existsSync(join(${JSON.stringify(xdgCache)}, "pi", "jiti")), false);`,
				'assert.equal(shims.has("pi-ai-providers-openai.js"), true);',
				'assert.equal(shims.has("pi-ai-providers-openai-codex.js"), true);',
				'assert.equal(shims.has("pi-ai-utils-estimate.js"), true);',
				'assert.equal(shims.has("pi-ai-providers-all.js"), false);',
			].join("\n"),
		);
		execFileSync(process.execPath, [nativeOnlyScript], {
			cwd: hostDir,
			env: { ...process.env, XDG_CACHE_HOME: xdgCache },
			stdio: "pipe",
			timeout: 30_000,
		});

		// 3. Filtered fallback (TS enum -> jiti, runtime throw -> NOT re-run in jiti),
		//    preserve pi-virtual: mode after jiti init, /reload cache-busting, & deterministic order
		const linkFallbackPath = join(extDir, "link-fallback.ts");
		writeFileSync(
			join(extDir, "parameter-property.ts"),
			"export class Command { constructor(readonly name: string) {} }\n",
		);
		writeFileSync(
			linkFallbackPath,
			[
				'import { SessionManager } from "@earendil-works/pi-coding-agent";',
				'import { Type } from "typebox";',
				'import { Command } from "./parameter-property.ts";',
				'export default function () { globalThis.linkProbe = [SessionManager, Type.String().type, new Command("ok").name]; }',
			].join("\n"),
		);
		const enumExtPath = join(extDir, "enum-fallback.ts");
		writeFileSync(
			enumExtPath,
			[
				'import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";',
				'import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";',
				"enum Mode { Fast = 'fast' }",
				"export default async function (pi: { registerCommand: (name: string, options: unknown) => void }): Promise<void> {",
				"\tawait new Promise((r) => setTimeout(r, 20));",
				"\t((globalThis as Record<string, unknown>).__piOrder ??= [] as string[]);",
				"\t((globalThis as Record<string, unknown>).__piOrder as string[]).push('enum');",
				"\t(globalThis as Record<string, unknown>).__piEnumProbe = { mode: Mode.Fast, AgentSession, SessionManager, openaiId: openaiProvider().id };",
				'\tpi.registerCommand("cmd-enum", { description: "enum", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const runtimeBoomExtPath = join(extDir, "runtime-boom.ts");
		writeFileSync(
			runtimeBoomExtPath,
			[
				"const g = globalThis as Record<string, unknown>;",
				"g.__piBoomCount = ((g.__piBoomCount as number | undefined) ?? 0) + 1;",
				'throw new Error("runtime-eval-boom");',
				"export default function () {}",
			].join("\n"),
		);

		const fastExtPath = join(extDir, "fast-second.ts");
		writeFileSync(
			fastExtPath,
			[
				"export default function (pi: { registerCommand: (name: string, options: unknown) => void }): void {",
				"\t((globalThis as Record<string, unknown>).__piOrder ??= [] as string[]);",
				"\t((globalThis as Record<string, unknown>).__piOrder as string[]).push('fast');",
				'\tpi.registerCommand("cmd-fast", { description: "fast", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const reloadHelperPath = join(extDir, "reload-helper.ts");
		writeFileSync(reloadHelperPath, 'export const helperVersion = "helper-v1";\n');

		const reloadDirectHelperPath = join(extDir, "reload-direct-helper.ts");
		writeFileSync(reloadDirectHelperPath, 'export const directHelperVersion = "direct-v1";\n');

		const reloadExtPath = join(extDir, "reloadable.ts");
		writeFileSync(
			reloadExtPath,
			[
				'import { helperVersion } from "./reload-helper.js";',
				'import { directHelperVersion } from "./reload-direct-helper.ts";',
				"const g = globalThis as Record<string, unknown>;",
				"g.__piReloadLoads = ((g.__piReloadLoads as number | undefined) ?? 0) + 1;",
				'export default function () { g.__piReloadVersion = ["entry-v1", helperVersion, directHelperVersion].join("|"); }',
			].join("\n"),
		);

		// Managed npm TypeScript extension package under <agentDir>/npm/node_modules/<pkg>/src/index.ts
		const npmTsPkgDir = join(agentDir, "npm", "node_modules", "npm-ts-ext");
		mkdirSync(join(npmTsPkgDir, "src"), { recursive: true });
		writeFileSync(
			join(npmTsPkgDir, "package.json"),
			JSON.stringify({
				name: "npm-ts-ext",
				version: "1.0.0",
				type: "module",
				pi: { extensions: ["./src/index.ts"] },
			}),
		);
		writeFileSync(
			join(npmTsPkgDir, "src", "helper.ts"),
			'export const npmHelperValue: string = "from-npm-ts-helper";\n',
		);
		writeFileSync(
			join(npmTsPkgDir, "src", "index.ts"),
			[
				'import { SessionManager } from "@earendil-works/pi-coding-agent";',
				'import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";',
				'import { npmHelperValue } from "./helper.js";',
				"export default function (pi: { registerCommand: (name: string, options: unknown) => void }): void {",
				"\t(globalThis as Record<string, unknown>).__piNpmTsProbe = {",
				"\t\tSessionManager,",
				"\t\topenaiId: openaiProvider().id,",
				"\t\tnpmHelperValue,",
				"\t};",
				'\tpi.registerCommand("cmd-npm-ts", { description: "npm ts", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		// Extension outside node_modules importing a directory module and a TypeScript dependency inside node_modules
		mkdirSync(join(extDir, "dir-mod"), { recursive: true });
		writeFileSync(join(extDir, "dir-mod", "index.ts"), 'export const dirValue: string = "from-dir-index";\n');
		const tsDepDir = join(hostDir, "node_modules", "ts-only-dep");
		mkdirSync(tsDepDir, { recursive: true });
		writeFileSync(
			join(tsDepDir, "package.json"),
			JSON.stringify({ name: "ts-only-dep", version: "1.0.0", type: "module", exports: "./index.ts" }),
		);
		writeFileSync(join(tsDepDir, "index.ts"), 'export const tsDepValue: string = "from-nm-ts-dep";\n');
		const dirAndNmDepExtPath = join(extDir, "dir-and-nm-dep.ts");
		writeFileSync(
			dirAndNmDepExtPath,
			[
				'import { dirValue } from "./dir-mod";',
				'import { tsDepValue } from "ts-only-dep";',
				"export default function (pi: { registerCommand: (name: string, options: unknown) => void }): void {",
				"\t(globalThis as Record<string, unknown>).__piDirNmProbe = { dirValue, tsDepValue };",
				'\tpi.registerCommand("cmd-dir-nm", { description: "dir+nm", handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const combinedScript = join(hostDir, "check-fallback-reload-order.mjs");
		writeFileSync(
			combinedScript,
			[
				'import assert from "node:assert/strict";',
				'import { writeFileSync } from "node:fs";',
				'import { registerHooks } from "node:module";',
				"const shims = new Set();",
				'registerHooks({ load(url, ctx, nextLoad) { if (url.includes("/bundle/virtual/")) shims.add(url.split("/").pop()); return nextLoad(url, ctx); } });',
				'const sdk = await import("@earendil-works/pi-coding-agent/sdk");',
				`const linked = await sdk.discoverAndLoadExtensions([${JSON.stringify(linkFallbackPath)}], ${JSON.stringify(hostDir)}, ${JSON.stringify(agentDir)});`,
				"assert.deepEqual(linked.errors, []);",
				'assert.deepEqual(globalThis.linkProbe, [sdk.SessionManager, "string", "ok"]);',
				'assert.ok(shims.has("coding-agent.js") && shims.has("typebox.js"));',
				'assert.equal(shims.has("pi-ai-providers-all.js"), false);',
				`const ordered = await sdk.discoverAndLoadExtensions([${JSON.stringify(enumExtPath)}, ${JSON.stringify(runtimeBoomExtPath)}, ${JSON.stringify(fastExtPath)}, ${JSON.stringify(dirAndNmDepExtPath)}], ${JSON.stringify(hostDir)}, ${JSON.stringify(agentDir)});`,
				"assert.equal(ordered.extensions.length, 3);",
				"assert.equal(ordered.errors.length, 1);",
				"assert.match(ordered.errors[0].error, /runtime-eval-boom/);",
				"assert.equal(globalThis.__piBoomCount, 1);",
				'assert.deepEqual(globalThis.__piOrder, ["enum", "fast"]);',
				'assert.deepEqual(ordered.extensions.map((ext) => Array.from(ext.commands.keys())), [["cmd-enum"], ["cmd-fast"], ["cmd-dir-nm"]]);',
				'assert.deepEqual(globalThis.__piDirNmProbe, { dirValue: "from-dir-index", tsDepValue: "from-nm-ts-dep" });',
				"assert.equal(globalThis.__piEnumProbe.SessionManager, sdk.SessionManager);",
				"assert.equal(globalThis.__piEnumProbe.AgentSession, sdk.AgentSession);",
				'assert.equal(globalThis.__piEnumProbe.mode, "fast");',
				'assert.equal(globalThis.__piEnumProbe.openaiId, "openai");',
				// Native imports still see the host's virtual modules after Jiti initializes.
				'assert.match(import.meta.resolve("@earendil-works/pi-coding-agent/sdk"), /^pi-virtual:/);',
				// Managed npm TypeScript extension package under <agentDir>/npm/node_modules/<pkg>/src/index.ts
				"const npmLoader = new sdk.DefaultResourceLoader({",
				`	cwd: ${JSON.stringify(hostDir)},`,
				`	agentDir: ${JSON.stringify(agentDir)},`,
				'	settingsManager: sdk.SettingsManager.inMemory({ packages: ["npm:npm-ts-ext"] }),',
				"	noSkills: true,",
				"	noPromptTemplates: true,",
				"	noThemes: true,",
				"});",
				"await npmLoader.reload();",
				"assert.deepEqual(npmLoader.getExtensions().errors, []);",
				'assert.equal(npmLoader.getExtensions().extensions.some((ext) => ext.commands.has("cmd-npm-ts")), true);',
				"assert.equal(globalThis.__piNpmTsProbe?.SessionManager, sdk.SessionManager);",
				'assert.equal(globalThis.__piNpmTsProbe?.openaiId, "openai");',
				'assert.equal(globalThis.__piNpmTsProbe?.npmHelperValue, "from-npm-ts-helper");',
				// /reload cache busting via DefaultResourceLoader.reload(), including relative .js -> .ts & .ts submodules
				"const loader = new sdk.DefaultResourceLoader({",
				`	cwd: ${JSON.stringify(hostDir)},`,
				`	agentDir: ${JSON.stringify(agentDir)},`,
				"	noSkills: true,",
				"	noPromptTemplates: true,",
				"	noThemes: true,",
				`	additionalExtensionPaths: [${JSON.stringify(reloadExtPath)}],`,
				"});",
				"await loader.reload();",
				"assert.equal(globalThis.__piReloadLoads, 1);",
				'assert.equal(globalThis.__piReloadVersion, "entry-v1|helper-v1|direct-v1");',
				`writeFileSync(${JSON.stringify(reloadHelperPath)}, 'export const helperVersion = "helper-v2";\\n');`,
				`writeFileSync(${JSON.stringify(reloadDirectHelperPath)}, 'export const directHelperVersion = "direct-v2";\\n');`,
				`writeFileSync(${JSON.stringify(reloadExtPath)}, 'import { helperVersion } from "./reload-helper.js";\\nimport { directHelperVersion } from "./reload-direct-helper.ts";\\nconst g = globalThis; g.__piReloadLoads = (g.__piReloadLoads ?? 0) + 1; export default function () { g.__piReloadVersion = ["entry-v2", helperVersion, directHelperVersion].join("|"); }\\n');`,
				"await loader.reload();",
				"assert.equal(globalThis.__piReloadLoads, 2);",
				'assert.equal(globalThis.__piReloadVersion, "entry-v2|helper-v2|direct-v2");',
			].join("\n"),
		);
		execFileSync(process.execPath, [combinedScript], {
			cwd: hostDir,
			env: { ...process.env, XDG_CACHE_HOME: xdgCache },
			stdio: "pipe",
			timeout: 30_000,
		});

		// Verify unbundled root entry also loads a node_modules TypeScript extension cleanly on cold startup
		const rootNpmTsScript = join(hostDir, "check-root-npm-ts.mjs");
		writeFileSync(
			rootNpmTsScript,
			[
				'import assert from "node:assert/strict";',
				'const rootSdk = await import("@earendil-works/pi-coding-agent");',
				`const loaded = await rootSdk.discoverAndLoadExtensions([${JSON.stringify(join(npmTsPkgDir, "src", "index.ts"))}], ${JSON.stringify(hostDir)}, ${JSON.stringify(agentDir)});`,
				"assert.deepEqual(loaded.errors, []);",
				"assert.equal(loaded.extensions.length, 1);",
				"assert.equal(globalThis.__piNpmTsProbe?.SessionManager, rootSdk.SessionManager);",
				'assert.equal(globalThis.__piNpmTsProbe?.openaiId, "openai");',
				'assert.equal(globalThis.__piNpmTsProbe?.npmHelperValue, "from-npm-ts-helper");',
			].join("\n"),
		);
		execFileSync(process.execPath, [rootNpmTsScript], {
			cwd: hostDir,
			env: { ...process.env, XDG_CACHE_HOME: xdgCache },
			stdio: "pipe",
			timeout: 30_000,
		});
	});
});
