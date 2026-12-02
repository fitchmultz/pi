import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

interface CodingAgentPackageJson {
	bin: { pi: string };
	main: string;
	exports: {
		".": { import: string; types: string };
		"./sdk": { import: string; types: string };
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
		expect(packageJson.exports["./sdk"].types).toBe("./dist/index.d.ts");
		expect(packageJson.exports["./rpc-entry"].import).toBe("./dist/bundle/rpc-entry.js");
		expect(existsSync(resolve(packageDir, packageJson.exports["./sdk"].import))).toBe(true);
		expect(existsSync(resolve(packageDir, packageJson.exports["./sdk"].types))).toBe(true);
	});

	test("bundled ./sdk export shares SessionManager and AgentSession identities with extensions via VIRTUAL_MODULES", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-sdk-bundle-ext-"));
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		const xdgCache = join(root, "xdg-cache");
		mkdirSync(agentDir, { recursive: true });

		const tsExtPath = join(root, "probe-ts.ts");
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

		const mjsExtPath = join(root, "probe-mjs.mjs");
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

		const expectedBundlePath = realpathSync(resolve(packageDir, packageJson.exports["./sdk"].import));
		const script = [
			'import assert from "node:assert/strict";',
			'import { realpathSync } from "node:fs";',
			'import { fileURLToPath } from "node:url";',
			'const resolved = realpathSync(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/sdk")));',
			`assert.equal(resolved, ${JSON.stringify(expectedBundlePath)});`,
			'const sdk = await import("@earendil-works/pi-coding-agent/sdk");',
			`const loaded = await sdk.discoverAndLoadExtensions(${JSON.stringify([tsExtPath, mjsExtPath])}, ${JSON.stringify(root)}, ${JSON.stringify(agentDir)});`,
			"assert.deepEqual(loaded.errors, []);",
			"assert.equal(loaded.extensions.length, 2);",
			"assert.equal(globalThis.__piBundledSdkTsProbe?.SessionManager, sdk.SessionManager);",
			"assert.equal(globalThis.__piBundledSdkTsProbe?.AgentSession, sdk.AgentSession);",
			"assert.equal(globalThis.__piBundledSdkMjsProbe?.SessionManager, sdk.SessionManager);",
			"assert.equal(globalThis.__piBundledSdkMjsProbe?.AgentSession, sdk.AgentSession);",
		].join("\n");

		execFileSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: packageDir,
			env: { ...process.env, XDG_CACHE_HOME: xdgCache },
			stdio: "pipe",
			timeout: 30_000,
		});
	});
});
