import { execFileSync, spawnSync } from "node:child_process";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearExtensionCache } from "../src/core/extensions/loader.ts";
import type { Extension } from "../src/core/extensions/types.ts";
import {
	findStaleSources,
	getLoadedCodeSources,
	LoadedSources,
	rememberExtensionSource,
} from "../src/core/loaded-sources.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { describeRuntime } from "../src/core/runtime-record.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { watchStaleSources } from "../src/extensions/restart/watch.ts";
import * as fsWatch from "../src/utils/fs-watch.ts";

let root: string;
let repo: string;
let trace: string;
let sources: LoadedSources;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-loaded-sources-"));
	repo = join(root, "repo");
	trace = join(root, "git.trace");
	sources = new LoadedSources();
	vi.stubEnv("GIT_TRACE2_EVENT", trace);
});

afterEach(() => {
	vi.unstubAllEnvs();
	clearExtensionCache();
	rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi@example.test", ...args], {
		cwd,
		env: { ...process.env, GIT_TRACE2_EVENT: "0" },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function init(...args: string[]): void {
	git(root, "init", "-b", "main", ...args, repo);
	git(repo, "commit", "--allow-empty", "-m", "first");
}

function expectGitCalls(count: number): void {
	const lines = existsSync(trace) ? readFileSync(trace, "utf8").match(/"event":"start"/g) : [];
	expect(lines ?? []).toHaveLength(count);
}

function describePackage(path: string) {
	return sources.files({ kind: "package", path }).readPackageProvenance();
}

async function expectCurrentHead(path: string): Promise<void> {
	expect(await describePackage(path)).toEqual({ commit: git(path, "rev-parse", "HEAD") });
}

/** Check twice: count subprocesses independently of the Git oracle. */
async function expectCachedHead(path: string, calls: number): Promise<void> {
	await expectCurrentHead(path);
	await expectCurrentHead(path);
	expectGitCalls(calls);
}

it("refreshes Git's answer when a loose ref changes or only packed-refs changes", async () => {
	init();
	await expectCachedHead(repo, 0);
	git(repo, "commit", "--allow-empty", "-m", "second");
	await expectCachedHead(repo, 0);
	git(repo, "pack-refs", "--all");
	await expectCachedHead(repo, 0);
	git(repo, "update-ref", "refs/heads/main", "HEAD^");
	git(repo, "pack-refs", "--all");
	await expectCachedHead(repo, 0);
	const nested = join(repo, "nested");
	mkdirSync(nested);
	expect(await describePackage(nested)).toEqual({});
	expectGitCalls(0);
});

it.each(["sha1", "sha256"])("refreshes a detached %s HEAD", async (format) => {
	init(`--object-format=${format}`);
	git(repo, "commit", "--allow-empty", "-m", "second");
	git(repo, "switch", "--detach");
	await expectCachedHead(repo, 0);
	git(repo, "switch", "--detach", "HEAD^");
	await expectCachedHead(repo, 0);
	expect(await describePackage(repo)).toEqual({
		commit: git(repo, "rev-parse", "HEAD"),
	});
});

it("reads linked worktree branches and worktree-private refs from their respective directories", async () => {
	init();
	const linked = join(root, "linked");
	git(repo, "worktree", "add", "-b", "linked", linked);
	await expectCachedHead(linked, 0);
	git(linked, "commit", "--allow-empty", "-m", "second");
	await expectCachedHead(linked, 0);
	git(linked, "update-ref", "refs/worktree/current", "HEAD^");
	git(linked, "symbolic-ref", "HEAD", "refs/worktree/current");
	await expectCachedHead(linked, 0);
	git(linked, "update-ref", "refs/worktree/current", "refs/heads/linked");
	await expectCachedHead(linked, 0);
	expect(await describePackage(linked)).toEqual({
		commit: git(linked, "rev-parse", "HEAD"),
	});
});

it("resolves a submodule's relative gitfile", async () => {
	init();
	const parent = join(root, "parent");
	git(root, "init", parent);
	git(parent, "-c", "protocol.file.allow=always", "submodule", "add", repo, "module");
	expect(readFileSync(join(parent, "module", ".git"), "utf8")).toMatch(/^gitdir: \.\./);
	await expectCachedHead(join(parent, "module"), 0);
});

it("tracks both a symbolic ref's target and changes to the symbolic ref itself", async () => {
	init();
	git(repo, "branch", "original");
	git(repo, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
	git(repo, "symbolic-ref", "HEAD", "refs/heads/alias");
	await expectCachedHead(repo, 0);
	git(repo, "commit", "--allow-empty", "-m", "second");
	await expectCachedHead(repo, 0);
	git(repo, "symbolic-ref", "refs/heads/alias", "refs/heads/original");
	await expectCachedHead(repo, 0);
	expect(await describePackage(repo)).toEqual({
		commit: git(repo, "rev-parse", "HEAD"),
	});
});

it.each(["GIT_DIR", "GIT_COMMON_DIR"])("asks Git when %s overrides the checkout", async (name) => {
	init();
	const other = join(root, "other");
	git(root, "clone", repo, other);
	git(other, "commit", "--allow-empty", "-m", "override");
	vi.stubEnv(name, join(other, ".git"));
	await expectCurrentHead(repo);
	expectGitCalls(1);
	expect(await describePackage(repo)).toEqual({
		commit: git(repo, "rev-parse", "HEAD"),
	});
});

it("leaves symlinks and malformed loose refs to Git rather than reading a packed predecessor", async () => {
	init();
	git(repo, "pack-refs", "--all");
	git(repo, "switch", "-c", "newer");
	git(repo, "commit", "--allow-empty", "-m", "second");
	git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
	const main = join(repo, ".git", "refs", "heads", "main");
	symlinkSync("newer", main);
	await expectCurrentHead(repo);
	expectGitCalls(1);
	rmSync(main);
	writeFileSync(main, "z".repeat(40));
	expect(() => git(repo, "rev-parse", "HEAD")).toThrow(Error);
	expect(await describePackage(repo)).toEqual({});
	expectGitCalls(2);
});

it("caches an unborn branch until its first commit", async () => {
	init();
	git(repo, "symbolic-ref", "HEAD", "refs/heads/unborn");
	expect(await describePackage(repo)).toEqual({});
	expect(await describePackage(repo)).toEqual({});
	expectGitCalls(1);
	git(repo, "commit", "--allow-empty", "-m", "first on branch");
	await expectCachedHead(repo, 1);
});

it.each(["cycle", "traversal"])("does not cache a %s", async (layout) => {
	init();
	git(repo, "symbolic-ref", "HEAD", "refs/heads/alias");
	const alias = join(repo, ".git", "refs/heads/alias");
	const target = layout === "cycle" ? "alias" : "../heads/main";
	writeFileSync(alias, `ref: refs/heads/${target}\n`);
	const answer = spawnSync("git", ["rev-parse", "HEAD"], {
		cwd: repo,
		encoding: "utf8",
		env: { ...process.env, GIT_TRACE2_EVENT: "0" },
	});
	const expected = answer.status === 0 ? { commit: answer.stdout.trim() } : {};
	for (let i = 0; i < 2; i++) {
		expect(await describePackage(repo)).toEqual(expected);
	}
	expectGitCalls(2);
});

it("leaves an unsupported ref storage format to Git, even with a readable loose branch", async () => {
	init();
	await expectCachedHead(repo, 0);
	git(repo, "config", "core.repositoryFormatVersion", "1");
	git(repo, "config", "extensions.refStorage", "unknown");
	expect(() => git(repo, "rev-parse", "HEAD")).toThrow(Error);
	expect(await describePackage(repo)).toEqual({});
	expectGitCalls(1);
});

it("reuses Git's reftable HEAD until the common or worktree table list changes", async ({ skip }) => {
	const help = spawnSync("git", ["init", "-h"], { encoding: "utf8", env: { ...process.env, GIT_TRACE2_EVENT: "0" } });
	if (!`${help.stdout}${help.stderr}`.includes("--ref-format")) {
		skip("Git does not support reftable");
	}
	init("--ref-format=reftable");
	expect(readFileSync(join(repo, ".git", "HEAD"), "utf8").trim()).toBe("ref: refs/heads/.invalid");
	await expectCurrentHead(repo);
	await expectCurrentHead(repo);
	expectGitCalls(1);
	const linked = join(root, "linked");
	git(repo, "worktree", "add", "-b", "linked", linked);
	git(repo, "commit", "--allow-empty", "-m", "second");
	await expectCurrentHead(linked);
	await expectCurrentHead(linked);
	expectGitCalls(2);
	git(repo, "update-ref", "refs/heads/linked", "HEAD");
	await expectCurrentHead(linked);
	expectGitCalls(3);
	git(linked, "switch", "--detach", "HEAD^");
	await expectCurrentHead(linked);
	await expectCurrentHead(linked);
	expectGitCalls(4);
});

it("PIF-455: reads Git metadata once across priming duplicate entries and starting the import", async () => {
	init();
	const source = sources.files({ kind: "package", path: repo });
	const read = vi.spyOn(fs, "readFileSync");
	syncBuiltinESMExports();
	try {
		sources.prime([source, source]);
		await sources.import(source, async () => () => {});
		expect(read.mock.calls.filter(([path]) => path === join(repo, ".git", "HEAD"))).toHaveLength(1);
	} finally {
		read.mockRestore();
		syncBuiltinESMExports();
	}
});

it("PIF-455: one-shot CLI discovery still loads flags without hashing package code", async () => {
	init();
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [repo] }));
	writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "test", pi: { extensions: ["index.ts"] } }));
	writeFileSync(join(repo, "index.ts"), "export default pi => pi.registerFlag('example', {type: 'boolean'})");
	const unused = join(realpathSync(repo), "lazy.ts");
	writeFileSync(unused, "// registered but not imported");
	const read = vi.spyOn(fsp, "readFile");
	syncBuiltinESMExports();
	try {
		const loader = new DefaultResourceLoader({ cwd: root, agentDir, trackLoadedSources: false });
		await loader.reload();
		expect(loader.getExtensions().extensions[0].flags.has("example")).toBe(true);
		expect(read.mock.calls.map(([path]) => path)).not.toContain(unused);
	} finally {
		read.mockRestore();
		syncBuiltinESMExports();
	}
});

