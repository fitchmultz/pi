/**
 * The on-disk baseline that travels with an imported extension, for runtime records and stale checks.
 */

import { createHash } from "node:crypto";
import { type Dirent, realpathSync } from "node:fs";
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { limitFunction } from "p-limit";
import { canonicalizePath, isPathWithin, StatFileCache } from "../utils/paths.ts";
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

interface PackageReads {
	contents: Map<string, Promise<Dirent[]>>;
	targets: Map<string, Promise<PackageLink>>;
	hashes: Map<string, Promise<string | undefined>>;
}

interface PackageInput {
	readonly path: string;
	readonly relativePath: string;
	readonly digest: string;
}

interface ImportedSource {
	readonly files: SourceFiles;
	readonly identity: Readonly<SourceIdentity>;
	readonly inputs?: readonly PackageInput[];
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

/** Correct the captured package image with what the module cache actually supplied. */
export function withObservedInputs(source: ImportedSource, observed: ReadonlyMap<string, string>): ImportedSource {
	const inputs = source.inputs;
	if (
		!inputs ||
		observed.size === 0 ||
		!inputs.some(({ path, digest }) => (observed.get(path) ?? digest) !== digest)
	) {
		return source;
	}
	const actual = inputs.map(({ path, relativePath, digest }) => ({
		path,
		relativePath,
		digest: observed.get(path) ?? digest,
	}));
	return { ...source, inputs: actual, identity: { ...source.identity, sha256: hashPackageInputs(actual) } };
}

/** One import generation's source snapshots, reused across discovery passes and cached factories. */
export class LoadedSources {
	private readonly sources = new Map<string, SourceFiles>();
	private readonly imported = new Map<SourceFiles, ImportedSource>();

	/** Freeze the scan inputs for these imports before reading any of their baselines. */
	forEntries(entries: readonly { path: string; info: SourceInfo | undefined }[]): Map<string, SourceFiles> {
		const result = new Map<string, SourceFiles>();
		const packages = new Map<string, { paths: string[]; directories: Set<string> }>();
		for (const { path, info } of entries) {
			if (!hasPackageRoot(info)) {
				result.set(path, this.files({ path, kind: "extension" }));
				continue;
			}
			const root = info.baseDir;
			const pkg = packages.get(root) ?? { paths: [], directories: new Set<string>() };
			packages.set(root, pkg);
			pkg.paths.push(path);
			// Retain the logical name under a symlinked package, even if discovery spelled the
			// entry through the real root instead. Prefer lexical names for links within a package.
			const base = isPathWithin(root, path) ? root : canonicalizePath(root);
			const entry = isPathWithin(base, path) ? path : canonicalizePath(path);
			if (!isPathWithin(base, entry)) {
				continue;
			}
			for (let dir = dirname(relative(base, entry)); dir !== dirname(dir); dir = dirname(dir)) {
				if (nonCodeDirectories.has(basename(dir))) {
					pkg.directories.add(dir);
				}
			}
		}
		for (const [path, { paths, directories }] of packages) {
			const files = this.files({ path, kind: "package" }, directories);
			for (const entry of paths) {
				result.set(entry, files);
			}
		}
		return result;
	}

	files(source: CodeSource, directories: ReadonlySet<string> = new Set()): SourceFiles {
		const key = [source.kind, source.path, ...[...directories].sort()].join("\0");
		let files = this.sources.get(key);
		if (!files) {
			files = new SourceFiles(source, directories);
			this.sources.set(key, files);
		}
		return files;
	}

