import { spawnSync } from "node:child_process";
import fs, { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import {
	detectInstallChange,
	detectInstallMethod,
	findNodePackageDir,
	getConfiguredSelfUpdateArgv,
	getSelfUpdateCommand,
	getSelfUpdateUnavailableInstruction,
	getUpdateInstruction,
	makeConfiguredSelfUpdateCommand,
	VERSION,
} from "../src/config.ts";

const execPathDescriptor = Object.getOwnPropertyDescriptor(process, "execPath");
const originalPath = process.env.PATH ?? "";
const originalArgv1 = process.argv[1];
let tempDir: string | undefined;

function setExecPath(value: string): void {
	Object.defineProperty(process, "execPath", { value, configurable: true });
}

afterEach(() => {
	if (execPathDescriptor) {
		Object.defineProperty(process, "execPath", execPathDescriptor);
	}
	if (originalArgv1 === undefined) {
		process.argv.splice(1, 1);
	} else {
		process.argv[1] = originalArgv1;
	}
	if (tempDir) {
		chmodSync(tempDir, 0o700);
		rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	}
});

function writeFakeCli(binDir: string, name: string, expectedArgs: string[], output: string): void {
	const file = join(binDir, process.platform === "win32" ? `${name}.cmd` : name);
	const body =
		process.platform === "win32"
			? `@echo off\r\n${expectedArgs.map((arg, i) => `if "%${i + 1}"=="${arg}"`).join(" ")} echo ${output}\r\n`
			: `#!/bin/sh\nif ${expectedArgs.map((arg, i) => `[ "$${i + 1}" = "${arg}" ]`).join(" && ")}; then\n\tprintf '%s\\n' '${output.replaceAll("'", "'\\''")}'\n\texit 0\nfi\nexit 1\n`;
	writeFileSync(file, body);
	chmodSync(file, 0o755);
}

function createNpmPrefixInstall(template = "pi-prefix-"): { prefix: string; packageDir: string } {
	const prefix = mkdtempSync(join(tmpdir(), template));
	const packageDir = join(prefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
	mkdirSync(packageDir, { recursive: true });
	tempDir = prefix;
	vi.stubEnv("PI_PACKAGE_DIR", packageDir);
	setExecPath(join(packageDir, "dist", "cli.js"));
	return { prefix, packageDir };
}

function createGlobalInstall(manager: "pnpm" | "yarn" | "bun"): { packageDir: string } {
	const temp = mkdtempSync(join(tmpdir(), `pi-${manager}-`));
	tempDir = temp;
	if (manager === "pnpm") {
		const binDir = join(temp, "bin");
		const root = join(temp, "pnpm", "global", "5", "node_modules");
		const packageDir = join(root, "@mariozechner", "pi-coding-agent");
		mkdirSync(packageDir, { recursive: true });
		mkdirSync(binDir, { recursive: true });
		writeFakeCli(binDir, "pnpm", ["root", "-g"], root);
		vi.stubEnv("PATH", `${binDir}${delimiter}${originalPath}`);
		vi.stubEnv("PI_PACKAGE_DIR", packageDir);
		setExecPath(
			join(
				root,
				".pnpm",
				"@mariozechner+pi-coding-agent@0.0.0",
				"node_modules",
				"@mariozechner",
				"pi-coding-agent",
				"dist",
				"cli.js",
			),
		);
		return { packageDir };
	}
	if (manager === "yarn") {
		const binDir = join(temp, "bin");
		const globalDir = join(temp, "yarn", "global");
		const packageDir = join(globalDir, "node_modules", "@mariozechner", "pi-coding-agent");
		mkdirSync(packageDir, { recursive: true });
		mkdirSync(binDir, { recursive: true });
		writeFakeCli(binDir, "yarn", ["global", "dir"], globalDir);
		vi.stubEnv("PATH", `${binDir}${delimiter}${originalPath}`);
		vi.stubEnv("PI_PACKAGE_DIR", packageDir);
		setExecPath(join(globalDir, ".yarn", "@mariozechner", "pi-coding-agent", "dist", "cli.js"));
		return { packageDir };
	}
	const prefix = join(temp, ".bun");
	const bunBin = join(prefix, "bin");
	const packageDir = join(prefix, "install", "global", "node_modules", "@earendil-works", "pi-coding-agent");
	mkdirSync(packageDir, { recursive: true });
	mkdirSync(bunBin, { recursive: true });
	writeFakeCli(bunBin, "bun", ["pm", "bin", "-g"], bunBin);
	vi.stubEnv("PATH", `${bunBin}${delimiter}${originalPath}`);
	vi.stubEnv("PI_PACKAGE_DIR", packageDir);
	setExecPath(join(packageDir, "dist", "cli.js"));
	return { packageDir };
}

describe("findNodePackageDir", () => {
	test("skips binary metadata copied into dist", () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-package-dir-"));
		const distDir = join(tempDir, "dist");
		const bundleDir = join(distDir, "bundle");
		mkdirSync(bundleDir, { recursive: true });
		writeFileSync(join(tempDir, "package.json"), "{}");
		writeFileSync(join(distDir, "package.json"), "{}");

		expect(findNodePackageDir(bundleDir)).toBe(tempDir);
	});
});

describe("detectInstallMethod", () => {
	test("detects pnpm from Windows .pnpm install paths", () => {
		setExecPath(
			"C:\\Users\\Admin\\Documents\\pnpm-repository\\global\\5\\.pnpm\\@earendil-works+pi-coding-agent@0.67.68\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js",
		);

		expect(detectInstallMethod()).toBe("pnpm");
		expect(getUpdateInstruction("@earendil-works/pi-coding-agent")).toBe(
			"Run: pnpm install -g --ignore-scripts --config.minimumReleaseAge=0 @earendil-works/pi-coding-agent",
		);
	});

	test("does not self-update unknown wrapper installs", () => {
		setExecPath("/usr/local/bin/node");

		expect(detectInstallMethod()).toBe("unknown");
		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")).toBeUndefined();
		expect(getUpdateInstruction("@earendil-works/pi-coding-agent")).toBe(
			"Update @earendil-works/pi-coding-agent using the package manager, wrapper, or source checkout that provides this installation.",
		);
	});

	// Issue #7756
	test("does not name pnpm for unmanaged installs under PNPM_HOME", () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-pnpm-home-"));
		const packageDir = join(
			tempDir,
			".local",
			"share",
			"pnpm",
			"global-nub",
			"5",
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
		);
		mkdirSync(packageDir, { recursive: true });
		vi.stubEnv("PI_PACKAGE_DIR", packageDir);
		vi.stubEnv("PATH", "");
		process.argv[1] = join(packageDir, "dist", "cli.js");
		setExecPath(join(packageDir, "dist", "cli.js"));

		expect(detectInstallMethod()).toBe("pnpm");
		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")).toBeUndefined();
		expect(getSelfUpdateUnavailableInstruction("@earendil-works/pi-coding-agent")).toBe(
			"Update @earendil-works/pi-coding-agent using the package manager, wrapper, or source checkout that provides this installation.",
		);
	});

	test("self-updates npm installs from custom prefixes, exact specs, configured npmCommand, and empty npmCommand", () => {
		const { prefix } = createNpmPrefixInstall();
		const baseArgs = ["--prefix", prefix, "install", "-g", "--ignore-scripts", "--min-release-age=0"];

		expect(detectInstallMethod()).toBe("npm");
		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")).toEqual({
			command: "npm",
			args: [...baseArgs, "@earendil-works/pi-coding-agent"],
			display: `npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @earendil-works/pi-coding-agent`,
		});
		expect(
			getSelfUpdateCommand("@earendil-works/pi-coding-agent", undefined, {
				packageName: "@earendil-works/pi-coding-agent",
				installSpec: "@earendil-works/pi-coding-agent@1.2.3",
			}),
		).toEqual({
			command: "npm",
			args: [...baseArgs, "@earendil-works/pi-coding-agent@1.2.3"],
			display: `npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @earendil-works/pi-coding-agent@1.2.3`,
		});
		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent", ["npm", "--prefix", prefix])?.args).toEqual([
			...baseArgs,
			"@earendil-works/pi-coding-agent",
		]);
		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent", [])?.args).toEqual([
			...baseArgs,
			"@earendil-works/pi-coding-agent",
		]);
	});

	test("self-updates renamed npm packages from the current install prefix", () => {
		const { prefix } = createNpmPrefixInstall();

		expect(getSelfUpdateCommand("@mariozechner/pi-coding-agent", undefined, "@new-scope/pi")).toEqual({
			command: "npm",
			args: ["--prefix", prefix, "install", "-g", "--ignore-scripts", "--min-release-age=0", "@new-scope/pi"],
			display: `npm --prefix ${prefix} uninstall -g @mariozechner/pi-coding-agent && npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @new-scope/pi`,
			steps: [
				{
					command: "npm",
					args: ["--prefix", prefix, "uninstall", "-g", "@mariozechner/pi-coding-agent"],
					display: `npm --prefix ${prefix} uninstall -g @mariozechner/pi-coding-agent`,
				},
				{
					command: "npm",
					args: ["--prefix", prefix, "install", "-g", "--ignore-scripts", "--min-release-age=0", "@new-scope/pi"],
					display: `npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @new-scope/pi`,
				},
			],
		});
	});

	test("quotes npm self-update display paths", () => {
		const { prefix } = createNpmPrefixInstall("pi prefix ");

		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")?.display).toBe(
			`npm --prefix "${prefix}" install -g --ignore-scripts --min-release-age=0 @earendil-works/pi-coding-agent`,
		);
	});

	test("does not infer Windows npm custom prefixes from package paths", () => {
		const packageDir = "C:\\Users\\Admin\\npm prefix\\node_modules\\@earendil-works\\pi-coding-agent";
		vi.stubEnv("PI_PACKAGE_DIR", packageDir);
		setExecPath(`${packageDir}\\dist\\cli.js`);

		expect(detectInstallMethod()).toBe("npm");
		expect(getUpdateInstruction("@earendil-works/pi-coding-agent")).toBe(
			"Run: npm install -g --ignore-scripts --min-release-age=0 @earendil-works/pi-coding-agent",
		);
	});

	test("self-updates bun global installs from bun pm bin", () => {
		createGlobalInstall("bun");

		expect(detectInstallMethod()).toBe("bun");
		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")).toEqual({
			command: "bun",
			args: ["install", "-g", "--ignore-scripts", "--minimum-release-age=0", "@earendil-works/pi-coding-agent"],
			display: "bun install -g --ignore-scripts --minimum-release-age=0 @earendil-works/pi-coding-agent",
		});
	});

	test.each([
		{
			manager: "pnpm" as const,
			removeArgs: ["remove", "-g", "@mariozechner/pi-coding-agent"],
			installArgs: ["install", "-g", "--ignore-scripts", "--config.minimumReleaseAge=0", "@new-scope/pi"],
		},
		{
			manager: "yarn" as const,
			removeArgs: ["global", "remove", "@mariozechner/pi-coding-agent"],
			installArgs: ["global", "add", "--ignore-scripts", "@new-scope/pi"],
		},
		{
			manager: "bun" as const,
			removeArgs: ["uninstall", "-g", "@mariozechner/pi-coding-agent"],
			installArgs: ["install", "-g", "--ignore-scripts", "--minimum-release-age=0", "@new-scope/pi"],
		},
	])(
		"self-updates renamed $manager global installs by removing the old package first",
		({ manager, removeArgs, installArgs }) => {
			createGlobalInstall(manager);
			const removeDisplay = `${manager} ${removeArgs.join(" ")}`;
			const installDisplay = `${manager} ${installArgs.join(" ")}`;

			expect(detectInstallMethod()).toBe(manager);
			expect(getSelfUpdateCommand("@mariozechner/pi-coding-agent", undefined, "@new-scope/pi")).toEqual({
				command: manager,
				args: installArgs,
				display: `${removeDisplay} && ${installDisplay}`,
				steps: [
					{ command: manager, args: removeArgs, display: removeDisplay },
					{ command: manager, args: installArgs, display: installDisplay },
				],
			});
		},
	);

	test("self-updates pnpm v11 global installs resolved through the store", () => {
		const temp = mkdtempSync(join(tmpdir(), "pi-pnpm11-"));
		const binDir = join(temp, "bin");
		const root = join(temp, "Library", "pnpm", "global", "v11");
		const packageName = "@earendil-works/pi-coding-agent";
		const globalPackageDir = join(root, "11e9a", "node_modules", "@earendil-works", "pi-coding-agent");
		const storePackageDir = join(
			temp,
			"Library",
			"pnpm",
			"store",
			"v11",
			"links",
			"@earendil-works",
			"pi-coding-agent",
			"0.75.0",
			"hash",
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
		);
		mkdirSync(globalPackageDir, { recursive: true });
		mkdirSync(storePackageDir, { recursive: true });
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(globalPackageDir, "package.json"), "{}");
		writeFakeCli(binDir, "pnpm", ["root", "-g"], root);
		tempDir = temp;
		vi.stubEnv("PATH", `${binDir}${delimiter}${originalPath}`);
		vi.stubEnv("PI_PACKAGE_DIR", storePackageDir);
		process.argv[1] = join(globalPackageDir, "dist", "cli.js");
		setExecPath(join(storePackageDir, "dist", "cli.js"));

		expect(detectInstallMethod()).toBe("pnpm");
		expect(getSelfUpdateCommand(packageName)).toEqual({
			command: "pnpm",
			args: ["install", "-g", "--ignore-scripts", "--config.minimumReleaseAge=0", packageName],
			display: `pnpm install -g --ignore-scripts --config.minimumReleaseAge=0 ${packageName}`,
		});
	});

	test("does not self-update when npm install path is not writable", () => {
		const { packageDir } = createNpmPrefixInstall();
		chmodSync(packageDir, 0o500);

		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")).toBeUndefined();
		expect(getSelfUpdateUnavailableInstruction("@earendil-works/pi-coding-agent")).toContain(
			"the install path is not writable",
		);
	});
});