it("starts fallback Git queries during priming and reuses them in the import", async () => {
	init();
	git(repo, "symbolic-ref", "HEAD", "refs/heads/unborn");
	const source = sources.files({ kind: "package", path: repo });
	sources.prime([source, source]);
	await vi.waitFor(() => expectGitCalls(1));
	const factory = () => {};
	const loaded = await sources.import(source, async () => factory);
	expect(loaded?.factory).toBe(factory);
	expect(loaded?.source?.identity.sha256).toMatch(/^[0-9a-f]{64}$/);
	expectGitCalls(1);
});

it.each(["startup", "project switch"])("primes pre-trust packages and rechecks changed HEADs on %s", async (start) => {
	clearExtensionCache();
	init();
	const second = join(root, "second");
	git(root, "clone", repo, second);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	let projectSwitchExtensionCount: number | undefined;
	if (start === "project switch") {
		const previous = join(root, "previous");
		mkdirSync(join(previous, "extensions"), { recursive: true });
		writeFileSync(join(previous, "extensions", "index.ts"), "export default function () {}");
		const loaded = await new DefaultResourceLoader({ cwd: repo, agentDir: previous }).loadProjectTrustExtensions();
		projectSwitchExtensionCount = loaded.extensions.length;
	}
	expect(projectSwitchExtensionCount).toBe(start === "project switch" ? 1 : undefined);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [repo, second] }));
	for (const [i, dir] of [repo, second].entries()) {
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: `test-${i}`, pi: { extensions: ["index.ts"] } }));
	}
	writeFileSync(
		join(repo, "index.ts"),
		`
		import { execFileSync } from "node:child_process";
		export default function () {
			execFileSync("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi@example.test", "commit", "--allow-empty", "-m", "changed"], {
				cwd: ${JSON.stringify(second)}, env: { ...process.env, GIT_TRACE2_EVENT: "0" }
			});
		}`,
	);
	writeFileSync(join(second, "index.ts"), "export default function () {}");
	const loader = new DefaultResourceLoader({ cwd: root, agentDir });
	await loader.reload({ resolveProjectTrust: async () => true });
	const { extensions, errors } = loader.getExtensions();
	expect(errors).toEqual([]);
	expect(extensions.map((extension) => extension.path)).toEqual([join(repo, "index.ts"), join(second, "index.ts")]);
	expect(await findStaleSources(extensions)).toEqual([]);
	expectGitCalls(0);
});

