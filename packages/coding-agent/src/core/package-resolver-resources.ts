import { type Dirent, existsSync, globSync, readdirSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ignore from "ignore";
import { minimatch } from "minimatch";
import { normalizePath, pathsEqual } from "../utils/paths.ts";
import { localPackageSourceFromManifest, type PiManifest, readPackageManifest, readPiManifest } from "./pi-manifest.ts";
import { addIgnoreRules, type IgnoreMatcher, toPosixPath } from "./resource-ignore.ts";
import type { PackageSource, Settings } from "./settings-schema.ts";

type ResourceType = "extensions" | "skills" | "prompts" | "themes";

export type SourceScope = "user" | "project" | "temporary";

export interface PathMetadata {
	source: string;
	scope: SourceScope;
	origin: "package" | "top-level";
	baseDir?: string;
	changelogPath?: string;
	packageRoot?: string;
	singleFilePackage?: boolean;
	packageSource?: string;
}

export interface ResolvedResource {
	path: string;
	enabled: boolean;
	metadata: PathMetadata;
}

export interface ResolvedPaths {
	extensions: ResolvedResource[];
	skills: ResolvedResource[];
	prompts: ResolvedResource[];
	themes: ResolvedResource[];
	/** Configured packages that were skipped because installing them failed. */
	installFailures?: PackageInstallFailure[];
}

/** A configured package that could not be installed while resolving resources. */
export interface PackageInstallFailure {
	source: string;
	scope: SourceScope;
	message: string;
}

type ResourceMap = Map<string, { metadata: PathMetadata; enabled: boolean }>;
type PackageFilter = Exclude<PackageSource, string>;
type PathKey = (path: string) => string;
type ResolvePathFromBase = (path: string, baseDir: string) => string;

/**
 * Compute a numeric precedence rank for a resource based on its metadata.
 * Lower rank = higher precedence. Used to sort resolved resources so that
 * name-collision resolution ("first wins") produces the correct outcome.
 *
 * Precedence (highest to lowest):
 *   0  project + settings entry (source: "local", scope: "project")
 *   1  project + auto-discovered (source: "auto", scope: "project")
 *   2  user + settings entry (source: "local", scope: "user")
 *   3  user + auto-discovered (source: "auto", scope: "user")
 *   4  package resource (origin: "package")
 */
function resourcePrecedenceRank(m: PathMetadata): number {
	// Built-in extensions load after file and package extensions, whichever scope enables them.
	if (m.source === "builtin") {
		return 5;
	}
	if (m.origin === "package") {
		return 4;
	}
	const scopeBase = m.scope === "project" ? 0 : 2;
	return scopeBase + (m.source === "local" ? 0 : 1);
}

const RESOURCE_TYPES: ResourceType[] = ["extensions", "skills", "prompts", "themes"];

export function getHomeDir(): string {
	const home = process.env.HOME;
	return home !== undefined && home !== "" ? home : homedir();
}

function isOverridePattern(s: string): boolean {
	return s.startsWith("!") || s.startsWith("+") || s.startsWith("-");
}

function hasGlobPattern(s: string): boolean {
	return s.includes("*") || s.includes("?");
}

function splitPatterns(entries: string[]): { plain: string[]; patterns: string[] } {
	const plain: string[] = [];
	const patterns: string[] = [];
	for (const entry of entries) {
		if (isOverridePattern(entry) || hasGlobPattern(entry)) {
			patterns.push(entry);
		} else {
			plain.push(entry);
		}
	}
	return { plain, patterns };
}

// A `pi` object counts as an explicit resource manifest only when it lists resources. Packages whose
// `pi` object holds only metadata (changelogPath, gallery image/video) still use directory auto-discovery.
function hasManifestResourceFields(manifest: PiManifest): boolean {
	return RESOURCE_TYPES.some((resourceType) => manifest[resourceType] !== undefined);
}

function isPathInside(parent: string, child: string): boolean {
	const relativePath = relative(parent, child);
	return (
		relativePath !== "" && relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath)
	);
}

