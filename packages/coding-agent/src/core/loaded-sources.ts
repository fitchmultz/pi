/**
 * The on-disk baseline that travels with an imported extension, for runtime records and stale checks.
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { limitFunction } from "p-limit";
import { isPathWithin, StatFileCache } from "../utils/paths.ts";
import type { Extension, ExtensionFactory } from "./extensions/types.ts";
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

interface PackageLinks {
	paths: Set<string>;
	directories: Map<string, string>;
	scannedDirectories: Set<string>;
	unresolved?: Set<string>;
}

interface ImportedSource {
	files: SourceFiles;
	identity: SourceIdentity;
}

export interface ImportedExtension {
	factory: ExtensionFactory;
	source?: ImportedSource;
}

export type LoadedCodeSource = Omit<StaleSource, "current"> & { files: SourceFiles };

// A loader and session can come from different public SDK entry points in the same process.
const importedSourceKey = Symbol.for("@earendil-works/pi-coding-agent.importedSource");
type ExtensionWithImportedSource = Extension & { [importedSourceKey]?: ImportedSource };

/** Inherit the baseline on both first import and factory cache hits. */
export function rememberExtensionSource(extension: Extension, source: ImportedSource): void {
	(extension as ExtensionWithImportedSource)[importedSourceKey] = source;
}

/** One import generation's source snapshots, reused across discovery passes and cached factories. */
export class LoadedSources {
	private readonly sources = new Map<string, SourceFiles>();
	private readonly imported = new Map<SourceFiles, ImportedSource>();

	forEntry(sourceInfo: SourceInfo | undefined, entryPath: string): SourceFiles {
		const source = hasPackageRoot(sourceInfo)
			? this.files({ kind: "package", path: sourceInfo.baseDir })
			: this.files({ kind: "extension", path: entryPath });
		// Discovery visits entry points before the first import takes the package-wide snapshot.
		if (source.kind === "package") {
			for (let dir = dirname(relative(source.path, entryPath)); dir !== dirname(dir); dir = dirname(dir)) {
				source.entryDirectories.add(dir);
			}
		}
		return source;
	}

	files(source: CodeSource): SourceFiles {
		let files = this.sources.get(source.path);
		if (!files) {
			files = new SourceFiles(source);
			this.sources.set(source.path, files);
		}
		return files;
	}

	/** Overlap package Git queries with one another and with extension evaluation. */
	prime(sources: Iterable<SourceFiles>): void {
		for (const source of sources) {
			if (source.kind === "package" && !this.imported.has(source)) {
				source.primeHead();
			}
		}
	}

	/** Read before importing; a failed import must not become the baseline for a repair. */
	async import(
		files: SourceFiles,
		importFactory: () => Promise<ExtensionFactory | undefined>,
	): Promise<ImportedExtension | undefined> {
		const existing = this.imported.get(files);
		const identity = existing?.identity ?? (await files.readIdentity());
		const factory = await importFactory();
		if (!factory) {
			return undefined;
		}
		// Later entries in a package load next to the code already imported.
		const source = this.imported.get(files) ?? { files, identity };
		this.imported.set(files, source);
		return { factory, source };
	}
}

export class SourceFiles implements CodeSource {
	readonly kind: CodeSource["kind"];
	readonly path: string;
	readonly entryDirectories = new Set<string>();
	links?: PackageLinks;
	private readonly hashes = new StatFileCache<string>();
	private readonly version = new StatFileCache<string | undefined>();
	private readonly readGitHead = createGitHeadReader();
	private primedHead?: Promise<string | undefined>;

	constructor({ kind, path }: CodeSource) {
		this.kind = kind;
		this.path = path;
	}

	primeHead(): void {
		if (this.primedHead) {
			return;
		}
		this.primedHead = this.readGitHead(this.path);
		// A preceding extension's factory can change the checkout before its import.
		queueMicrotask(() => {
			this.primedHead = undefined;
		});
	}

	async readIdentity(): Promise<SourceIdentity> {
		if (this.kind === "package") {
			const [provenance, sha256] = await Promise.all([this.readPackageProvenance(), packageCodeHash(this)]);
			return { ...provenance, sha256 };
		}
		if (isSyntheticPath(this.path)) {
			return {};
		}
		const sha256 = await this.fileHash(this.path);
		return sha256 !== undefined ? { sha256 } : {};
	}

	fileHash(path: string): Promise<string | undefined> {
		// A broken link or disappearing file must not mask changes to the rest of a package.
		return this.hashes.readAsync(path, () => hashFile(path)).catch(() => undefined);
	}

	async readPackageProvenance(): Promise<SourceIdentity> {
		// A package inside another checkout, such as an npm install, does not own its parent's commit.
		const [version, commit] = await Promise.all([
			this.readPackageVersion(),
			this.primedHead ?? this.readGitHead(this.path),
		]);
		return { ...(version === undefined ? {} : { version }), ...(commit === undefined ? {} : { commit }) };
	}