it("keeps one package baseline through trust discovery when another cwd opens in between", async () => {
	init();
	const agentDir = join(root, "agent");
	const otherCwd = join(root, "other");
	mkdirSync(agentDir);
	mkdirSync(otherCwd);
	const manifest = join(repo, "package.json");
	const first = join(repo, "first.ts");
	const second = join(repo, "second.ts");
	const writeFirst = (version: string) => {
		writeFileSync(first, `export default pi => pi.registerFlag("first", { type: "string", default: "${version}" })`);
	};
	writeFirst("v1");
	writeFileSync(manifest, JSON.stringify({ name: "test", version: "1.0.0", pi: { extensions: ["first.ts"] } }));
	git(repo, "add", "first.ts", "package.json");
	git(repo, "commit", "-m", "v1");
	const original = git(repo, "rev-parse", "HEAD");
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [repo] }));

	const loader = new DefaultResourceLoader({ cwd: root, agentDir });
	await loader.reload({
		resolveProjectTrust: async () => {
			writeFirst("v2");
			writeFileSync(
				manifest,
				JSON.stringify({ name: "test", version: "2.0.0", pi: { extensions: ["first.ts", "second.ts"] } }),
			);
			writeFileSync(second, "export default function () {}");
			git(repo, "add", "first.ts", "second.ts", "package.json");
			git(repo, "commit", "-m", "v2");
			await new DefaultResourceLoader({ cwd: otherCwd, agentDir }).reload();
			return true;
		},
	});

	const { extensions, runtime, errors } = loader.getExtensions();
	expect(errors).toEqual([]);
	expect(extensions.map(({ path }) => path)).toEqual([first, second]);
	expect(runtime.flagValues.get("first")).toBe("v1");
	expect(getLoadedCodeSources(extensions)).toMatchObject([
		{ kind: "package", path: repo, loaded: { version: "1.0.0" } },
	]);
	expect(await findStaleSources(extensions)).toMatchObject([{ path: repo, loaded: { commit: original } }]);
	const record = await describeRuntime(
		{ process: { pid: process.pid, mode: "print" }, trigger: "startup" },
		loader,
		extensions,
	);
	expect(record.packages).toEqual([{ path: repo, scope: "user", source: repo, version: "1.0.0", commit: original }]);
});

