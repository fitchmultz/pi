import type { ChildProcess, ChildProcessByStdio } from "node:child_process";
import {
	type Dirent,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import lockfile from "proper-lockfile";
import { gt, maxSatisfying, rcompare } from "semver";
import { spawnProcess, waitForChildProcess } from "../utils/child-process.ts";
import { isOfflineModeEnabled } from "../utils/env-flags.ts";
import type { GitSource } from "../utils/git.ts";
import {
	gitCheckoutOwnersToPrune,
	isGitGenerationEntry,
	latestPreviousGitCheckout,
	ownedGitCheckouts,
	pruneGitCheckouts,
	selectedGitCheckout,
	stageGitCheckout,
	supportsGitExchange,
} from "../utils/git-checkout.ts";
import { getPathComparisonKey, markPathIgnoredByCloudSync, pathsEqual } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { UPDATE_LOCK_RETRIES } from "../utils/update-lock.ts";
import { isStdoutTakenOver } from "./output-guard.ts";
import {
	type ConfiguredPackage,
	getEnv,
	getGitUpdateMarkerPath,
	type NpmSource,
	type PackageManager,
	PackageResolver,
	type PackageUpdate,
	type ParsedSource,
	parsePackageSource,
	type SourceScope,
	type UnlistedPackage,
} from "./package-resolver.ts";
import { toPosixPath } from "./resource-ignore.ts";
import type { PackageSource } from "./settings-manager.ts";

export * from "./package-resolver.ts";

const NETWORK_TIMEOUT_MS = 10000;

/** Head and tail of a captured command's output kept for its error message. */
const CAPTURED_OUTPUT_HEAD_CHARS = 4000;
const CAPTURED_OUTPUT_TAIL_CHARS = 8000;

/** Output of git, or of ssh run by git, that failed because it could not ask for credentials. */
const GIT_PROMPT_FAILURE =
	/terminal prompts disabled|could not read (Username|Password)|Permission denied \(publickey|Host key verification failed|passphrase/i;

const GIT_PACKAGE_LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "bun.lock", "bun.lockb"] as const;

/** Output of npm/pnpm/bun when a locked install rejects an out-of-sync lockfile. */
const LOCKFILE_MISMATCH_ERROR =
	/`npm ci` can only install packages when your package\.json and package-lock\.json(?: or npm-shrinkwrap\.json)? are in sync|ERR_PNPM_OUTDATED_LOCKFILE|Cannot install with "frozen-lockfile"|lockfile had changes, but lockfile is frozen/i;

const GIT_CREDENTIALS_HINT =
	"git cannot ask for a password or passphrase while pi runs. Set up a git credential helper or an ssh agent, or install the package once from the shell with `pi install <source>`.";

/** Make git and ssh fail instead of prompting on the terminal, which a captured command cannot answer. */
function getNonInteractiveGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return {
		...env,
		GIT_TERMINAL_PROMPT: "0",
		// A user-defined GIT_SSH_COMMAND is kept: it may be needed to reach the host at all.
		GIT_SSH_COMMAND: env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
	};
}
const UPDATE_CHECK_CONCURRENCY = 4;
const GIT_UPDATE_CONCURRENCY = 4;
type InstalledSourceScope = Exclude<SourceScope, "temporary">;

interface ConfiguredUpdateSource {
	source: string;
	scope: InstalledSourceScope;
}

interface NpmUpdateTarget extends ConfiguredUpdateSource {
	parsed: NpmSource;
	/** Version installed before the update, if any. */
	installedVersion?: string;
	/** Newer version reported by the registry, if the lookup succeeded. */
	targetVersion?: string;
	/** True when npm left the previously installed version in place despite a newer registry version. */
	stale?: boolean;
}

interface GitUpdateTarget extends ConfiguredUpdateSource {
	parsed: GitSource;
}

/** A configured package whose installed npm version or git commit changed during update(). */
interface UpdatedPackage extends ConfiguredUpdateSource {
	type: "npm" | "git";
	/** npm version or git commit before the update; undefined if it was not installed. */
	from?: string;
	/** npm version or git commit after the update. */
	to?: string;
}

export class DefaultPackageManager extends PackageResolver implements PackageManager {
	addSourceToSettings(source: string, options?: { local?: boolean }): boolean {
		const scope: SourceScope = options?.local === true ? "project" : "user";
		return this.settingsManager.editPackages(
			scope === "project" ? "project" : "global",
			this.addPackageEdit(source, scope),
		);
	}

	private addPackageEdit(source: string, scope: SourceScope) {
		const normalizedSource = this.normalizePackageSourceForSettings(source, scope);
		return (currentPackages: readonly PackageSource[]): PackageSource[] | undefined => {
			const matchIndex = currentPackages.findIndex((existing) => this.packageSourcesMatch(existing, source, scope));
			if (matchIndex === -1) {
				return [...currentPackages, normalizedSource];
			}
			const existing = currentPackages[matchIndex];
			if (this.getPackageSourceString(existing) === normalizedSource) {
				return;
			}
			const nextPackages = [...currentPackages];
			nextPackages[matchIndex] =
				typeof existing === "string" ? normalizedSource : { ...existing, source: normalizedSource };
			return nextPackages;
		};
	}

	removeSourceFromSettings(source: string, options?: { local?: boolean }): boolean {
		const scope: SourceScope = options?.local === true ? "project" : "user";
		return this.settingsManager.editPackages(
			scope === "project" ? "project" : "global",
			this.removePackageEdit(source, scope),
		);
	}

	private removePackageEdit(source: string, scope: SourceScope) {
		return (currentPackages: readonly PackageSource[]): PackageSource[] | undefined => {
			const next = currentPackages.filter((existing) => !this.packageSourcesMatch(existing, source, scope));
			return next.length === currentPackages.length ? undefined : next;
		};
	}

	listConfiguredPackages(): ConfiguredPackage[] {
		const globalSettings = this.settingsManager.getGlobalSettings();
		const projectSettings = this.settingsManager.getProjectSettings();
		const configuredPackages: ConfiguredPackage[] = [];

		for (const pkg of globalSettings.packages ?? []) {
			const source = typeof pkg === "string" ? pkg : pkg.source;
			configuredPackages.push({
				source,
				scope: "user",
				filtered: typeof pkg === "object",
				installedPath: this.getInstalledPath(source, "user"),
			});
		}

		for (const pkg of projectSettings.packages ?? []) {
			const source = typeof pkg === "string" ? pkg : pkg.source;
			configuredPackages.push({
				source,
				scope: "project",
				filtered: typeof pkg === "object",
				installedPath: this.getInstalledPath(source, "project"),
			});
		}

		return configuredPackages;
	}

