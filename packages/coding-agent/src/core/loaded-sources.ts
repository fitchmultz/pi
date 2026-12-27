/**
 * What the extension code this process imported looked like on disk right before its import. A process
 * imports an extension once and keeps that code when its package or file changes afterwards, so this is
 * the baseline for the runtime record and for telling which loaded sources are stale.
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { limitFunction } from "p-limit";
import { isPathWithin, StatFileCache } from "../utils/paths.ts";
import type { Extension } from "./extensions/types.ts";
import { createGitHeadReader } from "./git-head.ts";
import { hasPackageRoot, isSyntheticPath, type SourceInfo, type SourceScope } from "./source-info.ts";

/** Where an extension's code comes from: a package directory, or the entry file of an extension no package supplied. */
export interface CodeSource {
	kind: "package" | "extension";
	path: string;
}

/**
 * `sha256` identifies the package code and dependency inputs, or a loose extension's entry file.
 * A package's `version` and checked-out `commit` describe its provenance, not whether its code changed.
 */
export interface SourceIdentity {
	version?: string;
	commit?: string;
	sha256?: string;
}

/** A loaded package or extension whose code on disk is no longer the code this process imported. */
export interface StaleSource extends CodeSource {
	/** Source as configured for a package, or where the extension was found, as in the runtime record. */
	source: string;
	scope: SourceScope;
	/** Identity right before the import. */
	loaded: SourceIdentity;
	/** Identity on disk now. */
	current: SourceIdentity;
}

/** Identity of each source right before its code was first imported, for as long as the extension cache keeps that code. */
const loadedSources = new Map<string, SourceIdentity>();
const packageEntryDirectories = new Map<string, Set<string>>();
const extensionSha256Cache = new StatFileCache<string>();
const packageVersionCache = new StatFileCache<string | undefined>();
let readGitHead = createGitHeadReader();
const primedHeads = new Map<string, ReturnType<typeof readGitHead>>();

/** The code source of an extension entry file with `sourceInfo`; without source info no package supplied it. */
export function getCodeSource(sourceInfo: SourceInfo | undefined, entryPath: string): CodeSource {
	if (!hasPackageRoot(sourceInfo)) {
		return { kind: "extension", path: entryPath };
	}
	// Discovery visits all entry points before the first import takes the package-wide snapshot.
	const path = sourceInfo.baseDir;
	const dirs = packageEntryDirectories.get(path) ?? new Set<string>();
	for (let dir = dirname(relative(path, entryPath)); dir !== dirname(dir); dir = dirname(dir)) {
		dirs.add(dir);
	}
	packageEntryDirectories.set(path, dirs);
	return { kind: "package", path };
}

/**
 * Start reading Git HEADs for package `sources` in parallel before sequential imports so
 * `git rev-parse HEAD` queries overlap with each other and with extension evaluation.
 */
export function primeLoadedSources(sources: Iterable<CodeSource>): void {
	// Only reuse primed metadata until the first yield. An earlier extension's
	// factory can change a later package's checkout before its import.
	if (primedHeads.size === 0) {
		queueMicrotask(() => primedHeads.clear());
	}
	for (const source of sources) {
		if (source.kind !== "package" || loadedSources.has(source.path) || primedHeads.has(source.path)) {
			continue;
		}
		primedHeads.set(source.path, readGitHead(source.path));
	}
}

/**
 * Run `importCode`, which imports code of `source`, and remember what the source looked like on disk right
 * before. Reading first means that a change which lands in between is reported as stale instead of being
 * missed. An import that fails or yields no code remembers nothing, so the repaired source is not compared
 * with the broken one later. The first import per source wins: a package's later entry files load next to
 * the code already imported.
 */
export async function importRemembered<T>(
	source: CodeSource,
	importCode: () => Promise<T | undefined>,
): Promise<T | undefined> {
	if (loadedSources.has(source.path)) {
		return importCode();
	}
	const identity = await readSourceIdentity(source);
	const code = await importCode();
	if (code !== undefined && !loadedSources.has(source.path)) {
		loadedSources.set(source.path, identity);
	}
	return code;
}

/** Forget every remembered source. The extension cache was cleared, so the next load imports the code again. */
export function forgetLoadedSources(): void {
	loadedSources.clear();
	primedHeads.clear();
	packageEntryDirectories.clear();
	extensionSha256Cache.clear();
	packageVersionCache.clear();
	readGitHead = createGitHeadReader();
}

/** The identity of `source` as this process loaded it, or as it is on disk now when it imported no code of it. */
export async function describeLoadedSource(source: CodeSource): Promise<SourceIdentity> {
	const loaded = loadedSources.get(source.path);
	if (source.kind === "extension") {
		return loaded ?? readSourceIdentity(source);
	}
	// The runtime record describes package provenance, including packages that supplied only skills.
	if (!loaded) {
		return readPackageProvenance(source.path);
	}
	const { sha256: _code, ...provenance } = loaded;
	return provenance;
}