describe("detectInstallChange", () => {
	// Regression test for #10439: a deleted pnpm install must not fall back to a package.json further up.
	test("reports a removed install instead of reading a package.json further up", () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-install-change-"));
		const installDir = join(tempDir, "global", "hash");
		mkdirSync(installDir, { recursive: true });
		writeFileSync(join(tempDir, "package.json"), JSON.stringify({ version: "0.0.1" }));
		rmSync(installDir, { recursive: true, force: true });
		expect(detectInstallChange(join(installDir, "package.json"))).toEqual({ kind: "removed" });
	});

	test("reports a changed fork-release.json commit and skips re-reads when stat is unchanged", () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-install-change-fork-"));
		const packageJsonPath = join(tempDir, "package.json");
		const forkReleasePath = join(tempDir, "fork-release.json");
		writeFileSync(packageJsonPath, JSON.stringify({ version: VERSION }));
		const writeReceipt = (commit: string) =>
			writeFileSync(
				forkReleasePath,
				JSON.stringify({
					commit,
					catalogSha256: "cat",
					archiveSha256: "arc",
					node: "22.23.5",
					npm: "10.0.0",
					platform: "darwin",
					arch: "arm64",
					validated: true,
				}),
			);
		writeReceipt("commit-a");
		const oldTime = new Date(Date.now() - 5_000);
		utimesSync(packageJsonPath, oldTime, oldTime);
		utimesSync(forkReleasePath, oldTime, oldTime);

		const readSpy = vi.spyOn(fs, "readFileSync");
		syncBuiltinESMExports();
		try {
			expect(detectInstallChange(packageJsonPath, { forkReleasePath, startupCommit: "commit-a" })).toBeUndefined();
			const readsAfterFirst = readSpy.mock.calls.filter(
				([p]) => p === packageJsonPath || p === forkReleasePath,
			).length;
			expect(readsAfterFirst).toBe(2);

			expect(detectInstallChange(packageJsonPath, { forkReleasePath, startupCommit: "commit-a" })).toBeUndefined();
			expect(readSpy.mock.calls.filter(([p]) => p === packageJsonPath || p === forkReleasePath).length).toBe(
				readsAfterFirst,
			);
		} finally {
			readSpy.mockRestore();
			syncBuiltinESMExports();
		}

		writeReceipt("commit-b");
		expect(detectInstallChange(packageJsonPath, { forkReleasePath, startupCommit: "commit-a" })).toEqual({
			kind: "updated",
			version: VERSION,
			commit: "commit-b",
		});
	});
});