it("records and watches both package generations when trust admits an entry previously imported as loose", async () => {
	init();
	const agentDir = join(root, "agent");
	const configDir = join(repo, ".pi");
	const first = join(repo, "test", "first.ts");
	const second = join(repo, "tests", "second.ts");
	for (const dir of [agentDir, configDir, join(repo, "test"), join(repo, "tests")]) {
		mkdirSync(dir);
	}
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ packages: [{ source: repo, extensions: ["test/first.ts"] }] }),
	);
	writeFileSync(join(configDir, "settings.json"), JSON.stringify({ packages: [repo] }));
	const writeVersion = (version: string) => {
		writeFileSync(
			join(repo, "package.json"),
			JSON.stringify({ name: "test", version, pi: { extensions: ["test/first.ts", "tests/second.ts"] } }),
		);
		for (const [name, entry] of [
			["first", first],
			["second", second],
		] as const) {
			writeFileSync(
				entry,
				`export default pi => pi.registerFlag("${name}", { type: "string", default: "${version}" })`,
			);
		}
	};
	const openLoader = (additionalExtensionPaths: string[]) =>
		new DefaultResourceLoader({
			cwd: repo,
			agentDir,
			settingsManager: SettingsManager.create(repo, agentDir, { projectTrusted: false }),
			additionalExtensionPaths,
		});
	writeVersion("1.0.0");
	await openLoader([second]).reload();
	const loader = openLoader([]);
	await loader.reload({
		resolveProjectTrust: async ({ extensionsResult }) => {
			expect(extensionsResult.extensions.map(({ path }) => path)).toEqual([first]);
			writeVersion("2.0.0");
			return true;
		},
	});

	const { extensions, runtime, errors } = loader.getExtensions();
	expect(errors).toEqual([]);
	expect([...runtime.flagValues]).toEqual([
		["first", "1.0.0"],
		["second", "2.0.0"],
	]);
	const record = await describeRuntime(
		{ process: { pid: process.pid, mode: "print" }, trigger: "startup" },
		loader,
		extensions,
	);
	expect(record.packages.map(({ version }) => version)).toEqual(["1.0.0", "2.0.0"]);
	expect(await findStaleSources(extensions)).toMatchObject([
		{ path: repo, loaded: { version: "1.0.0" }, current: { version: "2.0.0" } },
	]);

	const watch = vi.spyOn(fsWatch, "watchWithErrorHandler");
	const active = watchStaleSources(
		getLoadedCodeSources(extensions),
		[],
		async () => undefined,
		() => {},
	);
	try {
		const recursive = watch.mock.calls.filter(
			([path, , , options]) => path === realpathSync(repo) && options?.recursive === true,
		);
		expect(recursive).toHaveLength(1);
		const options: (fs.WatchOptions & { ignore?: (name: string) => boolean }) | undefined = recursive[0]?.[3];
		const ignore = options?.ignore;
		expect(ignore?.("test")).toBe(false);
		expect(ignore?.("tests")).toBe(false);
		expect(ignore?.("skills")).toBe(true);
	} finally {
		active.close();
		watch.mockRestore();
	}
});