	private async readPackageVersion(): Promise<string | undefined> {
		const manifestPath = join(this.path, "package.json");
		try {
			return await this.version.readAsync(manifestPath, async () => {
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
}

/** The disk inputs shared by the stale check and its filesystem watches, once per loaded source. */
export function getLoadedCodeSources(extensions: readonly Extension[]): LoadedCodeSource[] {
	const sources = new Map<SourceFiles, LoadedCodeSource>();
	for (const extension of extensions) {
		const imported = (extension as ExtensionWithImportedSource)[importedSourceKey];
		if (!imported || sources.has(imported.files)) {
			continue;
		}
		const { files, identity } = imported;
		const { source, scope } = extension.sourceInfo;
		sources.set(files, { kind: files.kind, path: files.path, source, scope, loaded: identity, files });
	}
	return [...sources.values()];
}

/** The sources of `extensions` whose code on disk differs from what they imported. */
export async function findStaleSources(extensions: readonly Extension[]): Promise<StaleSource[]> {
	const compared = getLoadedCodeSources(extensions).map(async ({ files, ...source }) => {
		const current = await files.readIdentity();
		return source.loaded.sha256 === current.sha256 ? [] : [{ ...source, loaded: { ...source.loaded }, current }];
	});
	return (await Promise.all(compared)).flat();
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

const nonCodeDirectories = new Set([".git", "node_modules", "skills", "test", "tests", "__tests__"]);
const developmentConfig = /^(?:renovate|\.oxlintrc|\.oxfmtrc|tsconfig.*|biome)\.json$/;
const packageCodeFile = /(?:\.(?:[cm]?[jt]sx?|json|node|wasm)|^pnpm-lock\.yaml|^bun\.lockb?|^yarn\.lock)$/i;

function isPackageCodeFile(logicalPath: string, name = basename(logicalPath)): boolean {
	return (
		packageCodeFile.test(name) &&
		!/\.d\.[cm]?ts$/i.test(name) &&
		(logicalPath !== name || !developmentConfig.test(name))
	);
}

/** A rename away can remove a whole previously scanned subtree, even when it no longer exists to stat. */
export function isPackageCodeInput(files: SourceFiles | undefined, logicalPath: string): boolean {
	return isPackageCodeFile(logicalPath) || files?.links?.scannedDirectories.has(logicalPath) === true;
}

/** Skip the same subtrees when walking a package and when installing recursive watches. */
export function ignorePackageDirectory(
	files: SourceFiles | undefined,
	logicalPath: string,
	name = basename(logicalPath),
): boolean {
	return nonCodeDirectories.has(name) && files?.entryDirectories.has(logicalPath) !== true;
}

// Helpers may live outside extensions/ or load lazily. Compare package-relative names and contents,
// not timestamps or generation paths: a skill-only update also swaps the entire Git checkout.
async function packageCodeHash(files: SourceFiles): Promise<string | undefined> {
	let realRoot: string;
	try {
		realRoot = realpathSync.native(files.path);
	} catch {
		files.links = undefined;
		return undefined; // The package was removed.
	}
	const links: PackageLinks = { paths: new Set(), directories: new Map(), scannedDirectories: new Set() };
	const parts: string[] = [];
	async function visitDirectory(
		path: string,
		logicalPath: string,
		symlink: boolean,
		visited: Set<string>,
	): Promise<void> {
		const target = symlink ? await realpath(path).catch(() => undefined) : path;
		if (target !== undefined && isPathWithin(realRoot, target)) {
			if (symlink && !visited.has(target)) {
				links.paths.add(target);
				links.directories.set(logicalPath, target);
			}
			await visit(logicalPath, target, visited);
		}
	}

	async function visitFile(path: string, logicalPath: string, name: string, symlink: boolean): Promise<void> {
		if (!isPackageCodeFile(logicalPath, name)) {
			return;
		}
		if (symlink) {
			const target = await realpath(path).catch(() => undefined);
			if (target !== undefined) {
				links.paths.add(target);
			}
		}
		const digest = await files.fileHash(path);
		if (digest !== undefined) {
			parts.push(`${logicalPath}\0${digest}\0`);
		}
	}

	async function visit(logicalDir: string, realDir: string, ancestors: Set<string>): Promise<void> {
		// Two names for the same directory are distinct imports. Only cycles on this branch are skipped.
		if (ancestors.has(realDir)) {
			return;
		}
		links.scannedDirectories.add(logicalDir);
		const visited = new Set(ancestors).add(realDir);
		const entries = await readdir(realDir, { withFileTypes: true }).catch(() => []);
		await Promise.all(
			entries.map(async (entry) => {
				const { name } = entry;
				const logicalPath = join(logicalDir, name);
				if (ignorePackageDirectory(files, logicalPath, name)) {
					return;
				}
				const path = join(realDir, name);
				const symlink = entry.isSymbolicLink();
				if (symlink) {
					// A link currently pointing outside the package can be retargeted into it.
					links.paths.add(path);
				}
				const type = symlink ? await stat(path).catch(() => undefined) : entry;
				if (type === undefined) {
					// A dangling link without a code suffix can still be an entire source directory.
					links.unresolved ??= new Set();
					links.unresolved.add(path);
					const target = await readlink(path).catch(() => undefined);
					if (target !== undefined) {
						links.paths.add(resolve(realDir, target));
					}
				} else if (type.isDirectory()) {
					await visitDirectory(path, logicalPath, symlink, visited);
				} else if (type.isFile()) {
					await visitFile(path, logicalPath, name, symlink);
				}
			}),
		);
	}
	await visit("", realRoot, new Set());
	files.links = links;
	return createHash("sha256").update(parts.sort().join("")).digest("hex");
}
