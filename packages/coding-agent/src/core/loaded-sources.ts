/**
 * What the extension code this process imported looked like on disk right before its import. A process
 * imports an extension once and keeps that code when its package or file changes afterwards, so this is
 * the baseline for the runtime record and for telling which loaded sources are stale.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { StatFileCache } from "../utils/paths.ts";
import type { Extension } from "./extensions/types.ts";
import { createGitHeadReader } from "./git-head.ts";
import { isSyntheticPath, type SourceInfo, type SourceScope } from "./source-info.ts";

/** Where an extension's code comes from: a package directory, or the entry file of an extension no package supplied. */
export interface CodeSource {
	kind: "package" | "extension";
	path: string;
}

/**
 * What identifies a source's code on disk. A package has the `version` of its `package.json` and, when its
 * directory is the root of a git checkout, the checked-out `commit`. An extension has the `sha256` of its entry file.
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
const extensionSha256Cache = new StatFileCache<string>();
const packageVersionCache = new StatFileCache<string | undefined>();
let readGitHead = createGitHeadReader();

/** The code source of an extension entry file with `sourceInfo`; without source info no package supplied it. */
export function getCodeSource(sourceInfo: SourceInfo | undefined, entryPath: string): CodeSource {
	return sourceInfo?.origin === "package" && sourceInfo.baseDir !== undefined
		? { kind: "package", path: sourceInfo.baseDir }
		: { kind: "extension", path: entryPath };
}

/**
 * Start reading Git HEADs for package `sources` in parallel before sequential imports so
 * `git rev-parse HEAD` queries overlap with each other and with extension evaluation.
 */
export function primeLoadedSources(sources: Iterable<CodeSource>): void {
	for (const source of sources) {
		if (source.kind === "package" && !loadedSources.has(source.path) && existsSync(join(source.path, ".git"))) {
			void readGitHead(source.path).catch(() => {});
		}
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
	if (loadedSources.has(source.path)) return importCode();
	const identity = await readSourceIdentity(source);
	const code = await importCode();
	if (code !== undefined && !loadedSources.has(source.path)) loadedSources.set(source.path, identity);
	return code;
}

/** Forget every remembered source. The extension cache was cleared, so the next load imports the code again. */
export function forgetLoadedSources(): void {
	loadedSources.clear();
	extensionSha256Cache.clear();
	packageVersionCache.clear();
	readGitHead = createGitHeadReader();
}

/** The identity of `source` as this process loaded it, or as it is on disk now when it imported no code of it. */
export async function describeLoadedSource(source: CodeSource): Promise<SourceIdentity> {
	return loadedSources.get(source.path) ?? readSourceIdentity(source);
}

/** The sources of `extensions` whose code on disk differs from what this process imported, each listed once. */
export async function findStaleSources(extensions: Extension[]): Promise<StaleSource[]> {
	const compared = new Map<string, Promise<StaleSource[]>>();
	for (const { resolvedPath, sourceInfo } of extensions) {
		const source = getCodeSource(sourceInfo, resolvedPath);
		const loaded = loadedSources.get(source.path);
		// Extensions built from a factory were never imported from disk.
		if (!loaded || compared.has(source.path)) continue;
		compared.set(
			source.path,
			readSourceIdentity(source).then((current) =>
				loaded.version === current.version && loaded.commit === current.commit && loaded.sha256 === current.sha256
					? []
					: [{ ...source, source: sourceInfo.source, scope: sourceInfo.scope, loaded, current }],
			),
		);
	}
	return (await Promise.all(compared.values())).flat();
}

async function readSourceIdentity({ kind, path }: CodeSource): Promise<SourceIdentity> {
	if (kind === "package") {
		// A package inside another checkout, such as an npm install, does not own its parent's commit.
		const [version, commit] = await Promise.all([
			readPackageVersion(path),
			existsSync(join(path, ".git")) ? readGitHead(path) : undefined,
		]);
		return { ...(version === undefined ? {} : { version }), ...(commit === undefined ? {} : { commit }) };
	}
	if (isSyntheticPath(path)) return {};
	try {
		const sha256 = await extensionSha256Cache.readAsync(path, async () =>
			createHash("sha256")
				.update(await readFile(path))
				.digest("hex"),
		);
		return { sha256 };
	} catch {
		// An extension built from a factory can carry a path that is no file, as SDK hosts and tests do.
		return {};
	}
}

async function readPackageVersion(packageDir: string): Promise<string | undefined> {
	const manifestPath = join(packageDir, "package.json");
	try {
		return await packageVersionCache.readAsync(manifestPath, async () => {
			const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
			const rawVersion = (manifest as { version?: unknown } | null)?.version;
			return typeof rawVersion === "string" ? rawVersion : undefined;
		});
	} catch {
		// No manifest, or one that does not parse: the package has no version.
		return undefined;
	}
}