/** The sources of `extensions` whose code on disk differs from what this process imported, each listed once. */
export async function findStaleSources(extensions: Extension[]): Promise<StaleSource[]> {
	const compared = new Map<string, Promise<StaleSource[]>>();
	for (const { resolvedPath, sourceInfo } of extensions) {
		const source = getCodeSource(sourceInfo, resolvedPath);
		const loaded = loadedSources.get(source.path);
		// Extensions built from a factory were never imported from disk.
		if (!loaded || compared.has(source.path)) {
			continue;
		}
		compared.set(
			source.path,
			readSourceIdentity(source).then((current) =>
				loaded.sha256 === current.sha256
					? []
					: [{ ...source, source: sourceInfo.source, scope: sourceInfo.scope, loaded, current }],
			),
		);
	}
	return (await Promise.all(compared.values())).flat();
}

async function readSourceIdentity({ kind, path }: CodeSource): Promise<SourceIdentity> {
	if (kind === "package") {
		const [provenance, sha256] = await Promise.all([readPackageProvenance(path), packageCodeHash(path)]);
		return { ...provenance, sha256 };
	}
	if (isSyntheticPath(path)) {
		return {};
	}
	const sha256 = await fileHash(path);
	return sha256 !== undefined ? { sha256 } : {};
}

// A cold check spans every loaded package. Bound simultaneous open files, not cache hits.
const hashFile = limitFunction(
	async (path: string) =>
		createHash("sha256")
			.update(await readFile(path))
			.digest("hex"),
	{
		concurrency: 32,
	},
);

function fileHash(path: string): Promise<string | undefined> {
	// A virtual entry, broken link or disappearing file must not mask changes to the rest of a package.
	return extensionSha256Cache.readAsync(path, () => hashFile(path)).catch(() => undefined);
}

const nonCodeDirectories = new Set([".git", "node_modules", "skills", "test", "tests", "__tests__"]);
const developmentConfig = /^(?:renovate|\.oxlintrc|\.oxfmtrc|tsconfig.*|biome)\.json$/;
const packageCodeFile = /(?:\.(?:[cm]?[jt]sx?|json|node|wasm)|^pnpm-lock\.yaml|^bun\.lockb?|^yarn\.lock)$/i;

// Helpers may live outside extensions/ or load lazily. Compare package-relative names and contents,
// not timestamps or generation paths: a skill-only update also swaps the entire Git checkout.
async function packageCodeHash(root: string): Promise<string | undefined> {
	let realRoot: string;
	try {
		realRoot = realpathSync.native(root);
	} catch {
		return undefined; // The package was removed.
	}
	const entryDirs = packageEntryDirectories.get(root);
	const parts: string[] = [];
	async function visitDirectory(
		path: string,
		logicalPath: string,
		symlink: boolean,
		visited: Set<string>,
	): Promise<void> {
		const target = symlink ? await realpath(path).catch(() => undefined) : path;
		if (target !== undefined && isPathWithin(realRoot, target)) {
			await visit(logicalPath, target, visited);
		}
	}

	async function visitFile(path: string, logicalPath: string, logicalDir: string, name: string): Promise<void> {
		if (!packageCodeFile.test(name) || /\.d\.[cm]?ts$/i.test(name)) {
			return;
		}
		if (logicalDir === "" && developmentConfig.test(name)) {
			return;
		}
		const digest = await fileHash(path);
		if (digest !== undefined) {
			parts.push(`${logicalPath}\0${digest}\0`);
		}
	}

	async function visit(logicalDir: string, realDir: string, ancestors: Set<string>): Promise<void> {
		// Two names for the same directory are distinct imports. Only cycles on this branch are skipped.
		if (ancestors.has(realDir)) {
			return;
		}
		const visited = new Set(ancestors).add(realDir);
		const entries = await readdir(realDir, { withFileTypes: true }).catch(() => []);
		await Promise.all(
			entries.map(async (entry) => {
				const { name } = entry;
				const logicalPath = join(logicalDir, name);
				if (nonCodeDirectories.has(name) && entryDirs?.has(logicalPath) !== true) {
					return;
				}
				const path = join(realDir, name);
				const symlink = entry.isSymbolicLink();
				const type = symlink ? await stat(path).catch(() => undefined) : entry;
				if (type?.isDirectory() === true) {
					await visitDirectory(path, logicalPath, symlink, visited);
				} else if (type?.isFile() === true) {
					await visitFile(path, logicalPath, logicalDir, name);
				}
			}),
		);
	}
	await visit("", realRoot, new Set());
	return createHash("sha256").update(parts.sort().join("")).digest("hex");
}

async function readPackageProvenance(path: string): Promise<SourceIdentity> {
	// A package inside another checkout, such as an npm install, does not own its parent's commit.
	const [version, commit] = await Promise.all([readPackageVersion(path), primedHeads.get(path) ?? readGitHead(path)]);
	return { ...(version === undefined ? {} : { version }), ...(commit === undefined ? {} : { commit }) };
}

async function readPackageVersion(packageDir: string): Promise<string | undefined> {
	const manifestPath = join(packageDir, "package.json");
	try {
		return await packageVersionCache.readAsync(manifestPath, async () => {
			const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
			if (
				typeof manifest === "object" &&
				manifest !== null &&
				"version" in manifest &&
				typeof manifest.version === "string"
			) {
				return manifest.version;
			}
		});
	} catch {
		// No manifest, or one that does not parse: the package has no version.
		return undefined;
	}
}
