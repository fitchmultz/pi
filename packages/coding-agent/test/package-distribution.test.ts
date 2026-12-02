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
});