it("hashes only the extension file listed in packages, not its siblings (PIF-450)", async () => {
	const agentDir = join(realpathSync(root), "agent");
	mkdirSync(agentDir);
	const entry = join(agentDir, "standalone.ts");
	const sibling = join(agentDir, "unrelated.ts");
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [entry] }));
	writeFileSync(entry, "export default function () {}");
	writeFileSync(sibling, "// unrelated");

	const read = vi.spyOn(fsp, "readFile");
	syncBuiltinESMExports();
	try {
		const loader = new DefaultResourceLoader({ cwd: root, agentDir });
		await loader.reload();
		const { extensions, errors } = loader.getExtensions();
		expect(errors).toEqual([]);
		expect(extensions).toHaveLength(1);
		expect(extensions[0].sourceInfo).toMatchObject({ origin: "package", baseDir: agentDir });
		writeFileSync(sibling, "// unrelated edit");
		expect.soft(await findStaleSources(extensions)).toEqual([]);
		expect.soft(read.mock.calls.map(([path]) => path)).not.toContain(sibling);

		writeFileSync(entry, "export default function () { return 1; }");
		expect(await findStaleSources(extensions)).toMatchObject([{ kind: "extension", path: entry }]);
	} finally {
		read.mockRestore();
		syncBuiltinESMExports();
	}
});

