import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const termuxCompilerModule = "github.com/microsoft/TypeScript/tsc";
const termuxCompilerBuildArgs = ["build", "-mod=readonly", "-buildvcs=false", "-trimpath", "-tags=noembed"];
const termuxCompilerTarget = "./cmd/tsc";

/**
 * @typedef {ReturnType<typeof resolveBuildTools>} BuildTools
 * @typedef {{version: string, gitHead: string, goEnv: NodeJS.ProcessEnv}} CompilerSpec
 * @typedef {{compilerCacheRoot: string, cacheKey: string}} CacheTarget
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} path
 * @returns {unknown}
 */
export function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

/** @param {unknown} error */
export function errorCode(error) {
	return error instanceof Error && "code" in error ? error.code : undefined;
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{env?: NodeJS.ProcessEnv, cwd?: string, stdio?: "inherit" | "pipe", maxBuffer?: number}} [options]
 */
export function run(command, args, options = {}) {
	console.log(`$ ${[command, ...args].join(" ")}`);
	// Node returns null for inherited streams, including spawn failures.
	/** @type {{status: number | null, stdout: string | null, stderr: string | null, error?: Error}} */
	const result = spawnSync(command, args, { encoding: "utf8", stdio: "inherit", ...options });
	if (result.status !== 0) {
		throw new Error(
			`Command failed: ${command} ${args.join(" ")}\n${result.stderr ?? ""}${result.error?.message ?? ""}`,
		);
	}
	return result.stdout?.trim() ?? "";
}

export function resolveBuildTools() {
	// Resolve before HOME isolation. In particular, never invoke a mise/asdf shim there.
	const node = realpathSync(process.execPath);
	// Some managers replace even bin/npm with a shell wrapper. Use npm's JS entry.
	const npm = realpathSync(join(dirname(node), "../lib/node_modules/npm/bin/npm-cli.js"));
	const path = `${dirname(node)}:${process.env["PATH"] ?? "/usr/bin:/bin"}`;
	const npmVersion = run(node, [npm, "--version"], { stdio: "pipe" });
	return { node, npm, path, npmVersion };
}

/**
 * @param {string} target
 * @param {string} selector
 */