	/** Reuse the imported identity, but compare and watch through this caller's source path. */
	forAlias(imported: ImportedExtension | undefined, files: SourceFiles): ImportedExtension | undefined {
		const source = imported?.source;
		if (!imported || !source || source.files.kind !== files.kind || source.files.path === files.path) {
			return imported;
		}
		const aliasFiles = this.files(files, source.files.entryDirectories);
		const alias = { ...source, files: aliasFiles };
		if (!this.imported.has(aliasFiles)) {
			this.imported.set(aliasFiles, alias);
		}
		return { factory: imported.factory, source: alias };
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
		observedInputs?: () => ReadonlyMap<string, string>,
	): Promise<ImportedExtension | undefined> {
		let source = this.imported.get(files);
		if (!source) {
			let inputs: readonly PackageInput[] | undefined;
			const identity = await files.readIdentity(
				undefined,
				observedInputs &&
					((value) => {
						inputs = value;
					}),
			);
			source = {
				files,
				identity,
				...(inputs ? { inputs } : {}),
			};
		}
		const factory = await importFactory();
		if (!factory) {
			return undefined;
		}
		if (observedInputs) {
			source = withObservedInputs(source, observedInputs());
		}
		// Later entries in a package load next to the code already imported. Imports that had
		// already started keep their own pre-import baseline, regardless of completion order.
		if (!this.imported.has(files)) {
			this.imported.set(files, source);
		}
		return { factory, source };
	}
}

export class SourceFiles implements CodeSource {
	readonly kind: CodeSource["kind"];
	readonly path: string;
	readonly entryDirectories: ReadonlySet<string>;
	links?: PackageLinks;
	private readonly hashes = new StatFileCache<string>();
	private readonly version = new StatFileCache<string | undefined>();
	private readonly readGitHead = createGitHeadReader();
	private primedHead?: Promise<string | undefined>;