it("tracks local package code and dependency edits without a version or commit change (PIF-450)", async () => {
	init();
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [repo] }));
	mkdirSync(join(repo, "src"));
	mkdirSync(join(repo, "shared"));
	symlinkSync(join(repo, "shared"), join(repo, "lib"), "dir");
	symlinkSync(repo, join(repo, "shared", "parent"), "dir");
	const manifest = { name: "fixture", version: "1.0.0", pi: { extensions: ["first.ts", "second.ts"] } };
	writeFileSync(join(repo, "package.json"), JSON.stringify(manifest));
	writeFileSync(join(repo, "package-lock.json"), "{}");
	writeFileSync(join(repo, "first.ts"), 'import "./src/helper.ts"; export default function () {}');
	writeFileSync(join(repo, "second.ts"), 'import "./src/helper.js"; export default function () {}');
	writeFileSync(join(repo, "src/helper.ts"), 'import "./other.cjs";');
	writeFileSync(join(repo, "src/helper.js"), 'import "../lib/helper.mjs";');
	writeFileSync(join(repo, "lib/helper.mjs"), "// shared helper");
	writeFileSync(join(repo, "src/other.cjs"), "// other");
	writeFileSync(join(repo, "addon.node"), "native");
	writeFileSync(join(repo, "module.wasm"), "wasm");
	symlinkSync("missing.js", join(repo, "optional.js"));
	git(repo, "add", ".");
	git(repo, "commit", "-m", "Mixed package");
	const loader = new DefaultResourceLoader({ cwd: root, agentDir });
	await loader.reload();
	const { extensions, errors } = loader.getExtensions();
	expect(errors).toEqual([]);
	expect(extensions).toHaveLength(2);
	writeFileSync(join(repo, "README.md"), "New instructions");
	mkdirSync(join(repo, "skills"));
	writeFileSync(join(repo, "skills/eval.json"), "{}");
	mkdirSync(join(repo, "test"));
	writeFileSync(join(repo, "test/helper.ts"), "// test fixture");
	for (const file of [
		"src/helper.d.ts",
		"src/helper.d.mts",
		"src/helper.d.cts",
		"renovate.json",
		"tsconfig.build.json",
		".oxlintrc.json",
		".oxfmtrc.json",
		"biome.json",
	]) {
		writeFileSync(join(repo, file), "{}");
	}
	expect(await findStaleSources(extensions)).toEqual([]);
	renameSync(join(repo, "lib"), join(repo, "moved"));
	expect(await findStaleSources(extensions)).toHaveLength(1);
	renameSync(join(repo, "moved"), join(repo, "lib"));
	for (const file of [
		"second.ts",
		"src/helper.ts",
		"src/helper.js",
		"src/other.cjs",
		"lib/helper.mjs",
		"addon.node",
		"module.wasm",
		"package-lock.json",
		"package.json",
	]) {
		const path = join(repo, file);
		const original = readFileSync(path, "utf8");
		writeFileSync(
			path,
			file.endsWith(".json")
				? JSON.stringify({ ...JSON.parse(original), dependencies: { dep: "1" } })
				: `${original}\n// edited`,
		);
		const stale = await findStaleSources(extensions);
		expect(stale, file).toHaveLength(1);
		expect(stale[0].path).toBe(repo);
		expect(stale[0].current.sha256).not.toEqual(stale[0].loaded.sha256);
		writeFileSync(path, original);
		expect(await findStaleSources(extensions), file).toEqual([]);
	}
});