export function replaceSymlink(target, selector) {
	const temporary = `${selector}.${randomUUID()}.tmp`;
	try {
		symlinkSync(target, temporary);
		renameSync(temporary, selector);
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** @param {string} path */
function ensurePrivateDirectory(path) {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const stats = lstatSync(path);
	if (!stats.isDirectory() || (stats.mode & 0o077) !== 0) {
		throw new Error(`Expected private directory ${path}; set its permissions to 700 or choose another --cache-dir.`);
	}
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd
 */
function readGoVersion(env, cwd) {
	const result = spawnSync("go", ["env", "GOVERSION"], { cwd, env, encoding: "utf8" });
	if (result.error || result.status !== 0) {
		return;
	}
	const version = result.stdout.trim();
	return version === "" ? undefined : version;
}

/** @param {CompilerSpec} spec */
function termuxCompilerCacheSpec({ version, gitHead, goEnv }) {
	const specHash = createHash("sha256")
		.update(
			JSON.stringify({
				version,
				gitHead,
				module: termuxCompilerModule,
				goos: goEnv["GOOS"],
				goarch: goEnv["GOARCH"],
				cgoEnabled: goEnv["CGO_ENABLED"],
				buildArgs: termuxCompilerBuildArgs,
				target: termuxCompilerTarget,
			}),
		)
		.digest("hex")
		.slice(0, 16);
	return `${gitHead.slice(0, 12)}-${specHash}-`;
}

/**
 * @param {string} specPrefix
 * @param {string | undefined} goVersion
 */
function termuxCompilerCacheKey(specPrefix, goVersion) {
	if (goVersion === undefined) {
		return;
	}
	const goHash = createHash("sha256").update(goVersion).digest("hex").slice(0, 12);
	return `${specPrefix}${goHash}`;
}

/**
 * @param {string} compilerCacheRoot
 * @param {string} entry
 */
function cachedCompilerBinary(compilerCacheRoot, entry) {
	const entryDir = join(compilerCacheRoot, entry);
	try {
		if (!lstatSync(entryDir).isDirectory()) {
			return;
		}
		const candidate = join(entryDir, "tsc");
		return lstatSync(candidate).isFile() ? candidate : undefined;
	} catch (error) {
		if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
			return;
		}
		throw error;
	}
}

/**
 * @param {string} compilerCacheRoot
 * @param {string} specPrefix
 * @param {string | undefined} cacheKey
 */
function findCachedTermuxCompiler(compilerCacheRoot, specPrefix, cacheKey) {
	if (cacheKey !== undefined) {
		return cachedCompilerBinary(compilerCacheRoot, cacheKey);
	}
	// When Go is unavailable, reuse a cached compiler built for the same pinned source, target, and recipe.
	const pattern = new RegExp(`^${specPrefix}[a-f0-9]{12}$`);
	for (const entry of readdirSync(compilerCacheRoot).sort()) {
		if (!pattern.test(entry)) {
			continue;
		}
		const candidate = cachedCompilerBinary(compilerCacheRoot, entry);
		if (candidate !== undefined) {
			return candidate;
		}
	}
	return;
}

/**
 * @param {string} sourcePath
 * @param {string} destinationPath
 * @param {number} mode
 */
function replaceFileAtomically(sourcePath, destinationPath, mode) {
	const temporary = join(dirname(destinationPath), `.${basename(destinationPath)}.${randomUUID()}.tmp`);
	try {
		copyFileSync(sourcePath, temporary);
		chmodSync(temporary, mode);
		renameSync(temporary, destinationPath);
	} finally {
		rmSync(temporary, { force: true });
	}
}

/**
 * @param {string} compilerCacheRoot
 * @param {string} cacheKey
 * @param {string} binary
 */
function saveCachedTermuxCompiler(compilerCacheRoot, cacheKey, binary) {
	const entryDir = join(compilerCacheRoot, cacheKey);
	try {
		ensurePrivateDirectory(entryDir);
		replaceFileAtomically(binary, join(entryDir, "tsc"), 0o755);
	} catch (error) {
		console.warn(
			`Could not save cached Termux compiler at ${entryDir}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}
	let entries;
	try {
		entries = readdirSync(compilerCacheRoot);
	} catch (error) {
		console.warn(
			`Could not list Termux compiler cache at ${compilerCacheRoot}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}
	for (const entry of entries) {
		if (entry === cacheKey) {
			continue;
		}
		const oldEntry = join(compilerCacheRoot, entry);
		try {
			rmSync(oldEntry, { recursive: true, force: true });
		} catch (error) {
			console.warn(
				`Could not remove old Termux compiler cache entry ${oldEntry}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

/**
 * @param {string} source
 * @param {BuildTools} tools
 * @param {NodeJS.ProcessEnv} env
 * @param {string} [cacheDir]
 */
export function installBuildDependencies(source, tools, env, cacheDir) {
	run(tools.node, [tools.npm, "ci", "--ignore-scripts", "--include=optional", "--no-audit", "--no-fund"], {
		cwd: source,
		env,
	});
	// TypeScript ships an Android arm64 compiler, but no Android x64 package.
	if (process.platform === "android" && process.arch === "x64") {
		prepareTermuxCompiler(source, tools, env, cacheDir);
	}
}

/**
 * @param {string} source
 * @param {BuildTools} tools
 * @param {NodeJS.ProcessEnv} env
 * @param {string} [cacheDir]
 */
export function prepareTermuxCompiler(source, tools, env, cacheDir) {
	const name = `@typescript/typescript-linux-${process.arch}`;
	const key = `node_modules/${name}`;
	const lock = readJson(join(source, "package-lock.json"));
	const locked = isRecord(lock) && isRecord(lock["packages"]) ? lock["packages"][key] : undefined;
	if (!isLockedCompiler(locked)) {
		throw new Error(`Missing locked compiler: ${name}`);
	}
	const directory = join(source, "node_modules/.termux-compiler");
	mkdirSync(directory, { recursive: true });
	const optionalDependencies = { [name]: locked.version };
	writeFileSync(join(directory, "package.json"), JSON.stringify({ private: true, optionalDependencies }));
	writeFileSync(
		join(directory, "package-lock.json"),
		JSON.stringify({
			lockfileVersion: 3,
			requires: true,
			packages: { "": { optionalDependencies }, [key]: locked },
		}),
	);
	run(
		tools.node,
		[tools.npm, "ci", "--ignore-scripts", "--os=linux", "--include=optional", "--no-audit", "--no-fund"],
		{
			cwd: directory,
			env,
		},
	);
	const binary = join(directory, key, "lib/tsc");
	const probe = spawnSync(binary, ["--version"], { env, encoding: "utf8" });
	const cacheTarget =
		!probe.error && probe.stderr.startsWith("SIGSYS:") && probe.stderr.includes("fanotifyAvailable")
			? rebuildTermuxCompiler({ directory, key, binary, version: locked.version }, env, cacheDir)
			: undefined;
	const version = run(binary, ["--version"], { env, stdio: "pipe" });
	if (version !== `Version ${locked.version}`) {
		throw new Error(`Unexpected compiler version: ${version}`);
	}
	if (cacheTarget) {
		saveCachedTermuxCompiler(cacheTarget.compilerCacheRoot, cacheTarget.cacheKey, binary);
	}
	replaceSymlink(binary, join(source, "node_modules/.bin/tsc"));
}

/**
 * @param {unknown} locked
 * @returns {locked is {version: string, integrity: string}}
 */
function isLockedCompiler(locked) {
	return (
		isRecord(locked) &&
		typeof locked["version"] === "string" &&
		locked["version"] !== "" &&
		typeof locked["integrity"] === "string" &&
		locked["integrity"] !== ""
	);
}

/**
 * @param {{directory: string, key: string, binary: string, version: string}} compiler
 * @param {NodeJS.ProcessEnv} env
 * @param {string | undefined} cacheDir
 */
function rebuildTermuxCompiler({ directory, key, binary, version }, env, cacheDir) {
	const manifest = readJson(join(directory, key, "package.json"));
	const gitHead = isRecord(manifest) ? manifest["gitHead"] : undefined;
	if (typeof gitHead !== "string" || !/^[a-f0-9]{40}$/.test(gitHead)) {
		throw new Error("Missing pinned TypeScript source commit");
	}
	const goEnv = {
		...env,
		GOOS: process.platform,
		GOARCH: process.arch === "x64" ? "amd64" : process.arch,
		CGO_ENABLED: process.platform === "android" && process.arch === "x64" ? "1" : "0",
		GOTOOLCHAIN: "local",
		GOWORK: "off",
		GOFLAGS: "-modcacherw",
		GOPATH: join(directory, "go"),
		GOCACHE: join(directory, "go-cache"),
	};
	const cache = compilerCache(directory, { version, gitHead, goEnv }, env, cacheDir);
	if (cache.kind === "hit") {
		console.log("Android blocked the compiler's fanotify probe; reusing cached Termux compiler.");
		replaceFileAtomically(cache.path, binary, 0o755);
		return;
	}
	console.log("Android blocked the compiler's fanotify probe; rebuilding the pinned source (requires Go >=1.27).");
	const cwd = downloadCompiler(directory, goEnv, gitHead);
	// The Android build skips fanotify in the compiler itself.
	const compiled = join(directory, "tsc");
	run("go", [...termuxCompilerBuildArgs, "-o", compiled, termuxCompilerTarget], { cwd, env: goEnv });
	renameSync(compiled, binary);
	return cache.target;
}

/**
 * @param {string} directory
 * @param {CompilerSpec} spec
 * @param {NodeJS.ProcessEnv} env
 * @param {string | undefined} cacheDir
 * @returns {{kind: "hit", path: string} | {kind: "miss", target?: CacheTarget}}
 */
function compilerCache(directory, spec, env, cacheDir) {
	if (cacheDir === undefined || cacheDir === "") {
		return { kind: "miss" };
	}
	const compilerCacheRoot = join(resolve(cacheDir), "termux-compiler");
	ensurePrivateDirectory(compilerCacheRoot);
	const specPrefix = termuxCompilerCacheSpec(spec);
	const cacheKey = termuxCompilerCacheKey(specPrefix, readGoVersion(spec.goEnv, directory));
	const cachedBinary = findCachedTermuxCompiler(compilerCacheRoot, specPrefix, cacheKey);
	if (cachedBinary !== undefined) {
		const check = spawnSync(cachedBinary, ["--version"], { env, encoding: "utf8" });
		if (check.status === 0 && check.stdout.trim() === `Version ${spec.version}`) {
			return { kind: "hit", path: cachedBinary };
		}
		console.warn(`Discarding invalid cached Termux compiler: ${cachedBinary}`);
		rmSync(cachedBinary, { force: true });
	}
	return cacheKey === undefined ? { kind: "miss" } : { kind: "miss", target: { compilerCacheRoot, cacheKey } };
}

/**
 * @param {string} directory
 * @param {NodeJS.ProcessEnv} goEnv
 * @param {string} gitHead
 */
function downloadCompiler(directory, goEnv, gitHead) {
	/** @type {unknown} */
	const downloaded = JSON.parse(
		run("go", ["mod", "download", "-json", `${termuxCompilerModule}@${gitHead}`], {
			cwd: directory,
			env: goEnv,
			stdio: "pipe",
		}),
	);
	if (
		!isRecord(downloaded) ||
		!isRecord(downloaded["Origin"]) ||
		downloaded["Origin"]["Hash"] !== gitHead ||
		typeof downloaded["Sum"] !== "string" ||
		downloaded["Sum"] === "" ||
		typeof downloaded["Dir"] !== "string" ||
		downloaded["Dir"] === ""
	) {
		throw new Error("Downloaded TypeScript source does not match the pinned commit");
	}
	return downloaded["Dir"];
}
