import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { satisfies, valid, validRange } from "semver";
import { CONFIG_DIR_NAME } from "../config.ts";
import { spawnProcessSync } from "../utils/child-process.ts";
import { isOfflineModeEnabled } from "../utils/env-flags.ts";
import { type GitSource, parseGitUrl } from "../utils/git.ts";
import { getPathComparisonKey, isLocalPath, resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { loadPackageManager } from "./package-manager.lazy.ts";
import {
	getHomeDir,
	type PackageInstallFailure,
	type PathMetadata,
	type ResolvedPaths,
	ResourceAccumulator,
	type SourceScope,
} from "./package-resolver-resources.ts";
import { getLocalPackageSourceForFile } from "./pi-manifest.ts";
import type { PackageSource, SettingsManager } from "./settings-manager.ts";
import { BUILTIN_PATH_PREFIX, isSyntheticPath, ResourcePathCache } from "./source-info.ts";

export type {
	PackageInstallFailure,
	PathMetadata,
	ResolvedPaths,
	ResolvedResource,
	SourceScope,
} from "./package-resolver-resources.ts";

export function getEnv(): NodeJS.ProcessEnv {
	if (process.platform !== "linux" || Object.keys(process.env).length > 0) {
		return process.env;
	}
	try {
		const data = readFileSync("/proc/self/environ", "utf-8");
		const env: NodeJS.ProcessEnv = {};
		for (const entry of data.split("\0")) {
			const idx = entry.indexOf("=");
			if (idx > 0) {
				env[entry.slice(0, idx)] = entry.slice(idx + 1);
			}
		}
		return env;
	} catch {
		return process.env;
	}
}

function nonEmpty(value: string | undefined): value is string {
	return value !== undefined && value !== "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type MissingSourceAction = "install" | "skip" | "error";

export interface ProgressEvent {
	/**
	 * `start` is followed by exactly one `complete` or `error` for the same source.
	 * `progress` carries an intermediate message or warning.
	 * `result` reports an outcome outside that pairing, e.g. one changed package
	 * after update(): `npm:foo 1.2.0 -> 1.3.0`.
	 */
	type: "start" | "progress" | "complete" | "error" | "result";
	action: "install" | "remove" | "update" | "clone" | "pull";
	source: string;
	message?: string;
}

export type ProgressCallback = (event: ProgressEvent) => void;

export interface PackageUpdate {
	source: string;
	displayName: string;
	type: "npm" | "git";
	scope: Exclude<SourceScope, "temporary">;
}

export interface ConfiguredPackage {
	source: string;
	scope: "user" | "project";
	filtered: boolean;
	installedPath?: string;
}

export interface UnlistedPackage {
	/** Source specifier accepted by `pi remove`, when the directory maps to a valid package source. */
	source?: string;
	scope: "user" | "project";
	type: "npm" | "git";
	installedPath: string;
}

export interface PackageManager {
	resolve: (onMissing?: (source: string) => Promise<MissingSourceAction>) => Promise<ResolvedPaths>;
	install: (source: string, options?: { local?: boolean }) => Promise<void>;
	installAndPersist: (source: string, options?: { local?: boolean }) => Promise<void>;
	remove: (source: string, options?: { local?: boolean }) => Promise<void>;
	removeAndPersist: (source: string, options?: { local?: boolean }) => Promise<boolean>;
	update: (source?: string | readonly string[]) => Promise<void>;
	listConfiguredPackages: () => ConfiguredPackage[];
	listUnlistedPackages: () => UnlistedPackage[];
	resolveExtensionSources: (
		sources: string[],
		options?: { local?: boolean; temporary?: boolean },
	) => Promise<ResolvedPaths>;
	addSourceToSettings: (source: string, options?: { local?: boolean }) => boolean;
	removeSourceFromSettings: (source: string, options?: { local?: boolean }) => boolean;
	setProgressCallback: (callback: ProgressCallback | undefined) => void;
	getInstalledPath: (source: string, scope: "user" | "project") => string | undefined;
}

/**
 * Where git and npm output goes while packages are installed, updated or refreshed.
 *
 * - `inherit`: the terminal, live (`pi install`, `pi update`).
 * - `capture`: nothing is written to the terminal and git and ssh never prompt, for hosts that draw on it
 *   (the interactive TUI). A failure carries the end of the output.
 */
export type PackageCommandOutput = "inherit" | "capture";

interface PackageManagerOptions {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
	/** Default `inherit`. */
	commandOutput?: PackageCommandOutput;
	/** Names of built-in extensions, resolved as `builtin:<name>` extension resources. */
	builtinExtensions?: string[];
}

export type NpmSource = {
	type: "npm";
	spec: string;
	name: string;
	version?: string;
	range?: string;
	pinned: boolean;
};

type LocalSource = {
	type: "local";
	path: string;
};

export type ParsedSource = NpmSource | GitSource | LocalSource;

export function parsePackageSource(source: string): ParsedSource {
	if (source.startsWith("npm:")) {
		const spec = source.slice("npm:".length).trim();
		const { name, version } = parseNpmSpec(spec);
		return {
			type: "npm",
			spec,
			name,
			version,
			range: nonEmpty(version) ? (validRange(version) ?? undefined) : undefined,
			pinned: valid(version ?? "") !== null,
		};
	}

	if (isLocalPath(source)) {
		return { type: "local", path: source };
	}

	// Try parsing as git URL
	const gitParsed = parseGitUrl(source);
	if (gitParsed) {
		return gitParsed;
	}

	return { type: "local", path: source };
}

const NPM_PACKAGE_NAME_PATTERN = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._~-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._~-]*$/;

function parseNpmSpec(spec: string): { name: string; version?: string } {
	const match = spec.match(/^(@?[^@]+)(?:@(.+))?$/);
	if (!match) {
		throw new Error(`Invalid npm package spec: "${spec}"`);
	}
	const name = match[1];
	const version = match[2];
	if (name.length > 214 || !NPM_PACKAGE_NAME_PATTERN.test(name)) {
		throw new Error(`Invalid npm package name: "${name}"`);
	}
	return { name, version };
}

/** Identify a package without its version or ref. Resolve local paths against their settings scope when provided. */
export function getPackageIdentity(source: string, resolveLocalPath?: (path: string) => string): string {
	const parsed = parsePackageSource(source);
	if (parsed.type === "npm") {
		return `npm:${parsed.name}`;
	}
	if (parsed.type === "git") {
		return `git:${parsed.host}/${parsed.path}`;
	}
	const path =
		resolveLocalPath?.(parsed.path) ?? resolvePath(parsed.path, undefined, { homeDir: getHomeDir(), trim: true });
	return `local:${getPathComparisonKey(path)}`;
}

export function getExtensionTempFolder(agentDir: string): string {
	const tempFolder = join(agentDir, "tmp", "extensions");
	mkdirSync(tempFolder, { recursive: true, mode: 0o700 });
	chmodSync(tempFolder, 0o700);
	return tempFolder;
}

/**
 * The file that exists next to the git package checkout `targetDir` while an update of it is incomplete:
 * from before its commit moves until its untracked files are cleaned and its dependencies are installed.
 */
export function getGitUpdateMarkerPath(targetDir: string): string {
	return join(dirname(targetDir), `.${basename(targetDir)}.pi-update-incomplete`);
}

function resolvedPaths(accumulator: ResourceAccumulator, installFailures: PackageInstallFailure[]): ResolvedPaths {
	const paths = accumulator.toResolvedPaths();
	for (const resource of paths.extensions) {
		const { path, metadata } = resource;
		if (nonEmpty(metadata.packageRoot) || isSyntheticPath(path)) {
			continue;
		}
		// File paths and auto-discovered entries have no configured package root.
		const packageSource = getLocalPackageSourceForFile(path);
		if (nonEmpty(packageSource)) {
			resource.metadata = { ...metadata, packageSource };
		}
	}
	return { ...paths, installFailures };
}

export class PackageResolver {
	protected cwd: string;
	private readonly agentDir: string;
	protected settingsManager: SettingsManager;
	private readonly builtinExtensions: string[];
	private globalNpmRoot: string | undefined;
	private globalNpmRootCommandKey: string | undefined;
	private progressCallback: ProgressCallback | undefined;
	protected commandOutput: PackageCommandOutput;

	constructor(options: PackageManagerOptions) {
		this.cwd = resolvePath(options.cwd);
		this.agentDir = resolvePath(options.agentDir);
		this.settingsManager = options.settingsManager;
		this.builtinExtensions = options.builtinExtensions ?? [];
		this.commandOutput = options.commandOutput ?? "inherit";
	}

	setProgressCallback(callback: ProgressCallback | undefined): void {
		this.progressCallback = callback;
	}

	getInstalledPath(source: string, scope: "user" | "project"): string | undefined {
		const parsed = parsePackageSource(source);
		if (parsed.type === "npm") {
			const path = this.getNpmInstallPath(parsed, scope);
			return existsSync(path) ? path : undefined;
		}
		if (parsed.type === "git") {
			const path = this.getGitInstallPath(parsed, scope);
			return existsSync(path) ? path : undefined;
		}

		const baseDir = this.getBaseDirForScope(scope);
		const path = this.resolvePathFromBase(parsed.path, baseDir);
		return existsSync(path) ? path : undefined;
	}

	protected emitProgress(event: ProgressEvent): void {
		this.progressCallback?.(event);
	}

	protected async withProgress(
		action: ProgressEvent["action"],
		source: string,
		message: string,
		operation: () => Promise<void>,
	): Promise<void> {
		this.emitProgress({ type: "start", action, source, message });
		try {
			await operation();
			this.emitProgress({ type: "complete", action, source });
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			this.emitProgress({ type: "error", action, source, message: errorMessage });
			throw error;
		}
	}

	private createAccumulator(paths: ResourcePathCache): ResourceAccumulator {
		return new ResourceAccumulator(
			(path) => paths.key(path),
			(path, baseDir) => this.resolvePathFromBase(path, baseDir),
		);
	}

	async resolve(
		onMissing?: (source: string) => Promise<MissingSourceAction>,
		paths = new ResourcePathCache(),
	): Promise<ResolvedPaths> {
		const accumulator = this.createAccumulator(paths);
		const { global: globalSettings, project: projectSettings } = this.settingsManager.getResourceSettings();

		// Collect all packages with scope (project first so cwd resources win collisions)
		const allPackages: Array<{ pkg: PackageSource; scope: SourceScope }> = [];
		for (const pkg of projectSettings.packages ?? []) {
			allPackages.push({ pkg, scope: "project" });
		}
		for (const pkg of globalSettings.packages ?? []) {
			allPackages.push({ pkg, scope: "user" });
		}

		// Dedupe: project scope wins over global for same package identity
		const packageSources = this.dedupePackages(allPackages);
		const installFailures = await this.resolvePackageSources(packageSources, accumulator, onMissing);

		const user = { settings: globalSettings, baseDir: this.agentDir };
		const project = { settings: projectSettings, baseDir: join(this.cwd, CONFIG_DIR_NAME) };
		accumulator.addLocalEntries(user, project);
		accumulator.addAutoDiscoveredResources(this.cwd, this.settingsManager.isProjectTrusted(), user, project);

		for (const name of this.builtinExtensions) {
			accumulator.addBuiltin(`${BUILTIN_PATH_PREFIX}${name}`, user, project);
		}

		return resolvedPaths(accumulator, installFailures);
	}

	async resolveExtensionSources(
		sources: string[],
		options?: { local?: boolean; temporary?: boolean },
		paths = new ResourcePathCache(),
	): Promise<ResolvedPaths> {
		const accumulator = this.createAccumulator(paths);

		let scope: SourceScope = options?.local === true ? "project" : "user";
		if (options?.temporary === true) {
			scope = "temporary";
		}
		// `-e builtin:<name>` loads a built-in extension; the resource loader reports unknown names.
		for (const source of sources.filter((entry) => entry.startsWith(BUILTIN_PATH_PREFIX))) {
			accumulator.addResource(
				accumulator.extensions,
				source,
				{ source: "builtin", scope, origin: "top-level" },
				true,
			);
		}
		const packageSources = sources
			.filter((source) => !source.startsWith(BUILTIN_PATH_PREFIX))
			.map((source) => ({ pkg: source, scope }));
		const installFailures = await this.resolvePackageSources(packageSources, accumulator);

		return resolvedPaths(accumulator, installFailures);
	}

	// Installed packages need only discovery. Load mutation support for a missing package or a
	// temporary source that needs refreshing, with exactly the same trust and progress policy.
	private async loadInstaller(): Promise<PackageResolver> {
		const { DefaultPackageManager } = await loadPackageManager();
		const manager = new DefaultPackageManager({
			cwd: this.cwd,
			agentDir: this.agentDir,
			settingsManager: this.settingsManager,
			commandOutput: this.commandOutput,
		});
		manager.setProgressCallback(this.progressCallback);
		return manager;
	}

	protected async installParsedSource(parsed: ParsedSource, scope: SourceScope): Promise<void> {
		return (await this.loadInstaller()).installParsedSource(parsed, scope);
	}

	protected async refreshTemporarySource(parsed: GitSource | NpmSource, source: string, path: string): Promise<void> {
		return (await this.loadInstaller()).refreshTemporarySource(parsed, source, path);
	}

	private async resolvePackageSources(
		sources: Array<{ pkg: PackageSource; scope: SourceScope }>,
		accumulator: ResourceAccumulator,
		onMissing?: (source: string) => Promise<MissingSourceAction>,
	): Promise<PackageInstallFailure[]> {
		const installFailures: PackageInstallFailure[] = [];
		for (const { pkg, scope } of sources) {
			const sourceStr = this.getPackageSourceString(pkg);
			const filter = typeof pkg === "object" ? pkg : undefined;
			const deltaBase = this.findAutoloadDeltaBase(pkg, scope, sources);
			const resolvedSource = deltaBase?.source ?? sourceStr;
			const resolvedScope = deltaBase?.scope ?? scope;
			const parsed = parsePackageSource(resolvedSource);
			const metadata: PathMetadata = { source: sourceStr, scope, origin: "package" };

			if (parsed.type === "local") {
				const baseDir = this.getBaseDirForScope(resolvedScope);
				accumulator.collectLocalPackage(this.resolvePathFromBase(parsed.path, baseDir), filter, metadata);
				continue;
			}

			const installMissing = async (): Promise<boolean> => {
				if (isOfflineModeEnabled()) {
					return false;
				}
				if (onMissing) {
					const action = await onMissing(resolvedSource);
					if (action === "skip") {
						return false;
					}
					if (action === "error") {
						throw new Error(`Missing source: ${resolvedSource}`);
					}
				}
				// A source that cannot be installed (no network, missing package, failing git prepare step)
				// must not abort startup. Skip its resources, like offline mode does, and report the failure.
				try {
					await this.withProgress("install", resolvedSource, `Installing ${resolvedSource}...`, () =>
						this.installParsedSource(parsed, resolvedScope),
					);
					return true;
				} catch (error) {
					installFailures.push({
						source: resolvedSource,
						scope: resolvedScope,
						message: error instanceof Error ? error.message : String(error),
					});
					return false;
				}
			};

			const installedPath =
				parsed.type === "npm"
					? await this.resolveInstalledNpm(parsed, resolvedSource, resolvedScope, installMissing)
					: await this.resolveInstalledGit(parsed, resolvedSource, resolvedScope, installMissing);
			if (installedPath !== undefined) {
				accumulator.collectPackageResources(installedPath, filter, metadata);
			}
		}
		return installFailures;
	}

	private async resolveInstalledNpm(
		parsed: NpmSource,
		source: string,
		scope: SourceScope,
		installMissing: () => Promise<boolean>,
	): Promise<string | undefined> {
		const path = this.getNpmInstallPath(parsed, scope);
		if (!existsSync(path) || !(await this.installedNpmMatchesConfiguredVersion(parsed, path))) {
			return (await installMissing()) ? this.getNpmInstallPath(parsed, scope) : undefined;
		}
		if (scope === "temporary" && !parsed.pinned && !isOfflineModeEnabled()) {
			await this.refreshTemporarySource(parsed, source, path);
		}
		return path;
	}

	private async resolveInstalledGit(
		parsed: GitSource,
		source: string,
		scope: SourceScope,
		installMissing: () => Promise<boolean>,
	): Promise<string | undefined> {
		const path = this.getGitInstallPath(parsed, scope);
		if (!existsSync(path)) {
			return (await installMissing()) ? path : undefined;
		}
		if (scope === "temporary" && !isOfflineModeEnabled()) {
			await this.refreshTemporarySource(parsed, source, path);
		}
		return path;
	}

	protected findAutoloadDeltaBase(
		pkg: PackageSource,
		scope: SourceScope,
		sources: Array<{ pkg: PackageSource; scope: SourceScope }>,
	): { source: string; scope: SourceScope } | undefined {
		if (scope !== "project" || typeof pkg !== "object" || pkg.autoload !== false) {
			return undefined;
		}
		const identity = this.getPackageIdentity(pkg.source, scope);
		const userEntry = sources.find(
			(entry) =>
				entry.scope === "user" &&
				this.getPackageIdentity(this.getPackageSourceString(entry.pkg), "user") === identity,
		);
		return userEntry ? { source: this.getPackageSourceString(userEntry.pkg), scope: "user" } : undefined;
	}

	protected getPackageSourceString(pkg: PackageSource): string {
		return typeof pkg === "string" ? pkg : pkg.source;
	}

	private async installedNpmMatchesConfiguredVersion(source: NpmSource, installedPath: string): Promise<boolean> {
		const installedVersion = this.getInstalledNpmVersion(installedPath);
		if (!nonEmpty(installedVersion)) {
			return false;
		}
		return nonEmpty(source.range) ? satisfies(installedVersion, source.range) : true;
	}

	protected getInstalledNpmVersion(installedPath: string): string | undefined {
		const packageJsonPath = join(installedPath, "package.json");
		if (!existsSync(packageJsonPath)) {
			return undefined;
		}
		try {
			const content = readFileSync(packageJsonPath, "utf-8");

			const pkg: unknown = JSON.parse(stripBom(content));
			return isRecord(pkg) && typeof pkg.version === "string" ? pkg.version : undefined;
		} catch {
			return undefined;
		}
	}

	protected getPackageIdentity(source: string, scope?: SourceScope): string {
		return getPackageIdentity(source, (path) =>
			scope !== undefined ? this.resolvePathFromBase(path, this.getBaseDirForScope(scope)) : this.resolvePath(path),
		);
	}

	/**
	 * Dedupe packages: if same package identity appears in both global and project,
	 * keep only the project one (project wins). A project entry with autoload=false
	 * is a delta over the global entry, so both are kept (delta first).
	 */
	protected dedupePackages(
		packages: Array<{ pkg: PackageSource; scope: SourceScope }>,
	): Array<{ pkg: PackageSource; scope: SourceScope }> {
		const result: Array<{ pkg: PackageSource; scope: SourceScope }> = [];
		const seen = new Map<string, number>();
		for (const entry of packages) {
			const identity = this.getPackageIdentity(this.getPackageSourceString(entry.pkg), entry.scope);
			const index = seen.get(identity);
			if (index === undefined) {
				seen.set(identity, result.length);
				result.push(entry);
				continue;
			}
			const existing = result[index];
			if (existing.scope === "project" && entry.scope === "user") {
				if (typeof existing.pkg === "object" && existing.pkg.autoload === false) {
					result.push(entry);
				}
			} else if (entry.scope === "project") {
				result[index] = entry;
			}
		}
		return result;
	}

	protected assertProjectTrustedForScope(scope: SourceScope): void {
		if (scope === "project" && !this.settingsManager.isProjectTrusted()) {
			throw new Error("Project is not trusted; refusing to access project package storage");
		}
	}

	protected getNpmCommand(): { command: string; args: string[] } {
		const configuredCommand = this.settingsManager.getNpmCommand();
		if (!configuredCommand || configuredCommand.length === 0) {
			return { command: "npm", args: [] };
		}
		const command = configuredCommand.at(0);
		if (!nonEmpty(command)) {
			throw new Error("Invalid npmCommand: first array entry must be a non-empty command");
		}
		return { command, args: configuredCommand.slice(1) };
	}

	protected getPackageManagerName(): string {
		const npmCommand = this.getNpmCommand();
		const normalizeCommandName = (command: string): string => basename(command).replace(/\.(cmd|exe)$/i, "");
		const supportedPackageManagers = new Set(["npm", "pnpm", "bun"]);
		const directCommand = normalizeCommandName(npmCommand.command);
		const separatorIndex = npmCommand.args.lastIndexOf("--");
		if (separatorIndex >= 0) {
			const wrappedCommand = npmCommand.args.at(separatorIndex + 1);
			return nonEmpty(wrappedCommand) ? normalizeCommandName(wrappedCommand) : directCommand;
		}
		if (supportedPackageManagers.has(directCommand)) {
			return directCommand;
		}

		const wrappedPackageManagers = [
			...new Set(
				npmCommand.args.map(normalizeCommandName).filter((command) => supportedPackageManagers.has(command)),
			),
		];
		if (wrappedPackageManagers.length > 1) {
			throw new Error(`Ambiguous npmCommand package managers: ${wrappedPackageManagers.join(", ")}`);
		}
		return wrappedPackageManagers[0] ?? directCommand;
	}

	private runNpmCommandSync(args: string[]): string {
		const npmCommand = this.getNpmCommand();
		return this.runCommandSync(npmCommand.command, [...npmCommand.args, ...args]);
	}

	protected getNpmInstallRoot(scope: SourceScope, temporary: boolean): string {
		if (temporary) {
			return this.getTemporaryDir("npm");
		}
		if (scope === "project") {
			this.assertProjectTrustedForScope(scope);
			return join(this.cwd, CONFIG_DIR_NAME, "npm");
		}
		return join(this.agentDir, "npm");
	}

	private getGlobalNpmRoot(): string {
		const npmCommand = this.getNpmCommand();
		const commandKey = [npmCommand.command, ...npmCommand.args].join("\0");
		if (nonEmpty(this.globalNpmRoot) && this.globalNpmRootCommandKey === commandKey) {
			return this.globalNpmRoot;
		}
		if (this.getPackageManagerName() === "bun") {
			const binDir = this.runNpmCommandSync(["pm", "bin", "-g"]).trim();
			this.globalNpmRoot = join(dirname(binDir), "install", "global", "node_modules");
		} else {
			this.globalNpmRoot = this.runNpmCommandSync(["root", "-g"]).trim();
		}
		this.globalNpmRootCommandKey = commandKey;
		return this.globalNpmRoot;
	}

	private getPnpmGlobalPackagePath(packageName: string): string | undefined {
		if (this.getPackageManagerName() !== "pnpm") {
			return undefined;
		}

		const output = this.runNpmCommandSync(["list", "-g", "--depth", "0", "--json"]);

		const entries: unknown = JSON.parse(output);
		if (!Array.isArray(entries)) {
			throw new Error("Expected a list of global pnpm packages");
		}
		for (const entry of entries) {
			if (!isRecord(entry) || !isRecord(entry.dependencies)) {
				continue;
			}
			if (!Object.hasOwn(entry.dependencies, packageName)) {
				continue;
			}
			const dependency = entry.dependencies[packageName];
			if (isRecord(dependency) && typeof dependency.path === "string" && dependency.path !== "") {
				return dependency.path;
			}
		}
		return undefined;
	}

	private resolveManagedNpmPath(nodeModulesRoot: string, packageName: string): string {
		const resolvedRoot = resolve(nodeModulesRoot);
		const resolvedPath = this.resolveManagedPath(resolvedRoot, packageName);
		if (resolvedPath === resolvedRoot) {
			throw new Error(`Refusing to use package install root as package path: ${resolvedPath}`);
		}
		return resolvedPath;
	}

	protected getManagedNpmInstallPath(source: NpmSource, scope: SourceScope): string {
		if (scope === "temporary") {
			return this.resolveManagedNpmPath(join(this.getTemporaryDir("npm"), "node_modules"), source.name);
		}
		if (scope === "project") {
			this.assertProjectTrustedForScope(scope);
			return this.resolveManagedNpmPath(join(this.cwd, CONFIG_DIR_NAME, "npm", "node_modules"), source.name);
		}
		return this.resolveManagedNpmPath(join(this.agentDir, "npm", "node_modules"), source.name);
	}

	private getLegacyGlobalNpmInstallPath(source: NpmSource): string | undefined {
		try {
			return (
				this.getPnpmGlobalPackagePath(source.name) ??
				this.resolveManagedNpmPath(this.getGlobalNpmRoot(), source.name)
			);
		} catch {
			return undefined;
		}
	}

	protected getNpmInstallPath(source: NpmSource, scope: SourceScope): string {
		const managedPath = this.getManagedNpmInstallPath(source, scope);
		if (scope !== "user" || existsSync(managedPath)) {
			return managedPath;
		}
		const legacyPath = this.getLegacyGlobalNpmInstallPath(source);
		return nonEmpty(legacyPath) && existsSync(legacyPath) ? legacyPath : managedPath;
	}

	protected getGitInstallPath(source: GitSource, scope: SourceScope): string {
		if (scope === "temporary") {
			// Include the ref in the hash so each pinned ref gets its own checkout.
			return this.getTemporaryDir(`git-${source.host}`, source.path, source.ref);
		}
		const installRoot = this.getGitInstallRoot(scope);
		if (!nonEmpty(installRoot)) {
			throw new Error("Missing git install root");
		}
		return this.resolveManagedPath(installRoot, source.host, source.path);
	}

	protected getGitInstallRoot(scope: SourceScope): string | undefined {
		if (scope === "temporary") {
			return undefined;
		}
		if (scope === "project") {
			this.assertProjectTrustedForScope(scope);
			return join(this.cwd, CONFIG_DIR_NAME, "git");
		}
		return join(this.agentDir, "git");
	}

	private getTemporaryDir(prefix: string, suffix?: string, ref?: string): string {
		const root = this.resolveManagedPath(getExtensionTempFolder(this.agentDir), prefix);
		const hash = createHash("sha256")
			.update(`${prefix}-${suffix ?? ""}${nonEmpty(ref) ? `@${ref}` : ""}`)
			.digest("hex")
			.slice(0, 8);
		return this.resolveManagedPath(root, hash, suffix ?? "");
	}

	protected resolveManagedPath(root: string, ...parts: string[]): string {
		const resolvedRoot = resolve(root);
		const resolvedPath = resolve(resolvedRoot, ...parts);
		if (resolvedPath !== resolvedRoot && !resolvedPath.startsWith(`${resolvedRoot}${sep}`)) {
			throw new Error(`Refusing to use path outside package install root: ${resolvedPath}`);
		}
		return resolvedPath;
	}

	protected getBaseDirForScope(scope: SourceScope): string {
		if (scope === "project") {
			this.assertProjectTrustedForScope(scope);
			return join(this.cwd, CONFIG_DIR_NAME);
		}
		if (scope === "user") {
			return this.agentDir;
		}
		return this.cwd;
	}

	protected resolvePath(input: string): string {
		return resolvePath(input, this.cwd, { homeDir: getHomeDir(), trim: true });
	}

	private resolvePathFromBase(input: string, baseDir: string): string {
		return resolvePath(input, baseDir, { homeDir: getHomeDir(), trim: true });
	}

	private runCommandSync(command: string, args: string[]): string {
		const env = getEnv();
		const result = spawnProcessSync(command, args, {
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf-8",
			env,
		});
		if (result.error || result.status !== 0) {
			const message = result.error?.message;
			const details = nonEmpty(message) ? message : result.stderr;
			throw new Error(`Failed to run ${command} ${args.join(" ")}: ${details === "" ? result.stdout : details}`);
		}
		return (result.stdout === "" ? result.stderr : result.stdout).trim();
	}
}