it("does not scan sibling projects through a workspace link in a local package (PIF-450)", async () => {
	const agentDir = join(root, "agent");
	const sibling = join(root, "sibling");
	mkdirSync(agentDir);
	mkdirSync(sibling);
	mkdirSync(repo);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [repo] }));
	writeFileSync(join(repo, "package.json"), JSON.stringify({ pi: { extensions: ["index.ts"] } }));
	writeFileSync(join(repo, "index.ts"), "export default function () {}");
	symlinkSync(root, join(repo, "workspace"), "dir");
	const read = vi.spyOn(fsp, "readdir");
	syncBuiltinESMExports();
	try {
		const loader = new DefaultResourceLoader({ cwd: root, agentDir });
		await loader.reload();
		const { extensions, errors } = loader.getExtensions();
		expect(errors).toEqual([]);
		expect(extensions).toHaveLength(1);
		writeFileSync(join(sibling, "unrelated.ts"), "// edit in another project");
		expect(await findStaleSources(extensions)).toEqual([]);
		const visited = read.mock.calls.map(([dir]) => dir);
		expect(visited).toContain(realpathSync(repo));
		expect(visited).not.toContain(realpathSync(sibling));
	} finally {
		read.mockRestore();
		syncBuiltinESMExports();
	}
});

it.each(["skills", "test"])("takes one selector snapshot and includes entries under %s (PIF-450)", async (folder) => {
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [repo] }));
	const first = join(root, "first");
	const second = join(root, "second");
	for (const dir of [first, second]) {
		mkdirSync(join(dir, folder), { recursive: true });
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ pi: { extensions: ["index.ts", `${folder}/main.ts`] } }),
		);
		writeFileSync(join(dir, "index.ts"), "export default function () {}");
		writeFileSync(join(dir, folder, "main.ts"), `export default function () {} // ${dir}`);
	}
	symlinkSync(first, repo);
	const loader = new DefaultResourceLoader({ cwd: root, agentDir });
	await loader.reload();
	const { extensions, errors } = loader.getExtensions();
	expect(errors).toEqual([]);
	expect(extensions).toHaveLength(2);
	const next = join(root, "next");
	symlinkSync(second, next);
	const beforeSwap = findStaleSources(extensions);
	renameSync(next, repo);
	expect(await beforeSwap).toEqual([]);
	expect(await findStaleSources(extensions)).toMatchObject([{ path: repo }]);
});

it.each(["package", "extension"] as const)("caches async %s reads and detects edits (PIF-450)", async (kind) => {
	const dir = realpathSync(root);
	const extPath = join(dir, "standalone.ts");
	writeFileSync(extPath, "export default function() {}\n");
	const oldTime = new Date(Date.now() - 5_000);
	utimesSync(extPath, oldTime, oldTime);

	const source = sources.files({ kind, path: kind === "package" ? dir : extPath });
	const readSpy = vi.spyOn(fsp, "readFile");
	syncBuiltinESMExports();
	try {
		const imported = await sources.import(source, async () => () => {});
		const readsAfterImport = readSpy.mock.calls.filter(([p]) => p === extPath).length;
		expect(readsAfterImport).toBe(1);

		const ext: Extension = {
			path: extPath,
			resolvedPath: extPath,
			sourceInfo: {
				origin: kind === "package" ? "package" : "top-level",
				source: extPath,
				scope: "user",
				path: extPath,
				baseDir: dir,
			},
			handlers: new Map(),
			tools: new Map(),
			messageRenderers: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
		};
		if (!imported?.source) {
			throw new Error("Expected a loaded source");
		}
		rememberExtensionSource(ext, imported.source);
		expect(await findStaleSources([ext])).toEqual([]);
		expect(readSpy.mock.calls.filter(([p]) => p === extPath).length).toBe(readsAfterImport);

		writeFileSync(extPath, "export default function() { return 1; }\n");
		const stale = await findStaleSources([ext]);
		expect(stale).toHaveLength(1);
		expect(stale[0]?.path).toBe(source.path);
		expect(readSpy.mock.calls.filter(([p]) => p === extPath).length).toBe(readsAfterImport + 1);
	} finally {
		readSpy.mockRestore();
		syncBuiltinESMExports();
	}
});