	listUnlistedPackages(): UnlistedPackage[] {
		const scopes: Array<"user" | "project"> = ["user"];
		if (this.settingsManager.isProjectTrusted()) {
			scopes.push("project");
		}

		const unlisted: UnlistedPackage[] = [];
		const seenPaths = new Set<string>();
		for (const scope of scopes) {
			const settings =
				scope === "project" ? this.settingsManager.getProjectSettings() : this.settingsManager.getGlobalSettings();
			const configuredGitPaths = new Set<string>();
			const configuredNpmNames = new Set<string>();

			for (const pkg of settings.packages ?? []) {
				const parsed = parsePackageSource(this.getPackageSourceString(pkg));
				if (parsed.type === "git") {
					configuredGitPaths.add(getPathComparisonKey(this.getGitInstallPath(parsed, scope)));
				} else if (parsed.type === "npm") {
					configuredNpmNames.add(parsed.name);
				}
			}

			for (const entry of this.collectUnlistedGitPackages(scope, configuredGitPaths)) {
				const key = getPathComparisonKey(entry.installedPath);
				if (seenPaths.has(key)) continue;
				seenPaths.add(key);
				unlisted.push(entry);
			}

			for (const entry of this.collectUnlistedNpmPackages(scope, configuredNpmNames)) {
				const key = getPathComparisonKey(entry.installedPath);
				if (seenPaths.has(key)) continue;
				seenPaths.add(key);
				unlisted.push(entry);
			}
		}

		unlisted.sort((a, b) => {
			if (a.scope !== b.scope) return a.scope === "user" ? -1 : 1;
			if ((a.source === undefined) !== (b.source === undefined)) return a.source === undefined ? 1 : -1;
			const left = a.source ?? a.installedPath;
			const right = b.source ?? b.installedPath;
			return left < right ? -1 : left > right ? 1 : 0;
		});
		return unlisted;
	}

	private collectUnlistedGitPackages(scope: "user" | "project", configuredGitPaths: Set<string>): UnlistedPackage[] {
		const gitRoot = this.getGitInstallRoot(scope);
		if (!gitRoot || !existsSync(gitRoot)) {
			return [];
		}
		const resolvedRoot = resolve(gitRoot);
		const unlisted: UnlistedPackage[] = [];

		const walk = (dir: string, isRoot: boolean): void => {
			if (!isRoot && existsSync(join(dir, ".git"))) {
				if (!configuredGitPaths.has(getPathComparisonKey(dir))) {
					const rel = toPosixPath(relative(resolvedRoot, dir));
					const candidateSource = `git:${rel}`;
					const parsed = parsePackageSource(candidateSource);
					const source =
						parsed.type === "git" && pathsEqual(this.getGitInstallPath(parsed, scope), dir)
							? candidateSource
							: undefined;
					unlisted.push({
						...(source ? { source } : {}),
						scope,
						type: "git",
						installedPath: dir,
					});
				}
				return;
			}
			let entries: Dirent[];
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				if (entry.name === ".git" || entry.name === "node_modules" || isGitGenerationEntry(entry.name)) continue;
				const child = join(dir, entry.name);
				if (entry.isDirectory() || (entry.isSymbolicLink() && selectedGitCheckout(child))) walk(child, false);
			}
		};