	constructor({ kind, path }: CodeSource, directories: ReadonlySet<string> = new Set()) {
		this.kind = kind;
		this.path = path;
		this.entryDirectories = new Set(directories);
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

	async readIdentity(
		reads?: PackageReads,
		captureInputs?: (inputs: readonly PackageInput[]) => void,
	): Promise<SourceIdentity> {
		if (this.kind === "package") {
			const inputs: PackageInput[] | undefined = captureInputs && [];
			const [provenance, sha256] = await Promise.all([
				this.readPackageProvenance(),
				packageCodeHash(this, reads, inputs),
			]);
			if (inputs) {
				captureInputs?.(inputs);
			}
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
	const sources = new Map<SourceFiles, LoadedCodeSource[]>();
	for (const extension of extensions) {
		const imported = (extension as ExtensionWithImportedSource)[importedSourceKey];
		if (!imported) {
			continue;
		}
		const { files, identity } = imported;
		const baselines = sources.get(files) ?? [];
		if (
			baselines.some(
				({ loaded }) =>
					loaded.sha256 === identity.sha256 &&
					loaded.version === identity.version &&
					loaded.commit === identity.commit,
			)
		) {
			continue;
		}
		const { source, scope } = extension.sourceInfo;
		baselines.push({ kind: files.kind, path: files.path, source, scope, loaded: { ...identity }, files });
		sources.set(files, baselines);
	}
	return [...sources.values()].flat();
}

/** The sources of `extensions` whose code on disk differs from what they imported. */
export async function findStaleSources(extensions: readonly Extension[]): Promise<StaleSource[]> {
	const reads = new Map<SourceFiles, Promise<SourceIdentity>>();
	const packages: PackageReads = { contents: new Map(), targets: new Map(), hashes: new Map() };
	const compared = getLoadedCodeSources(extensions).map(async ({ files, ...source }) => {
		const read = reads.get(files) ?? files.readIdentity(packages);
		reads.set(files, read);
		const current = await read;
		return source.loaded.sha256 === current.sha256 ? [] : [{ ...source, current: { ...current } }];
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

type PackageLink = { kind: "unresolved" | "directory" | "file"; target: string | undefined } | { kind: "other" };

async function readPackageLink(path: string): Promise<PackageLink> {
	const type = await stat(path).catch(() => undefined);
	if (!type) {
		return { kind: "unresolved", target: await readlink(path).catch(() => undefined) };
	}
	if (type.isDirectory() || type.isFile()) {
		return {
			kind: type.isDirectory() ? "directory" : "file",
			target: await realpath(path).catch(() => undefined),
		};
	}
	return { kind: "other" };
}

// Helpers may live outside extensions/ or load lazily. Compare package-relative names and contents,
// not timestamps or generation paths: a skill-only update also swaps the entire Git checkout.
async function packageCodeHash(
	files: SourceFiles,
	// Share I/O for aliases and overlapping input sets in this scan, not for later disk checks.
	{ contents, targets, hashes }: PackageReads = { contents: new Map(), targets: new Map(), hashes: new Map() },
	inputs?: PackageInput[],
): Promise<string | undefined> {
	let realRoot: string;
	try {
		realRoot = realpathSync.native(files.path);
	} catch {
		files.links = undefined;
		return undefined; // The package was removed.
	}
	const links: PackageLinks = { paths: new Set(), directories: new Map(), scannedDirectories: new Set() };
	const parts: string[] = [];
	async function visitFile(path: string, logicalPath: string, name: string, target?: string): Promise<void> {
		if (!isPackageCodeFile(logicalPath, name)) {
			return;
		}
		if (target !== undefined) {
			links.paths.add(target);
		}
		let reading = hashes.get(path);
		if (!reading) {
			reading = files.fileHash(path);
			hashes.set(path, reading);
		}
		const digest = await reading;
		if (digest !== undefined) {
			parts.push(`${logicalPath}\0${digest}\0`);
			inputs?.push({ path: target ?? path, relativePath: logicalPath, digest });
		}
	}

	async function visit(logicalDir: string, realDir: string, ancestors: Set<string>): Promise<void> {
		// Two names for the same directory are distinct imports. Only cycles on this branch are skipped.
		if (ancestors.has(realDir)) {
			return;
		}
		links.scannedDirectories.add(logicalDir);
		const visited = new Set(ancestors).add(realDir);
		let reading = contents.get(realDir);
		if (!reading) {
			reading = readdir(realDir, { withFileTypes: true }).catch(() => []);
			contents.set(realDir, reading);
		}
		const entries = await reading;
		await Promise.all(
			entries.map(async (entry) => {
				const { name } = entry;
				const logicalPath = join(logicalDir, name);
				if (ignorePackageDirectory(files, logicalPath, name)) {
					return;
				}
				const path = join(realDir, name);
				if (!entry.isSymbolicLink()) {
					if (entry.isDirectory()) {
						await visit(logicalPath, path, visited);
					} else if (entry.isFile()) {
						await visitFile(path, logicalPath, name);
					}
					return;
				}
				// A link currently pointing outside the package can be retargeted into it.
				links.paths.add(path);
				let resolving = targets.get(path);
				if (!resolving) {
					resolving = readPackageLink(path);
					targets.set(path, resolving);
				}
				const link = await resolving;
				switch (link.kind) {
					case "unresolved":
						// A dangling link without a code suffix can still be an entire source directory.
						links.unresolved ??= new Set();
						links.unresolved.add(path);
						if (link.target !== undefined) {
							links.paths.add(resolve(realDir, link.target));
						}
						break;
					case "directory":
						if (link.target !== undefined && isPathWithin(realRoot, link.target) && !visited.has(link.target)) {
							links.paths.add(link.target);
							links.directories.set(logicalPath, link.target);
							await visit(logicalPath, link.target, visited);
						}
						break;
					case "file":
						await visitFile(path, logicalPath, name, link.target);
						break;
					case "other":
						break;
				}
			}),
		);
	}
	await visit("", realRoot, new Set());
	files.links = links;
	return createHash("sha256").update(parts.sort().join("")).digest("hex");
}

function hashPackageInputs(inputs: readonly PackageInput[]): string {
	const parts = inputs.map(({ relativePath, digest }) => `${relativePath}\0${digest}\0`);
	return createHash("sha256").update(parts.sort().join("")).digest("hex");
}