describe("configured self-update command", () => {
	test("prefers PI_SELF_UPDATE_COMMAND over the setting and falls back when unset or blank", () => {
		vi.stubEnv("PI_SELF_UPDATE_COMMAND", "  nub   upgrade {installSpec} ");
		expect(getConfiguredSelfUpdateArgv(["mise", "upgrade"])).toEqual(["nub", "upgrade", "{installSpec}"]);

		vi.stubEnv("PI_SELF_UPDATE_COMMAND", " ");
		expect(getConfiguredSelfUpdateArgv(["mise", "upgrade", "npm:{packageName}"])).toEqual([
			"mise",
			"upgrade",
			"npm:{packageName}",
		]);
		expect(getConfiguredSelfUpdateArgv([])).toBeUndefined();
		expect(getConfiguredSelfUpdateArgv(undefined)).toBeUndefined();
	});

	test("fills placeholders in every argument", () => {
		expect(
			makeConfiguredSelfUpdateCommand(
				["wrapper", "install", "{installSpec}", "--name={packageName}", "--version", "{version}", "{unknown}"],
				{ packageName: "@earendil-works/pi-coding-agent", version: "1.2.3" },
			),
		).toEqual({
			command: "wrapper",
			args: [
				"install",
				"@earendil-works/pi-coding-agent@1.2.3",
				"--name=@earendil-works/pi-coding-agent",
				"--version",
				"1.2.3",
				"{unknown}",
			],
			display:
				"wrapper install @earendil-works/pi-coding-agent@1.2.3 --name=@earendil-works/pi-coding-agent --version 1.2.3 {unknown}",
		});
	});
});