		walk(resolvedRoot, true);
		return unlisted;
	}

	private collectUnlistedNpmPackages(scope: "user" | "project", configuredNpmNames: Set<string>): UnlistedPackage[] {
		const unlisted: UnlistedPackage[] = [];
		for (const { name, installedPath } of this.collectInstalledManagedNpmPackages(scope)) {
			if (configuredNpmNames.has(name)) continue;
			unlisted.push({
				source: `npm:${name}`,
				scope,
				type: "npm",
				installedPath,
			});
		}
		return unlisted;
	}

	private readManagedNpmDependencyNames(installRoot: string): string[] | undefined {
		const packageJsonPath = join(installRoot, "package.json");
		if (!existsSync(packageJsonPath)) {
			return undefined;
		}
		try {
			const parsed = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8"))) as {
				dependencies?: unknown;
			};
			if (!parsed.dependencies || typeof parsed.dependencies !== "object" || Array.isArray(parsed.dependencies)) {
				return undefined;
			}
			const names = Object.keys(parsed.dependencies);
			return names.length > 0 ? names : undefined;
		} catch {
			return undefined;
		}
	}

	private isDirectoryEntry(targetPath: string, entry: Dirent): boolean {
		if (entry.isDirectory()) return true;
		if (!entry.isSymbolicLink()) return false;
		try {
			return statSync(targetPath).isDirectory();
		} catch {
			return false;
		}
	}

	private collectInstalledManagedNpmPackages(
		scope: "user" | "project",
	): Array<{ name: string; installedPath: string }> {
		const installRoot = this.getNpmInstallRoot(scope, false);
		const nodeModulesDir = join(installRoot, "node_modules");
		if (!existsSync(nodeModulesDir)) {
			return [];
		}

		// When package.json lists dependencies, treat those as the installed top-level packages so
		// hoisted transitive dependencies in node_modules are not reported as unlisted packages.
		const declaredNames = this.readManagedNpmDependencyNames(installRoot);
		if (declaredNames) {
			const installed: Array<{ name: string; installedPath: string }> = [];
			for (const name of declaredNames) {
				let installedPath: string;
				try {
					installedPath = this.resolveManagedPath(nodeModulesDir, ...name.split("/"));
				} catch {
					continue;
				}
				if (existsSync(installedPath)) {
					installed.push({ name, installedPath });
				}
			}
			return installed;
		}

		const installed: Array<{ name: string; installedPath: string }> = [];
		let entries: Dirent[];
		try {
			entries = readdirSync(nodeModulesDir, { withFileTypes: true });
		} catch {
			return [];
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const entryPath = join(nodeModulesDir, entry.name);
			if (!this.isDirectoryEntry(entryPath, entry)) continue;
			if (entry.name.startsWith("@")) {
				let scopedEntries: Dirent[];
				try {
					scopedEntries = readdirSync(entryPath, { withFileTypes: true });
				} catch {
					continue;
				}
				for (const scopedEntry of scopedEntries) {
					if (scopedEntry.name.startsWith(".")) continue;
					const scopedPath = join(entryPath, scopedEntry.name);
					if (!this.isDirectoryEntry(scopedPath, scopedEntry)) continue;
					installed.push({ name: `${entry.name}/${scopedEntry.name}`, installedPath: scopedPath });
				}
				continue;
			}
			installed.push({ name: entry.name, installedPath: entryPath });
		}
		return installed;
	}

	private hasConfiguredPackage(source: string, scope: "user" | "project"): boolean {
		const currentSettings =
			scope === "project" ? this.settingsManager.getProjectSettings() : this.settingsManager.getGlobalSettings();
		return (currentSettings.packages ?? []).some((existing) => this.packageSourcesMatch(existing, source, scope));
	}

	private hasManagedInstalledPackage(parsed: ParsedSource, scope: "user" | "project"): boolean {
		if (parsed.type === "git") {
			const targetDir = this.getGitInstallPath(parsed, scope);
			return existsSync(join(targetDir, ".git")) || !ownedGitCheckouts(targetDir).next().done;
		}
		if (parsed.type === "npm") {
			const installRoot = this.getNpmInstallRoot(scope, false);
			const declaredNames = this.readManagedNpmDependencyNames(installRoot);
			if (declaredNames) {
				return declaredNames.includes(parsed.name);
			}
			try {
				const nodeModulesDir = join(installRoot, "node_modules");
				return existsSync(this.resolveManagedPath(nodeModulesDir, ...parsed.name.split("/")));
			} catch {
				return false;
			}
		}
		return false;
	}

	async install(source: string, options?: { local?: boolean }): Promise<void> {
		const parsed = parsePackageSource(source);
		const scope: SourceScope = options?.local ? "project" : "user";
		this.assertProjectTrustedForScope(scope);
		await this.withProgress("install", source, `Installing ${source}...`, async () => {
			if (parsed.type === "npm") {
				await this.installNpm(parsed, scope, false);
				return;
			}
			if (parsed.type === "git") {
				await this.updateGit(parsed, scope);
				return;
			}
			if (parsed.type === "local") {
				const resolved = this.resolvePath(parsed.path);
				if (!existsSync(resolved)) {
					throw new Error(`Path does not exist: ${resolved}`);
				}
				return;
			}
			throw new Error(`Unsupported install source: ${source}`);
		});
	}

	async installAndPersist(source: string, options?: { local?: boolean }): Promise<void> {
		await this.install(source, options);
		const scope = options?.local === true ? "project" : "user";
		const changed = this.addSourceToSettings(source, options);
		await this.settingsManager.flushPackageWrites(
			scope === "project" ? "project" : "global",
			changed ? undefined : this.addPackageEdit(source, scope),
		);
	}

	async remove(source: string, options?: { local?: boolean }): Promise<void> {
		const parsed = parsePackageSource(source);
		const scope: SourceScope = options?.local ? "project" : "user";
		this.assertProjectTrustedForScope(scope);
		await this.withProgress("remove", source, `Removing ${source}...`, async () => {
			if (parsed.type === "npm") {
				await this.uninstallNpm(parsed, scope);
				return;
			}
			if (parsed.type === "git") {
				await this.removeGit(parsed, scope);
				return;
			}
			if (parsed.type === "local") {
				return;
			}
			throw new Error(`Unsupported remove source: ${source}`);
		});
	}

	async removeAndPersist(source: string, options?: { local?: boolean }): Promise<boolean> {
		const scope: "user" | "project" = options?.local === true ? "project" : "user";
		const settingsScope = scope === "project" ? "project" : "global";
		this.assertProjectTrustedForScope(scope);
		const parsed = parsePackageSource(source);
		const configured = this.hasConfiguredPackage(source, scope);
		const installedOnDisk = this.hasManagedInstalledPackage(parsed, scope);
		if (!configured && !installedOnDisk) {
			return this.settingsManager.flushPackageWrites(settingsScope, this.removePackageEdit(source, scope));
		}
		await this.remove(source, options);
		const removedFromSettings = this.removeSourceFromSettings(source, options);
		const saved = await this.settingsManager.flushPackageWrites(
			settingsScope,
			removedFromSettings ? undefined : this.removePackageEdit(source, scope),
		);
		return removedFromSettings || saved || installedOnDisk;
	}

	async update(source?: string | readonly string[]): Promise<void> {
		const user = this.settingsManager.getGlobalSettings().packages ?? [];
		const project = this.settingsManager.getProjectSettings().packages ?? [];
		const requested = typeof source === "string" ? [source] : source;
		const identities = requested && new Map(requested.map((item) => [this.getPackageIdentity(item), item]));
		const missing = new Map(identities);
		const updateSources: ConfiguredUpdateSource[] = [];
		const userSources = user.map((pkg) => ({ pkg, scope: "user" as const }));
		const projectSources = project.map((pkg) => ({ pkg, scope: "project" as const }));
		for (const { pkg, scope } of [...userSources, ...projectSources]) {
			const configured = this.getPackageSourceString(pkg);
			if (identities) {
				const identity = this.getPackageIdentity(configured, scope);
				if (!identities.has(identity)) continue;
				missing.delete(identity);
			}
			// A filtering delta loads from the user install, which is updated above.
			if (this.findAutoloadDeltaBase(pkg, scope, userSources)) continue;
			updateSources.push({ source: configured, scope });
		}

		const errors: Error[] | undefined = requested && requested.length > 1 ? [] : undefined;
		for (const item of missing.values()) {
			const error = new Error(this.buildNoMatchingPackageMessage(item, [...user, ...project]));
			if (!errors) throw error;
			errors.push(error);
		}

		await this.pruneDeferredGitCheckouts();
		await this.updateConfiguredSources(updateSources, errors);
		if (errors?.length) throw new AggregateError(errors, errors.map((error) => error.message).join("\n"));
	}

	private async updateConfiguredSources(sources: ConfiguredUpdateSource[], errors?: Error[]): Promise<void> {
		if (isOfflineModeEnabled() || sources.length === 0) return;

		const npmCandidates: NpmUpdateTarget[] = [];
		const gitCandidates: GitUpdateTarget[] = [];
		const results = new Map<ConfiguredUpdateSource, UpdatedPackage | Error>();
		const onFailure = (entry: ConfiguredUpdateSource, error: unknown) => {
			if (!errors) throw error;
			results.set(entry, error instanceof Error ? error : new Error(String(error)));
		};

		for (const entry of sources) {
			const parsed = parsePackageSource(entry.source);
			// Pinned npm versions are fixed. Pinned git refs are configured checkout targets,
			// so include them to reconcile an existing clone when the configured ref changes.
			if (parsed.type === "npm" && !parsed.pinned) {
				npmCandidates.push({ ...entry, parsed });
			} else if (parsed.type === "git") {
				gitCandidates.push({ ...entry, parsed });
			} else if (errors) {
				this.emitProgress({
					type: "result",
					action: "update",
					source: entry.source,
					message: `${entry.source} skipped (${parsed.type === "npm" ? "pinned" : "local"})`,
				});
			}
		}

		const npmCheckTasks = npmCandidates.map((entry) => async () => {
			try {
				const check = await this.shouldUpdateNpmSource(entry.parsed, entry.scope);
				entry.installedVersion = check.installedVersion;
				entry.targetVersion = check.targetVersion;
				return check.shouldUpdate;
			} catch (error) {
				onFailure(entry, error);
				return false;
			}
		});
		const npmCheckResults = await this.runWithConcurrency(npmCheckTasks, UPDATE_CHECK_CONCURRENCY);
		const npmUpdates = npmCandidates.filter((_, index) => npmCheckResults[index]);
		const tasks: Promise<unknown>[] = [];
		for (const scope of ["user", "project"] as const) {
			const entries = npmUpdates.filter((entry) => entry.scope === scope);
			if (!entries.length) continue;
			if (!errors) {
				tasks.push(this.updateNpmBatch(entries, scope));
				continue;
			}
			// One failed spec must not block other explicit targets, but npm writers share
			// a package.json and node_modules within each scope.
			const installs = entries.map(
				(entry) => () => this.updateNpmBatch([entry], scope).catch((error) => onFailure(entry, error)),
			);
			tasks.push(this.runWithConcurrency(installs, 1));
		}
		const gitTasks = gitCandidates.map(
			(entry) => () =>
				this.withProgress("update", entry.source, `Updating ${entry.source}...`, async () => {
					const targetDir = this.getGitInstallPath(entry.parsed, entry.scope);
					const from = await this.getGitHead(targetDir);
					await this.updateGit(entry.parsed, entry.scope);
					const to = await this.getGitHead(targetDir);
					if (from !== to) results.set(entry, { ...entry, type: "git", from, to });
				}).catch((error) => onFailure(entry, error)),
		);
		tasks.push(this.runWithConcurrency(gitTasks, GIT_UPDATE_CONCURRENCY));
		await Promise.all(tasks);

		for (const entry of npmUpdates) {
			if (results.has(entry)) continue;
			const installedPath = this.getManagedNpmInstallPath(entry.parsed, entry.scope);
			const to = existsSync(installedPath) ? this.getInstalledNpmVersion(installedPath) : undefined;
			if (to !== entry.installedVersion) {
				results.set(entry, { ...entry, type: "npm", from: entry.installedVersion, to });
			}
		}

		const emitResult = (entry: ConfiguredUpdateSource, stale: boolean) => {
			const result = results.get(entry);
			const label = entry.source + (entry.scope === "project" ? " (project)" : "");
			if (result instanceof Error) {
				errors?.push(new Error(`${label}: ${result.message}`, { cause: result }));
				return;
			}
			if (!result && !errors) return;
			const format = (value: string | undefined) =>
				value === undefined ? "(none)" : result?.type === "git" ? value.slice(0, 7) : value;
			this.emitProgress({
				type: "result",
				action: "update",
				source: entry.source,
				message: result
					? `${label} ${format(result.from)} -> ${format(result.to)}`
					: stale
						? `${label} was not updated, see the warnings above`
						: `${label} unchanged`,
			});
		};
		// Keep results in configured order, independent of worker completion order.
		for (const entry of npmCandidates) emitResult(entry, Boolean(entry.stale));
		for (const entry of gitCandidates) emitResult(entry, false);
	}

	private async getGitHead(targetDir: string): Promise<string | undefined> {
		if (!existsSync(targetDir)) return undefined;
		try {
			const head = await this.runCommandCapture("git", ["rev-parse", "HEAD"], {
				cwd: targetDir,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			return head.trim() || undefined;
		} catch {
			return undefined;
		}
	}

	private async shouldUpdateNpmSource(
		source: NpmSource,
		scope: InstalledSourceScope,
	): Promise<{ shouldUpdate: boolean; installedVersion?: string; targetVersion?: string }> {
		const installedPath = this.getManagedNpmInstallPath(source, scope);
		const installedVersion = existsSync(installedPath) ? this.getInstalledNpmVersion(installedPath) : undefined;
		if (!installedVersion) {
			return { shouldUpdate: true };
		}

		try {
			const targetVersion = await this.getLatestNpmVersion(source.version ? source.spec : source.name, source.range);
			return { shouldUpdate: gt(targetVersion, installedVersion), installedVersion, targetVersion };
		} catch {
			// Preserve existing update behavior when version lookup fails.
			return { shouldUpdate: true, installedVersion };
		}
	}

	private async updateNpmBatch(sources: NpmUpdateTarget[], scope: InstalledSourceScope): Promise<void> {
		if (sources.length === 0) {
			return;
		}

		const sourceLabel = sources.length === 1 ? sources[0].source : `${scope} npm packages`;
		const message = sources.length === 1 ? `Updating ${sources[0].source}...` : `Updating ${scope} npm packages...`;
		const specs = sources.map((entry) => (entry.parsed.version ? entry.parsed.spec : `${entry.parsed.name}@latest`));

		await this.withProgress("update", sourceLabel, message, async () => {
			await this.installNpmBatch(specs, scope);
		});

		this.reportUnchangedNpmUpdates(sources, scope);
	}

	/**
	 * npm can resolve stale registry metadata shortly after a publish and install the old
	 * version without an error. Warn when an announced update did not change the installed version.
	 */
	private reportUnchangedNpmUpdates(sources: NpmUpdateTarget[], scope: InstalledSourceScope): void {
		for (const entry of sources) {
			if (!entry.installedVersion || !entry.targetVersion) {
				continue;
			}
			const installedPath = this.getManagedNpmInstallPath(entry.parsed, scope);
			const versionAfter = this.getInstalledNpmVersion(installedPath);
			if (versionAfter !== entry.installedVersion) {
				continue;
			}
			entry.stale = true;
			const label = scope === "project" ? `${entry.source} (project)` : entry.source;
			this.emitProgress({
				type: "progress",
				action: "update",
				source: entry.source,
				message: `${label} is still ${versionAfter} (registry reports ${entry.targetVersion}); npm registry metadata may be stale, try again in a few minutes`,
			});
		}
	}

	private async installNpmBatch(specs: string[], scope: InstalledSourceScope): Promise<void> {
		const installRoot = this.getNpmInstallRoot(scope, false);
		this.ensureNpmProject(installRoot);
		await this.runNpmCommand(this.getNpmInstallArgs(specs, installRoot));
	}

	async checkForAvailableUpdates(): Promise<PackageUpdate[]> {
		if (isOfflineModeEnabled()) {
			return [];
		}

		const globalSettings = this.settingsManager.getGlobalSettings();
		const projectSettings = this.settingsManager.getProjectSettings();
		const allPackages: Array<{ pkg: PackageSource; scope: SourceScope }> = [];
		for (const pkg of projectSettings.packages ?? []) {
			allPackages.push({ pkg, scope: "project" });
		}
		for (const pkg of globalSettings.packages ?? []) {
			allPackages.push({ pkg, scope: "user" });
		}

		const packageSources = this.dedupePackages(allPackages);
		const checks = packageSources
			.filter(
				(entry): entry is { pkg: PackageSource; scope: Exclude<SourceScope, "temporary"> } =>
					entry.scope !== "temporary" && !this.findAutoloadDeltaBase(entry.pkg, entry.scope, packageSources),
			)
			.map((entry) => async (): Promise<PackageUpdate | undefined> => {
				const source = typeof entry.pkg === "string" ? entry.pkg : entry.pkg.source;
				const parsed = parsePackageSource(source);
				if (parsed.type === "local" || parsed.pinned) {
					return undefined;
				}

				if (parsed.type === "npm") {
					const installedPath = this.getNpmInstallPath(parsed, entry.scope);
					if (!existsSync(installedPath)) {
						return undefined;
					}
					const hasUpdate = await this.npmHasAvailableUpdate(parsed, installedPath);
					if (!hasUpdate) {
						return undefined;
					}
					return {
						source,
						displayName: parsed.name,
						type: "npm",
						scope: entry.scope,
					};
				}

				const installedPath = this.getGitInstallPath(parsed, entry.scope);
				if (!existsSync(installedPath)) {
					return undefined;
				}
				const hasUpdate = await this.gitHasAvailableUpdate(installedPath);
				if (!hasUpdate) {
					return undefined;
				}
				return {
					source,
					displayName: `${parsed.host}/${parsed.path}`,
					type: "git",
					scope: entry.scope,
				};
			});

		const results = await this.runWithConcurrency(checks, UPDATE_CHECK_CONCURRENCY);
		return results.filter((result): result is PackageUpdate => result !== undefined);
	}

	protected override async installParsedSource(parsed: ParsedSource, scope: SourceScope): Promise<void> {
		if (parsed.type === "npm") {
			await this.installNpm(parsed, scope, scope === "temporary");
			return;
		}
		if (parsed.type === "git") {
			await this.updateGit(parsed, scope);
			return;
		}
	}

	private buildNoMatchingPackageMessage(source: string, configuredPackages: PackageSource[]): string {
		const suggestion = this.findSuggestedConfiguredSource(source, configuredPackages);
		if (!suggestion) {
			return `No matching package found for ${source}`;
		}
		return `No matching package found for ${source}. Did you mean ${suggestion}?`;
	}

	private findSuggestedConfiguredSource(source: string, configuredPackages: PackageSource[]): string | undefined {
		const trimmedSource = source.trim();
		const suggestions = new Set<string>();

		for (const pkg of configuredPackages) {
			const sourceStr = this.getPackageSourceString(pkg);
			const parsed = parsePackageSource(sourceStr);
			if (parsed.type === "npm") {
				if (trimmedSource === parsed.name || trimmedSource === parsed.spec) {
					suggestions.add(sourceStr);
				}
				continue;
			}
			if (parsed.type === "git") {
				const shorthand = `${parsed.host}/${parsed.path}`;
				const shorthandWithRef = parsed.ref ? `${shorthand}@${parsed.ref}` : undefined;
				if (trimmedSource === shorthand || (shorthandWithRef && trimmedSource === shorthandWithRef)) {
					suggestions.add(sourceStr);
				}
			}
		}

		return suggestions.values().next().value;
	}

	private packageSourcesMatch(existing: PackageSource, inputSource: string, scope: SourceScope): boolean {
		return (
			this.getPackageIdentity(this.getPackageSourceString(existing), scope) === this.getPackageIdentity(inputSource)
		);
	}

	private normalizePackageSourceForSettings(source: string, scope: SourceScope): string {
		const parsed = parsePackageSource(source);
		if (parsed.type !== "local") {
			return source;
		}
		const baseDir = this.getBaseDirForScope(scope);
		const resolved = this.resolvePath(parsed.path);
		const rel = relative(baseDir, resolved);
		return rel || ".";
	}

	private async npmHasAvailableUpdate(source: NpmSource, installedPath: string): Promise<boolean> {
		if (isOfflineModeEnabled()) {
			return false;
		}

		const installedVersion = this.getInstalledNpmVersion(installedPath);
		if (!installedVersion) {
			return false;
		}

		try {
			const targetVersion = await this.getLatestNpmVersion(source.version ? source.spec : source.name, source.range);
			return gt(targetVersion, installedVersion);
		} catch {
			return false;
		}
	}

	private async getLatestNpmVersion(packageSpec: string, range?: string): Promise<string> {
		const npmCommand = this.getNpmCommand();
		const stdout = await this.runCommandCapture(
			npmCommand.command,
			[...npmCommand.args, "view", packageSpec, "version", "--json"],
			{ cwd: this.cwd, timeoutMs: NETWORK_TIMEOUT_MS },
		);
		const raw = stdout.trim();
		if (!raw) throw new Error("Empty response from npm view");
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed === "string") {
			return parsed;
		}
		if (Array.isArray(parsed)) {
			const versions = parsed.filter((value): value is string => typeof value === "string" && value.length > 0);
			const latest = range ? maxSatisfying(versions, range) : [...versions].sort(rcompare)[0];
			if (latest) return latest;
		}
		throw new Error("Unexpected response from npm view");
	}

	private async gitHasAvailableUpdate(installedPath: string): Promise<boolean> {
		if (isOfflineModeEnabled()) {
			return false;
		}

		try {
			// One local Git process per tracked checkout. Detached or untracked branches
			// make the combined query fail, but still need a comparison with origin HEAD.
			const revision = await this.runCommandCapture("git", ["rev-parse", "HEAD", "--abbrev-ref", "@{upstream}"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			}).catch(() => this.getGitHead(installedPath));
			if (!revision) return false;
			const [localHead, upstream] = revision.split(/\r?\n/);
			const remoteHead = await this.getRemoteGitHead(installedPath, upstream);
			return localHead !== remoteHead;
		} catch {
			return false;
		}
	}

	private async getRemoteGitHead(installedPath: string, upstream: string | undefined): Promise<string> {
		const branch = upstream?.startsWith("origin/") ? upstream.slice("origin/".length) : undefined;
		if (branch) {
			const remoteHead = await this.runGitRemoteCommand(installedPath, [
				"ls-remote",
				"origin",
				`refs/heads/${branch}`,
			]);
			const match = remoteHead.match(/^([0-9a-f]{40})\s+/m);
			if (match?.[1]) {
				return match[1];
			}
		}

		const remoteHead = await this.runGitRemoteCommand(installedPath, ["ls-remote", "origin", "HEAD"]);
		const match = remoteHead.match(/^([0-9a-f]{40})\s+HEAD$/m);
		if (!match?.[1]) {
			throw new Error("Failed to determine remote HEAD");
		}
		return match[1];
	}

	private async getLocalGitUpdateTarget(
		installedPath: string,
	): Promise<{ ref: string; head: string; fetchArgs: string[] }> {
		try {
			const upstream = await this.runCommandCapture("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			const trimmedUpstream = upstream.trim();
			if (!trimmedUpstream.startsWith("origin/")) {
				throw new Error(`Unsupported upstream remote: ${trimmedUpstream}`);
			}
			const branch = trimmedUpstream.slice("origin/".length);
			if (!branch) {
				throw new Error("Missing upstream branch name");
			}
			const head = await this.runCommandCapture("git", ["rev-parse", "@{upstream}"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			return {
				ref: "@{upstream}",
				head,
				fetchArgs: [
					"fetch",
					"--prune",
					"--no-tags",
					"origin",
					`+refs/heads/${branch}:refs/remotes/origin/${branch}`,
				],
			};
		} catch {
			await this.runCommand("git", ["remote", "set-head", "origin", "-a"], { cwd: installedPath }).catch(() => {});
			const head = await this.runCommandCapture("git", ["rev-parse", "origin/HEAD"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			const originHeadRef = await this.runCommandCapture("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			}).catch(() => "");
			const branch = originHeadRef.trim().replace(/^refs\/remotes\/origin\//, "");
			if (branch) {
				return {
					ref: "origin/HEAD",
					head,
					fetchArgs: [
						"fetch",
						"--prune",
						"--no-tags",
						"origin",
						`+refs/heads/${branch}:refs/remotes/origin/${branch}`,
					],
				};
			}
			return {
				ref: "origin/HEAD",
				head,
				fetchArgs: ["fetch", "--prune", "--no-tags", "origin", "+HEAD:refs/remotes/origin/HEAD"],
			};
		}
	}

	private runGitRemoteCommand(installedPath: string, args: string[]): Promise<string> {
		return this.runCommandCapture("git", args, {
			cwd: installedPath,
			timeoutMs: NETWORK_TIMEOUT_MS,
		});
	}

	private async runWithConcurrency<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
		if (tasks.length === 0) {
			return [];
		}

		const results: T[] = new Array(tasks.length);
		let nextIndex = 0;
		const workerCount = Math.max(1, Math.min(limit, tasks.length));

		const worker = async () => {
			while (true) {
				const index = nextIndex;
				nextIndex += 1;
				if (index >= tasks.length) {
					return;
				}
				results[index] = await tasks[index]();
			}
		};

		await Promise.all(Array.from({ length: workerCount }, () => worker()));
		return results;
	}

	private async runNpmCommand(args: string[], options?: { cwd?: string; captureOutput?: boolean }): Promise<void> {
		const npmCommand = this.getNpmCommand();
		await this.runCommand(npmCommand.command, [...npmCommand.args, ...args], options);
	}

	private async installGitDependencies(targetDir: string): Promise<void> {
		const options = { cwd: targetDir };
		let lockfiles: string[];
		let lockedArgs: string[];
		let fallbackArgs: string[];
		switch (this.getPackageManagerName()) {
			case "bun": {
				const args = ["install", "--omit=dev", "--omit=peer"];
				lockfiles = ["bun.lock", "bun.lockb"];
				lockedArgs = [...args, "--frozen-lockfile"];
				fallbackArgs = [...args, "--no-save"];
				break;
			}
			case "pnpm": {
				const args = [
					"install",
					"--prod",
					"--config.auto-install-peers=false",
					"--config.strict-peer-dependencies=false",
					"--config.strict-dep-builds=false",
				];
				lockfiles = ["pnpm-lock.yaml"];
				lockedArgs = [...args, "--frozen-lockfile"];
				fallbackArgs = [...args, "--no-lockfile"];
				break;
			}
			case "npm": {
				const args = ["--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"];
				lockfiles = ["package-lock.json"];
				lockedArgs = ["ci", ...args];
				fallbackArgs = ["install", ...args, "--no-package-lock"];
				break;
			}
			default:
				return this.runNpmCommand(["install"], options);
		}
		if (lockfiles.some((lockfile) => existsSync(join(targetDir, lockfile)))) {
			try {
				await this.runNpmCommand(lockedArgs, { cwd: targetDir, captureOutput: true });
				return;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (!LOCKFILE_MISMATCH_ERROR.test(message)) {
					throw error;
				}
				// A community package can ship an out-of-sync lockfile. Resolve without writing it.
			}
		}
		await this.runNpmCommand(fallbackArgs, options);
	}

	private getNpmInstallArgs(specs: string[], root: string): string[] {
		// npm writes broken nested package-lock.json paths when --prefix goes through a symlink.
		const installRoot = existsSync(root) ? realpathSync(root) : root;
		const packageManagerName = this.getPackageManagerName();
		// Extension packages run inside pi and resolve pi APIs through loader aliases/virtual modules.
		// Disable peer dependency resolution for managed installs (npm's --legacy-peer-deps, and
		// equivalent bun/pnpm settings) so package managers do not install or solve host-provided
		// @earendil-works/pi-* peers. Stale auto-installed pi peers can otherwise block updates.
		if (packageManagerName === "bun") {
			return ["install", ...specs, "--cwd", installRoot, "--omit=peer"];
		}
		if (packageManagerName === "pnpm") {
			return [
				"install",
				...specs,
				"--prefix",
				installRoot,
				"--config.auto-install-peers=false",
				"--config.strict-peer-dependencies=false",
				"--config.strict-dep-builds=false",
			];
		}
		// npm audit fix would run without --legacy-peer-deps and install pi peers, so skip audit advice.
		return ["install", ...specs, "--prefix", installRoot, "--legacy-peer-deps", "--no-audit", "--no-fund"];
	}

	private async installNpm(source: NpmSource, scope: SourceScope, temporary: boolean): Promise<void> {
		const installRoot = this.getNpmInstallRoot(scope, temporary);
		this.ensureNpmProject(installRoot);
		await this.runNpmCommand(this.getNpmInstallArgs([source.spec], installRoot));
	}

	private async uninstallNpm(source: NpmSource, scope: SourceScope): Promise<void> {
		const root = this.getNpmInstallRoot(scope, false);
		if (!existsSync(root)) {
			return;
		}
		// npm writes broken nested package-lock.json paths when --prefix goes through a symlink.
		const installRoot = realpathSync(root);
		const packageManagerName = this.getPackageManagerName();
		if (packageManagerName === "bun") {
			await this.runNpmCommand(["uninstall", source.name, "--cwd", installRoot]);
			return;
		}
		const args = ["uninstall", source.name, "--prefix", installRoot];
		if (packageManagerName !== "pnpm") {
			args.push("--legacy-peer-deps", "--no-audit", "--no-fund");
		}
		await this.runNpmCommand(args);
	}

	private async updateGit(source: GitSource, scope: SourceScope): Promise<void> {
		const targetDir = this.getGitInstallPath(source, scope);
		const gitRoot = this.getGitInstallRoot(scope);
		if (!existsSync(targetDir) && gitRoot) this.ensureGitIgnore(gitRoot);
		mkdirSync(dirname(targetDir), { recursive: true });
		// The marker and its lock stay beside the checkout when its directory is exchanged.
		const release = await lockfile.lock(getGitUpdateMarkerPath(targetDir), {
			realpath: false,
			retries: UPDATE_LOCK_RETRIES,
		});
		try {
			if (lstatSync(targetDir, { throwIfNoEntry: false })?.isSymbolicLink() && !selectedGitCheckout(targetDir)) {
				throw new Error(`Refusing to update an unmanaged Git symlink: ${targetDir}`);
			}
			if (!existsSync(targetDir)) {
				rmSync(getGitUpdateMarkerPath(targetDir), { force: true });
				if (process.platform === "win32") {
					try {
						await this.cloneGit(source, targetDir);
					} catch (error) {
						rmSync(targetDir, { recursive: true, force: true });
						throw error;
					}
				} else {
					await stageGitCheckout(
						targetDir,
						(stage) => this.cloneGit(source, stage),
						this.reportSavedCheckout,
						"install",
					);
				}
			} else {
				const target = source.ref
					? { fetchArgs: ["fetch", "origin", source.ref], ref: "FETCH_HEAD" }
					: await this.getLocalGitUpdateTarget(targetDir);
				await this.ensureGitRef(targetDir, target.fetchArgs, target.ref);
			}
		} finally {
			await release();
			if (!existsSync(targetDir)) this.pruneEmptyGitParents(targetDir, gitRoot);
		}
	}

	private readonly reportSavedCheckout = (path: string) => {
		this.emitProgress({
			type: "progress",
			action: "update",
			source: path,
			message: `Preserved local Git package files at ${path}`,
		});
	};

	private async cloneGit(source: GitSource, stage: string): Promise<void> {
		await this.runCommand("git", ["clone", source.repo, stage]);
		if (source.ref) await this.runCommand("git", ["checkout", source.ref], { cwd: stage });
		if (existsSync(join(stage, "package.json"))) await this.installGitDependencies(stage);
	}

	private hasMissingGitDependencies(targetDir: string): boolean {
		const packageJsonPath = join(targetDir, "package.json");
		if (!existsSync(packageJsonPath)) return false;

		try {
			const manifest = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8"))) as { dependencies?: unknown };
			if (
				!manifest.dependencies ||
				typeof manifest.dependencies !== "object" ||
				Array.isArray(manifest.dependencies)
			) {
				return false;
			}

			const nodeModulesDir = resolve(targetDir, "node_modules");
			return Object.keys(manifest.dependencies).some((name) => {
				const dependencyPath = resolve(nodeModulesDir, name);
				if (!dependencyPath.startsWith(`${nodeModulesDir}${sep}`)) return false;
				return !existsSync(dependencyPath);
			});
		} catch {
			return false;
		}
	}

	private async cleanAndInstallGitDependencies(targetDir: string, markerPath: string): Promise<void> {
		// Clean untracked files (extensions should be pristine). On Windows, files loaded by
		// another process (e.g. a native module of this extension in another pi session) cannot
		// be deleted, so git clean fails. Still install dependencies for the new commit, but keep
		// the marker so the next update retries the clean.
		let cleaned = true;
		try {
			await this.runCommand("git", ["clean", "-fdx"], { cwd: targetDir });
		} catch (error) {
			cleaned = false;
			const reason = error instanceof Error ? error.message : String(error);
			this.emitProgress({
				type: "progress",
				action: "update",
				source: targetDir,
				message: `Could not remove all untracked files in ${targetDir} (${reason}). Files may be in use by another pi session; close it and run the update again.`,
			});
		}

		const packageJsonPath = join(targetDir, "package.json");
		if (existsSync(packageJsonPath)) {
			await this.installGitDependencies(targetDir);
		}
		if (cleaned) {
			rmSync(markerPath, { force: true });
		}
	}

	private async ensureGitRef(targetDir: string, fetchArgs: string[], ref: string): Promise<void> {
		// Finish maintenance before staging copies .git, or a detached repack can remove objects mid-copy.
		// Older Git only honors gc.autoDetach.
		await this.runCommand("git", ["-c", "maintenance.autoDetach=false", "-c", "gc.autoDetach=false", ...fetchArgs], {
			cwd: targetDir,
		});

		const localHead = await this.runCommandCapture("git", ["rev-parse", "HEAD"], {
			cwd: targetDir,
			timeoutMs: NETWORK_TIMEOUT_MS,
		});
		const commitRef = `${ref}^{commit}`;
		const targetHead = await this.runCommandCapture("git", ["rev-parse", commitRef], {
			cwd: targetDir,
			timeoutMs: NETWORK_TIMEOUT_MS,
		});
		const markerPath = getGitUpdateMarkerPath(targetDir);
		const changed = localHead !== targetHead;
		const incomplete = existsSync(markerPath);
		if (!changed && !incomplete) {
			const dirtyLockfiles = (
				await this.runCommandCapture("git", ["diff", "--name-only", "--", ...GIT_PACKAGE_LOCKFILES], {
					cwd: targetDir,
					timeoutMs: NETWORK_TIMEOUT_MS,
				})
			)
				.split(/\r?\n/)
				.filter(Boolean);
			if (dirtyLockfiles.length > 0) {
				await this.runCommand("git", ["checkout", "--", ...dirtyLockfiles], { cwd: targetDir });
			}
			if (!this.hasMissingGitDependencies(targetDir)) {
				const selected = selectedGitCheckout(targetDir);
				if (selected) {
					await pruneGitCheckouts(
						targetDir,
						latestPreviousGitCheckout(targetDir, selected),
						this.reportSavedCheckout,
					);
				}
				return;
			}
		}
		if (selectedGitCheckout(targetDir) || supportsGitExchange()) {
			await stageGitCheckout(
				targetDir,
				async (stage) => {
					const cwd = { cwd: stage };
					if (
						realpathSync(await this.runCommandCapture("git", ["rev-parse", "--show-toplevel"], cwd)) !==
						realpathSync(stage)
					) {
						throw new Error(`Staged Git checkout points outside ${stage}`);
					}
					if (changed) {
						await this.runCommand("git", ["reset", "--hard", "--no-recurse-submodules", targetHead], cwd);
						// A previous fetch may have advanced the parent but missed a gitlink.
						// Fetch missing objects without initializing optional submodules.
						if (existsSync(join(stage, ".gitmodules"))) {
							await this.runCommand("git", ["submodule", "update", "--checkout", "--force", "--recursive"], cwd);
						}
					} else {
						// A repair carries tracked edits, but no generated files.
						await this.runCommand("git", ["clean", "-ffdx"], cwd);
					}
					if (existsSync(join(stage, "package.json"))) await this.installGitDependencies(stage);
				},
				this.reportSavedCheckout,
				changed ? "update" : "repair",
			);
			if (incomplete) rmSync(markerPath, { force: true });
			return;
		}

		// Platforms without directory exchange retain upstream's in-place update and recovery.
		if (changed) {
			writeFileSync(markerPath, "", "utf-8");
			await this.runCommand("git", ["reset", "--hard", commitRef], { cwd: targetDir });
		}
		if (changed || incomplete) await this.cleanAndInstallGitDependencies(targetDir, markerPath);
		else await this.installGitDependencies(targetDir);
	}

	protected override async refreshTemporarySource(
		parsed: GitSource | NpmSource,
		source: string,
		path: string,
	): Promise<void> {
		if (parsed.type === "git") return this.refreshTemporaryGitSource(parsed, source, path);
		if (!(await this.npmHasAvailableUpdate(parsed, path))) return;
		// Temporary (-e) sources have no `pi update` path, so refresh unpinned ones on load like
		// temporary git sources. Like `pi update`, install `name@latest` for unversioned specs because a bare
		// `npm install name` keeps the range already saved in the temporary package.json.
		const spec = parsed.version ? parsed.spec : `${parsed.name}@latest`;
		try {
			await this.installNpm({ ...parsed, spec }, "temporary", true);
		} catch {
			// Keep the cached install if the refresh fails.
		}
	}

	private async refreshTemporaryGitSource(source: GitSource, sourceStr: string, installedPath: string): Promise<void> {
		if (isOfflineModeEnabled()) {
			return;
		}
		try {
			// A ref can name a moving branch, so refresh refs too. Skip the network call only when the
			// ref is a commit hash that is already checked out.
			if (source.ref && /^[0-9a-f]{7,64}$/i.test(source.ref)) {
				const head = await this.runCommandCapture("git", ["rev-parse", "HEAD"], {
					cwd: installedPath,
					timeoutMs: NETWORK_TIMEOUT_MS,
				});
				if (head.trim().toLowerCase().startsWith(source.ref.toLowerCase())) {
					return;
				}
			}
			await this.withProgress("pull", sourceStr, `Refreshing ${sourceStr}...`, async () => {
				await this.updateGit(source, "temporary");
			});
		} catch {
			// Keep cached temporary checkout if refresh fails.
		}
	}

	private async pruneDeferredGitCheckouts(): Promise<void> {
		for (const scope of ["user", "project"] as const) {
			if (scope === "project" && !this.settingsManager.isProjectTrusted()) continue;
			const root = this.getGitInstallRoot(scope);
			if (!root) continue;
			for (const live of gitCheckoutOwnersToPrune(root)) {
				// Maintenance can wait for the next update if another writer already owns this install.
				const release = await lockfile
					.lock(getGitUpdateMarkerPath(live), { realpath: false })
					.catch((error: NodeJS.ErrnoException) => {
						if (error.code !== "ELOCKED" && error.code !== "ENOENT") throw error;
					});
				if (!release) continue;
				try {
					const selected = selectedGitCheckout(live);
					if (!selected && lstatSync(live, { throwIfNoEntry: false })) continue;
					await pruneGitCheckouts(
						live,
						selected && latestPreviousGitCheckout(live, selected),
						this.reportSavedCheckout,
					);
				} finally {
					await release();
				}
				this.pruneEmptyGitParents(live, root);
			}
		}
	}

	private async removeGit(source: GitSource, scope: SourceScope): Promise<void> {
		const targetDir = this.getGitInstallPath(source, scope);
		if (!existsSync(dirname(targetDir))) return;
		const markerPath = getGitUpdateMarkerPath(targetDir);
		const release = await lockfile.lock(markerPath, { realpath: false, retries: UPDATE_LOCK_RETRIES });
		try {
			rmSync(targetDir, { recursive: true, force: true });
			rmSync(markerPath, { force: true });
			const { deferred } = await pruneGitCheckouts(targetDir, undefined, this.reportSavedCheckout);
			if (deferred) {
				this.emitProgress({
					type: "progress",
					action: "remove",
					source: targetDir,
					message: `Cleanup deferred for ${targetDir} until the next package update after readers exit, or retry removal then.`,
				});
			}
		} finally {
			await release();
		}
		this.pruneEmptyGitParents(targetDir, this.getGitInstallRoot(scope));
	}

	private pruneEmptyGitParents(targetDir: string, installRoot: string | undefined): void {
		if (!installRoot) return;
		const resolvedRoot = resolve(installRoot);
		let current = dirname(targetDir);
		while (current.startsWith(resolvedRoot) && current !== resolvedRoot) {
			try {
				// A sibling install may have started since we released the lock.
				rmdirSync(current);
			} catch {
				break;
			}
			current = dirname(current);
		}
	}

	private ensureNpmProject(installRoot: string): void {
		if (!existsSync(installRoot)) {
			mkdirSync(installRoot, { recursive: true });
		}
		markPathIgnoredByCloudSync(installRoot);
		this.ensureGitIgnore(installRoot);
		const packageJsonPath = join(installRoot, "package.json");
		if (!existsSync(packageJsonPath)) {
			const pkgJson = { name: "pi-extensions", private: true };
			writeFileSync(packageJsonPath, JSON.stringify(pkgJson, null, 2), "utf-8");
		}
	}

	private ensureGitIgnore(dir: string): void {
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		const ignorePath = join(dir, ".gitignore");
		if (!existsSync(ignorePath)) {
			writeFileSync(ignorePath, "*\n!.gitignore\n", "utf-8");
		}
	}

	private spawnCommand(command: string, args: string[], options?: { cwd?: string }): ChildProcess {
		const env = getEnv();
		return spawnProcess(command, args, {
			cwd: options?.cwd,
			stdio: isStdoutTakenOver() ? ["ignore", 2, 2] : "inherit",
			env,
		});
	}

	/**
	 * Spawn a command whose output is read by pi. It cannot answer a prompt, so git and ssh must not
	 * ask: ssh opens the terminal directly and would draw its passphrase prompt over the TUI (#8417).
	 */
	private spawnCaptureCommand(
		command: string,
		args: string[],
		options?: { cwd?: string },
	): ChildProcessByStdio<null, Readable, Readable> {
		return spawnProcess(command, args, {
			cwd: options?.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: getNonInteractiveGitEnv(getEnv()),
		});
	}

	private runCommandCapture(
		command: string,
		args: string[],
		options?: { cwd?: string; timeoutMs?: number },
	): Promise<string> {
		return new Promise((resolvePromise, reject) => {
			const child = this.spawnCaptureCommand(command, args, options);
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			const timeout =
				typeof options?.timeoutMs === "number"
					? setTimeout(() => {
							timedOut = true;
							child.kill();
						}, options.timeoutMs)
					: undefined;

			child.stdout?.on("data", (data) => {
				stdout += data.toString();
			});
			child.stderr?.on("data", (data) => {
				stderr += data.toString();
			});
			child.once("error", (error) => {
				if (timeout) clearTimeout(timeout);
				reject(error);
			});
			child.once("close", (code, signal) => {
				if (timeout) clearTimeout(timeout);
				if (timedOut) {
					reject(new Error(`${command} ${args.join(" ")} timed out after ${options?.timeoutMs}ms`));
					return;
				}
				if (code === 0) {
					resolvePromise(stdout.trim());
					return;
				}
				const exitStatus = code === null ? `signal ${signal ?? "unknown"}` : `code ${code}`;
				reject(new Error(`${command} ${args.join(" ")} failed with ${exitStatus}: ${stderr || stdout}`));
			});
		});
	}

	private runCommand(
		command: string,
		args: string[],
		options?: { cwd?: string; captureOutput?: boolean },
	): Promise<void> {
		if (this.commandOutput === "capture" || options?.captureOutput) {
			return this.runCommandCaptured(command, args, options);
		}
		return new Promise((resolvePromise, reject) => {
			const child = this.spawnCommand(command, args, options);
			child.on("error", reject);
			child.on("exit", (code) => {
				if (code === 0) {
					resolvePromise();
				} else {
					reject(new Error(`${command} ${args.join(" ")} failed with code ${code}`));
				}
			});
		});
	}

	/**
	 * Run a command without touching the terminal: output is piped and git and ssh cannot prompt.
	 * Only the end of the output is kept, for the error message.
	 */
	private async runCommandCaptured(command: string, args: string[], options?: { cwd?: string }): Promise<void> {
		const child = spawnProcess(command, args, {
			cwd: options?.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: getNonInteractiveGitEnv(getEnv()),
		});
		let head = "";
		let tail = "";
		let totalChars = 0;
		const append = (chunk: Buffer) => {
			const text = chunk.toString();
			totalChars += text.length;
			if (head.length < CAPTURED_OUTPUT_HEAD_CHARS) {
				head += text.slice(0, CAPTURED_OUTPUT_HEAD_CHARS - head.length);
			}
			tail = (tail + text).slice(-CAPTURED_OUTPUT_TAIL_CHARS);
		};
		child.stdout.on("data", append);
		child.stderr.on("data", append);
		// Waits for the pipes too, but not for a background process an npm script left holding them.
		const code = await waitForChildProcess(child);
		if (code === 0) return;
		const overlap = CAPTURED_OUTPUT_HEAD_CHARS + tail.length - totalChars;
		const captured = (
			totalChars <= CAPTURED_OUTPUT_TAIL_CHARS
				? tail
				: overlap >= 0
					? `${head}${tail.slice(overlap)}`
					: `${head}\n... [truncated] ...\n${tail}`
		).trim();
		const hint = command === "git" && GIT_PROMPT_FAILURE.test(captured) ? `\n${GIT_CREDENTIALS_HINT}` : "";
		throw new Error(
			`${command} ${args.join(" ")} failed with code ${code}${captured ? `:\n${captured}` : ""}${hint}`,
		);
	}
}