function isPathWithinRoot(root: string, target: string, allowRoot: boolean): boolean {
	const relativePath = relative(resolve(root), resolve(target));
	if (relativePath === "") {
		return allowRoot;
	}
	return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

function resolvePackageChangelogPath(
	packageRoot: string,
	manifest: PiManifest | null,
	pathKey: PathKey,
): string | undefined {
	const changelogPath = manifest?.changelogPath ?? "CHANGELOG.md";
	if (changelogPath === "") {
		return undefined;
	}

	const resolvedPath = resolve(packageRoot, changelogPath);
	if (!existsSync(resolvedPath)) {
		return undefined;
	}

	if (!isPathInside(pathKey(packageRoot), pathKey(resolvedPath))) {
		return undefined;
	}

	try {
		return statSync(resolvedPath).isFile() ? resolvedPath : undefined;
	} catch {
		return undefined;
	}
}

function patternCandidates(filePath: string, baseDir: string, exact: boolean): string[] {
	const candidates = [toPosixPath(relative(baseDir, filePath))];
	const name = basename(filePath);
	if (!exact) {
		candidates.push(name);
	}
	candidates.push(toPosixPath(filePath));
	if (name === "SKILL.md") {
		const parent = dirname(filePath);
		candidates.push(toPosixPath(relative(baseDir, parent)));
		if (!exact) {
			candidates.push(basename(parent));
		}
		candidates.push(toPosixPath(parent));
	}
	return candidates;
}

function matchesAnyPattern(filePath: string, patterns: string[], baseDir: string): boolean {
	const candidates = patternCandidates(filePath, baseDir, false);
	return patterns.some((pattern) => {
		const normalizedPattern = toPosixPath(normalizePath(pattern));
		return candidates.some((candidate) => minimatch(candidate, normalizedPattern));
	});
}

function normalizeExactPattern(pattern: string): string {
	const normalized = pattern.startsWith("./") || pattern.startsWith(".\\") ? pattern.slice(2) : pattern;
	return toPosixPath(normalizePath(normalized));
}

function matchesAnyExactPattern(filePath: string, patterns: string[], baseDir: string): boolean {
	const candidates = patternCandidates(filePath, baseDir, true);
	return patterns.some((pattern) => candidates.includes(normalizeExactPattern(pattern)));
}

function groupPatterns(patterns: string[]) {
	const includes: string[] = [];
	const excludes: string[] = [];
	const forceIncludes: string[] = [];
	const forceExcludes: string[] = [];

	for (const p of patterns) {
		if (p.startsWith("+")) {
			forceIncludes.push(p.slice(1));
		} else if (p.startsWith("-")) {
			forceExcludes.push(p.slice(1));
		} else if (p.startsWith("!")) {
			excludes.push(p.slice(1));
		} else {
			includes.push(p);
		}
	}

	return { includes, excludes, forceIncludes, forceExcludes };
}

function isEnabledByOverrides(filePath: string, patterns: string[], baseDir: string): boolean {
	const { excludes, forceIncludes, forceExcludes } = groupPatterns(patterns);
	let enabled = true;
	if (excludes.length > 0 && matchesAnyPattern(filePath, excludes, baseDir)) {
		enabled = false;
	}
	if (forceIncludes.length > 0 && matchesAnyExactPattern(filePath, forceIncludes, baseDir)) {
		enabled = true;
	}
	if (forceExcludes.length > 0 && matchesAnyExactPattern(filePath, forceExcludes, baseDir)) {
		enabled = false;
	}
	return enabled;
}

/**
 * Apply patterns to paths and return a Set of enabled paths.
 * Pattern types:
 * - Plain patterns: include matching paths
 * - `!pattern`: exclude matching paths
 * - `+path`: force-include exact path (overrides exclusions)
 * - `-path`: force-exclude exact path (overrides force-includes)
 */
function applyPatterns(allPaths: string[], patterns: string[], baseDir: string): Set<string> {
	const { includes, excludes, forceIncludes, forceExcludes } = groupPatterns(patterns);
	// Step 1: Apply includes (or all if no includes)
	let result: string[];
	if (includes.length === 0) {
		result = [...allPaths];
	} else {
		result = allPaths.filter((filePath) => matchesAnyPattern(filePath, includes, baseDir));
	}

	// Step 2: Apply excludes
	if (excludes.length > 0) {
		result = result.filter((filePath) => !matchesAnyPattern(filePath, excludes, baseDir));
	}

	// Step 3: Force-include (add back from allPaths, overriding exclusions)
	if (forceIncludes.length > 0) {
		for (const filePath of allPaths) {
			if (!result.includes(filePath) && matchesAnyExactPattern(filePath, forceIncludes, baseDir)) {
				result.push(filePath);
			}
		}
	}

	// Step 4: Force-exclude (remove even if included or force-included)
	if (forceExcludes.length > 0) {
		result = result.filter((filePath) => !matchesAnyExactPattern(filePath, forceExcludes, baseDir));
	}

	return new Set(result);
}

function applyAutoloadDisabledPatterns(allPaths: string[], patterns: string[], baseDir: string): Map<string, boolean> {
	const result = new Map<string, boolean>();
	for (const pattern of patterns) {
		const target = isOverridePattern(pattern) ? pattern.slice(1) : pattern;
		const enabled = !pattern.startsWith("-") && !pattern.startsWith("!");
		const exact = pattern.startsWith("+") || pattern.startsWith("-");
		for (const filePath of allPaths) {
			if (
				exact ? matchesAnyExactPattern(filePath, [target], baseDir) : matchesAnyPattern(filePath, [target], baseDir)
			) {
				result.set(filePath, enabled);
			}
		}
	}
	return result;
}

interface ResourceScope {
	settings: Settings;
	baseDir: string;
}

export class ResourceAccumulator {
	readonly extensions: ResourceMap = new Map();
	readonly skills: ResourceMap = new Map();
	readonly prompts: ResourceMap = new Map();
	readonly themes: ResourceMap = new Map();
	private readonly pathKey: PathKey;
	private readonly resolvePathFromBase: ResolvePathFromBase;

	constructor(pathKey: PathKey, resolvePathFromBase: ResolvePathFromBase) {
		this.pathKey = pathKey;
		this.resolvePathFromBase = resolvePathFromBase;
	}

	// Built-ins are enabled unless excluded by user settings. Matching project overrides take precedence.
	addBuiltin(path: string, user: ResourceScope, project: ResourceScope): void {
		const overrides = (project.settings.extensions ?? []).filter(isOverridePattern);
		const projectEnabled = applyAutoloadDisabledPatterns([path], overrides, project.baseDir).get(path);
		this.addResource(
			this.extensions,
			path,
			{ source: "builtin", scope: projectEnabled === undefined ? "user" : "project", origin: "top-level" },
			projectEnabled ?? isEnabledByOverrides(path, user.settings.extensions ?? [], user.baseDir),
		);
	}

	addResource(map: ResourceMap, path: string, metadata: PathMetadata, enabled: boolean): void {
		if (path === "") {
			return;
		}
		if (!map.has(path)) {
			map.set(path, { metadata, enabled });
		}
	}

	collectLocalPackage(resolved: string, filter: PackageFilter | undefined, metadata: PathMetadata): void {
		if (!existsSync(resolved)) {
			return;
		}

		try {
			const stats = statSync(resolved);
			if (stats.isFile()) {
				this.addResource(
					this.extensions,
					resolved,
					{ ...metadata, baseDir: dirname(resolved), singleFilePackage: true },
					true,
				);
			} else if (stats.isDirectory()) {
				const manifest = readPackageManifest(join(resolved, "package.json"));
				const packageSource = localPackageSourceFromManifest(manifest);
				const fallback = this.collectPackageResources(
					resolved,
					filter,
					{ ...metadata, baseDir: resolved, packageRoot: resolved, packageSource },
					manifest?.pi ?? null,
				);
				if (fallback) {
					this.addResource(this.extensions, resolved, fallback, true);
				}
			}
		} catch {
			// Skip inaccessible local packages.
		}
	}

	collectPackageResources(
		packageRoot: string,
		filter: PackageFilter | undefined,
		source: PathMetadata,
		manifest = readPiManifest(join(packageRoot, "package.json")),
	): PathMetadata | undefined {
		const metadata: PathMetadata = { ...source, baseDir: packageRoot, packageRoot };
		const changelogPath = resolvePackageChangelogPath(packageRoot, manifest, this.pathKey);
		if (changelogPath !== undefined) {
			metadata.changelogPath = changelogPath;
		}
		if (filter) {
			this.collectFilteredResources(packageRoot, filter, metadata);
			return undefined;
		}
		if (manifest && hasManifestResourceFields(manifest)) {
			for (const resourceType of RESOURCE_TYPES) {
				this.addManifestEntries(manifest[resourceType], packageRoot, resourceType, this[resourceType], metadata);
			}
			return undefined;
		}

		let hasAnyDir = false;
		for (const resourceType of RESOURCE_TYPES) {
			if (this.collectConventionDir(packageRoot, resourceType, metadata)) {
				hasAnyDir = true;
			}
		}
		// A local directory with no declared or conventional resources can itself be an extension.
		return hasAnyDir ? undefined : metadata;
	}

	private collectFilteredResources(packageRoot: string, filter: PackageFilter, metadata: PathMetadata): void {
		for (const resourceType of RESOURCE_TYPES) {
			const patterns = filter[resourceType];
			const target = this[resourceType];
			if (filter.autoload === false) {
				this.applyPackageDeltaFilter(packageRoot, patterns ?? [], resourceType, target, metadata);
			} else if (patterns !== undefined) {
				this.applyPackageFilter(packageRoot, patterns, resourceType, target, metadata);
			} else {
				this.collectDefaultResources(packageRoot, resourceType, target, metadata);
			}
		}
	}

	private collectDefaultResources(
		packageRoot: string,
		resourceType: ResourceType,
		target: ResourceMap,
		metadata: PathMetadata,
	): void {
		const manifest = readPiManifest(join(packageRoot, "package.json"));
		const entries = manifest?.[resourceType];
		if (entries) {
			this.addManifestEntries(entries, packageRoot, resourceType, target, metadata);
			return;
		}
		this.collectConventionDir(packageRoot, resourceType, metadata);
	}

	private collectConventionDir(packageRoot: string, resourceType: ResourceType, metadata: PathMetadata): boolean {
		const dir = join(packageRoot, resourceType);
		if (!existsSync(dir)) {
			return false;
		}
		for (const file of collectResourceFiles(dir, resourceType)) {
			this.addResource(this[resourceType], file, metadata, true);
		}
		return true;
	}

	private applyPackageFilter(
		packageRoot: string,
		userPatterns: string[],
		resourceType: ResourceType,
		target: ResourceMap,
		metadata: PathMetadata,
	): void {
		const allFiles = this.collectManifestFiles(packageRoot, resourceType);

		if (userPatterns.length === 0) {
			// Empty array explicitly disables all resources of this type
			for (const f of allFiles) {
				this.addResource(target, f, metadata, false);
			}
			return;
		}

		// Apply user patterns
		const enabledByUser = applyPatterns(allFiles, userPatterns, packageRoot);

		for (const f of allFiles) {
			const enabled = enabledByUser.has(f);
			this.addResource(target, f, metadata, enabled);
		}
	}

	private applyPackageDeltaFilter(
		packageRoot: string,
		userPatterns: string[],
		resourceType: ResourceType,
		target: ResourceMap,
		metadata: PathMetadata,
	): void {
		if (userPatterns.length === 0) {
			return;
		}

		const allFiles = this.collectManifestFiles(packageRoot, resourceType);
		const enabledByUser = applyAutoloadDisabledPatterns(allFiles, userPatterns, packageRoot);
		for (const [filePath, enabled] of enabledByUser) {
			this.addResource(target, filePath, metadata, enabled);
		}
	}

	private collectManifestFiles(packageRoot: string, resourceType: ResourceType): string[] {
		const manifest = readPiManifest(join(packageRoot, "package.json"));
		const entries = manifest?.[resourceType];
		if (entries && entries.length > 0) {
			const allFiles = collectFilesFromManifestEntries(entries, packageRoot, resourceType);
			const manifestPatterns = entries.filter(isOverridePattern);
			const enabledByManifest =
				manifestPatterns.length > 0 ? applyPatterns(allFiles, manifestPatterns, packageRoot) : new Set(allFiles);
			return Array.from(enabledByManifest);
		}

		const conventionDir = join(packageRoot, resourceType);
		return existsSync(conventionDir) ? collectResourceFiles(conventionDir, resourceType) : [];
	}

	private addManifestEntries(
		entries: string[] | undefined,
		root: string,
		resourceType: ResourceType,
		target: ResourceMap,
		metadata: PathMetadata,
	): void {
		if (!entries) {
			return;
		}

		const allFiles = collectFilesFromManifestEntries(entries, root, resourceType);
		const patterns = entries.filter(isOverridePattern);
		const enabledPaths = applyPatterns(allFiles, patterns, root);

		for (const f of allFiles) {
			if (enabledPaths.has(f)) {
				this.addResource(target, f, metadata, true);
			}
		}
	}

	addLocalEntries(user: ResourceScope, project: ResourceScope): void {
		for (const resourceType of RESOURCE_TYPES) {
			const target = this[resourceType];
			this.resolveLocalEntries(
				project.settings[resourceType] ?? [],
				resourceType,
				target,
				{
					source: "local",
					scope: "project",
					origin: "top-level",
				},
				project.baseDir,
			);
			this.resolveLocalEntries(
				user.settings[resourceType] ?? [],
				resourceType,
				target,
				{
					source: "local",
					scope: "user",
					origin: "top-level",
				},
				user.baseDir,
			);
		}
	}

	private resolveLocalEntries(
		entries: string[],
		resourceType: ResourceType,
		target: ResourceMap,
		metadata: PathMetadata,
		baseDir: string,
	): void {
		if (entries.length === 0) {
			return;
		}

		// Collect all files from plain entries (non-pattern entries)
		const { plain, patterns } = splitPatterns(entries);
		const resolvedPlain = plain.map((p) => this.resolvePathFromBase(p, baseDir));
		const allFiles = collectFilesFromPaths(resolvedPlain, resourceType);

		// Determine which files are enabled based on patterns
		const enabledPaths = applyPatterns(allFiles, patterns, baseDir);

		// Add all files with their enabled state
		for (const f of allFiles) {
			this.addResource(target, f, metadata, enabledPaths.has(f));
		}
	}

	addAutoDiscoveredResources(cwd: string, trusted: boolean, user: ResourceScope, project: ResourceScope): void {
		const userSkills = join(getHomeDir(), ".agents", "skills");
		if (trusted) {
			const projectSkills = collectAncestorAgentsSkillDirs(cwd).filter((dir) => !pathsEqual(dir, userSkills));
			this.addScopeResources("project", project, projectSkills);
		}
		this.addScopeResources("user", user, [userSkills]);
	}

	private addScopeResources(
		scope: SourceScope,
		{ settings, baseDir }: ResourceScope,
		agentsSkillDirs: string[],
	): void {
		const metadata: PathMetadata = { source: "auto", scope, origin: "top-level", baseDir };
		for (const type of RESOURCE_TYPES) {
			const overrides = settings[type] ?? [];
			const files = collectResourceFiles(join(baseDir, type), type, false);
			for (const path of files) {
				this.addResource(this[type], path, metadata, isEnabledByOverrides(path, overrides, baseDir));
			}
			if (type === "skills") {
				this.addAgentsSkills(agentsSkillDirs, metadata, overrides);
			}
		}
	}

	private addAgentsSkills(dirs: string[], metadata: PathMetadata, overrides: string[]): void {
		for (const dir of dirs) {
			const baseDir = dirname(dir);
			const agentsMetadata = { ...metadata, baseDir };
			for (const path of collectSkillEntries(dir, "agents")) {
				this.addResource(this.skills, path, agentsMetadata, isEnabledByOverrides(path, overrides, baseDir));
			}
		}
	}

	toResolvedPaths(): ResolvedPaths {
		const mapToResolved = (entries: ResourceMap): ResolvedResource[] => {
			const resolved = Array.from(entries.entries()).map(([path, { metadata, enabled }]) => ({
				path,
				enabled,
				metadata,
			}));
			resolved.sort((a, b) => resourcePrecedenceRank(a.metadata) - resourcePrecedenceRank(b.metadata));

			const seen = new Set<string>();
			return resolved.filter((entry) => {
				const pathKey = this.pathKey(entry.path);
				if (seen.has(pathKey)) {
					return false;
				}
				seen.add(pathKey);
				return true;
			});
		};

		return {
			extensions: mapToResolved(this.extensions),
			skills: mapToResolved(this.skills),
			prompts: mapToResolved(this.prompts),
			themes: mapToResolved(this.themes),
		};
	}
}

function collectFilesFromManifestEntries(entries: string[], root: string, resourceType: ResourceType): string[] {
	const resolvedRoot = resolve(root);
	const sourceEntries = entries.filter((entry) => !isOverridePattern(entry));
	const resolved = sourceEntries.flatMap((entry) => {
		if (!hasGlobPattern(entry)) {
			const candidate = resolve(resolvedRoot, entry);
			return isPathWithinRoot(resolvedRoot, candidate, true) ? [candidate] : [];
		}

		return expandPackageGlob(entry, resolvedRoot);
	});
	return collectFilesFromPaths(resolved, resourceType);
}

/** Glob entries discover visible paths; exact entries can target dot paths or symlinked trees. */
function expandPackageGlob(pattern: string, root: string): string[] {
	const resolvedRoot = resolve(root);
	return globSync(pattern, { cwd: resolvedRoot })
		.map((match) => resolve(resolvedRoot, match))
		.filter((path) => {
			if (!isPathWithinRoot(resolvedRoot, path, true)) {
				return false;
			}
			const rel = relative(resolvedRoot, path);
			return rel === "" || rel.split(sep).every((segment) => !segment.startsWith("."));
		})
		.sort();
}

function entryStats(entry: Dirent, path: string): Dirent | Stats | undefined {
	if (!entry.isSymbolicLink()) {
		return entry;
	}
	try {
		return statSync(path);
	} catch {
		return undefined;
	}
}

function* visibleEntries(dir: string, root: string, ig: IgnoreMatcher, entries: Dirent[]) {
	for (const entry of entries) {
		if (entry.name.startsWith(".") || entry.name === "node_modules") {
			continue;
		}

		const path = join(dir, entry.name);
		const stats = entryStats(entry, path);
		if (!stats) {
			continue;
		}
		const rel = toPosixPath(relative(root, path));
		if (!ig.ignores(stats.isDirectory() ? `${rel}/` : rel)) {
			yield { path, name: entry.name, stats };
		}
	}
}

function collectFiles(dir: string, pattern: RegExp, recursive: boolean, ig = ignore(), root = dir): string[] {
	const files: string[] = [];
	if (!existsSync(dir)) {
		return files;
	}
	addIgnoreRules(ig, dir, root);
	try {
		const entries = readdirSync(dir, { withFileTypes: true });
		for (const { path, name, stats } of visibleEntries(dir, root, ig, entries)) {
			if (recursive && stats.isDirectory()) {
				files.push(...collectFiles(path, pattern, true, ig, root));
			} else if (stats.isFile() && pattern.test(name)) {
				files.push(path);
			}
		}
	} catch {
		// Keep files discovered before the read failed.
	}
	return files;
}

type SkillDiscoveryMode = "pi" | "agents";

function findSkillFile(entries: Dirent[], dir: string, root: string, ig: IgnoreMatcher): string | undefined {
	const skill = entries.find((entry) => entry.name === "SKILL.md");
	if (!skill) {
		return undefined;
	}
	const path = join(dir, skill.name);
	return entryStats(skill, path)?.isFile() === true && !ig.ignores(toPosixPath(relative(root, path)))
		? path
		: undefined;
}

function collectSkillEntries(dir: string, mode: SkillDiscoveryMode): string[] {
	return collectSkills(dir, mode, ignore(), dir);
}

function collectSkills(dir: string, mode: SkillDiscoveryMode, ig: IgnoreMatcher, root: string): string[] {
	const files: string[] = [];
	if (!existsSync(dir)) {
		return files;
	}
	addIgnoreRules(ig, dir, root);
	try {
		const entries = readdirSync(dir, { withFileTypes: true });
		// A skill's own SKILL.md takes precedence over loose files and nested skills.
		const skill = findSkillFile(entries, dir, root, ig);
		if (skill !== undefined) {
			return [skill];
		}

		const includeLooseFiles = mode === "pi" ? dir === root : dir !== root;
		for (const { path, name, stats } of visibleEntries(dir, root, ig, entries)) {
			if (stats.isDirectory()) {
				files.push(...collectSkills(path, mode, ig, root));
			} else if (includeLooseFiles && stats.isFile() && name.endsWith(".md")) {
				files.push(path);
			}
		}
	} catch {
		// Keep skills discovered before the read failed.
	}
	return files;
}

function findGitRepoRoot(startDir: string): string | null {
	let dir = resolve(startDir);
	while (true) {
		if (existsSync(join(dir, ".git"))) {
			return dir;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			return null;
		}
		dir = parent;
	}
}

function collectAncestorAgentsSkillDirs(startDir: string): string[] {
	const skillDirs: string[] = [];
	const resolvedStartDir = resolve(startDir);
	const gitRepoRoot = findGitRepoRoot(resolvedStartDir);

	let dir = resolvedStartDir;
	while (true) {
		skillDirs.push(join(dir, ".agents", "skills"));
		if (dir === gitRepoRoot) {
			break;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			break;
		}
		dir = parent;
	}

	return skillDirs;
}

function resolveExtensionEntries(dir: string): string[] {
	const resolvedDir = resolve(dir);
	const packageJsonPath = join(resolvedDir, "package.json");
	if (existsSync(packageJsonPath)) {
		const manifest = readPiManifest(packageJsonPath);
		const entries = (manifest?.extensions ?? [])
			.map((path) => resolve(resolvedDir, path))
			.filter((path) => isPathWithinRoot(resolvedDir, path, true) && existsSync(path));
		if (entries.length > 0) {
			return entries;
		}
	}

	const indexTs = join(dir, "index.ts");
	const indexJs = join(dir, "index.js");
	if (existsSync(indexTs)) {
		return [indexTs];
	}
	if (existsSync(indexJs)) {
		return [indexJs];
	}

	return [];
}

function collectAutoExtensionEntries(dir: string): string[] {
	const files: string[] = [];
	if (!existsSync(dir)) {
		return files;
	}
	const rootEntries = resolveExtensionEntries(dir);
	if (rootEntries.length > 0) {
		return rootEntries;
	}

	const ig = ignore();
	addIgnoreRules(ig, dir, dir);
	try {
		const entries = readdirSync(dir, { withFileTypes: true });
		for (const { path, name, stats } of visibleEntries(dir, dir, ig, entries)) {
			if (stats.isFile() && (name.endsWith(".ts") || name.endsWith(".js"))) {
				files.push(path);
			} else if (stats.isDirectory()) {
				files.push(...resolveExtensionEntries(path));
			}
		}
	} catch {
		// Keep extensions discovered before the read failed.
	}
	return files;
}

/** Top-level prompts and themes are shallow; package and explicit directory entries recurse. */
function collectResourceFiles(dir: string, resourceType: ResourceType, recursive = true): string[] {
	if (resourceType === "skills") {
		return collectSkillEntries(dir, "pi");
	}
	if (resourceType === "extensions") {
		return collectAutoExtensionEntries(dir);
	}

	return collectFiles(dir, resourceType === "prompts" ? /\.md$/ : /\.json$/, recursive);
}

function collectFilesFromPaths(paths: string[], resourceType: ResourceType): string[] {
	const files: string[] = [];
	for (const p of paths) {
		if (!existsSync(p)) {
			continue;
		}

		try {
			const stats = statSync(p);
			if (stats.isFile()) {
				files.push(p);
			} else if (stats.isDirectory()) {
				files.push(...collectResourceFiles(p, resourceType));
			}
		} catch {
			// Ignore errors
		}
	}
	return files;
}