describe("getForkRelease", () => {
	let releaseTempDir: string;
	let receiptPath: string;
	let bundledConfigUrl: string;

	beforeAll(() => {
		releaseTempDir = mkdtempSync(join(tmpdir(), "pi-fork-release-"));
		const releaseDir = join(releaseTempDir, "releases", "r1");
		const pkgDir = join(releaseDir, "node_modules", "@earendil-works", "pi-coding-agent");
		mkdirSync(join(pkgDir, "dist"), { recursive: true });
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
		);
		const bundledConfigPath = join(pkgDir, "dist", "config.js");
		buildSync({
			entryPoints: [fileURLToPath(new URL("../src/config.ts", import.meta.url))],
			outfile: bundledConfigPath,
			bundle: true,
			platform: "node",
			format: "esm",
			banner: {
				js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);',
			},
		});
		receiptPath = join(realpathSync(releaseDir), "fork-release.json");
		bundledConfigUrl = pathToFileURL(bundledConfigPath).href;
	});

	afterEach(() => {
		rmSync(receiptPath, { recursive: true, force: true });
	});

	afterAll(() => {
		rmSync(releaseTempDir, { recursive: true, force: true });
	});

	function runGetForkRelease() {
		return spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`import { getForkRelease } from ${JSON.stringify(bundledConfigUrl)}; const value = getForkRelease(); console.log(value === undefined ? "undefined" : JSON.stringify(value));`,
			],
			{ encoding: "utf8" },
		);
	}

	test("returns undefined when fork-release.json is absent", () => {
		const result = runGetForkRelease();
		expect(result.status).toBe(0);
		expect(result.stdout.trim()).toBe("undefined");
	});

	test.each([
		{
			label: "truncated JSON",
			setup: () => writeFileSync(receiptPath, "{"),
			expected: (p: string) => `Invalid fork release receipt: ${p}. Repair or delete it, then run pi update --fork.`,
		},
		{
			label: "schema-invalid JSON",
			setup: () => writeFileSync(receiptPath, JSON.stringify({ validated: false })),
			expected: (p: string) => `Invalid fork release receipt: ${p}. Repair or delete it, then run pi update --fork.`,
		},
		{
			label: "unreadable receipt directory",
			setup: () => mkdirSync(receiptPath),
			expected: (p: string) => `Invalid fork release receipt: ${p} (`,
		},
	])("throws actionable recovery guidance for $label", ({ setup, expected }) => {
		setup();
		const result = runGetForkRelease();
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(expected(receiptPath));
		expect(result.stderr).toContain("Repair or delete it, then run pi update --fork.");
	});

	test("returns the parsed receipt when fork-release.json is valid", () => {
		const validReceipt = {
			commit: "a".repeat(40),
			catalogSha256: "b".repeat(64),
			archiveSha256: "c".repeat(64),
			node: process.versions.node,
			npm: "11.19.1",
			platform: process.platform,
			arch: process.arch,
			validated: true,
			ownerSelector: "/tmp/selector",
		};
		writeFileSync(receiptPath, JSON.stringify(validReceipt));
		const result = runGetForkRelease();
		expect(result.status).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual(validReceipt);
	});
});
