import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { detectCapabilities, getTerminalColorMode, type TerminalColorMode } from "@earendil-works/pi-tui/primitives";
import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME } from "../config.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { loadThemeFromPath, type Theme } from "./theme/theme.ts";

export type { ResourceCollision, ResourceDiagnostic } from "./diagnostics.ts";

import { isChangeWorkingDirFactory } from "../extensions/change-working-dir/index.ts";
import {
	canonicalizePath,
	getPathComparisonKey,
	isLocalPath,
	isPathWithin,
	pathsEqual,
	resolvePath,
} from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { createEventBus, type EventBus, stageEventBus } from "./event-bus.ts";
import {
	createExtensionRuntime,
	type ExtensionCache,
	loadExtensionFromFactory,
	loadExtensionsCached,
	selectExtensionCache,
	stageExtensionCache,
} from "./extensions/loader.ts";
import type {
	Extension,
	ExtensionFactory,
	ExtensionRuntime,
	InlineExtension,
	LoadExtensionsResult,
} from "./extensions/types.ts";
import { findGitPaths } from "./footer-data-provider.ts";
import {
	type PackageCommandOutput,
	type PackageInstallFailure,
	PackageResolver,
	type PathMetadata,
	type ProgressCallback,
	type ResolvedPaths,
	type ResolvedResource,
} from "./package-resolver.ts";
import type { PromptTemplate } from "./prompt-templates.ts";
import { loadPromptTemplates } from "./prompt-templates.ts";
import { isExternalChangeWorkingDirSourceInfo } from "./session-cwd.ts";
import { SettingsManager } from "./settings-manager.ts";
import type { Skill } from "./skills.ts";
import { isMcpSkillsPath, loadSkills } from "./skills.ts";
import {
	BUILTIN_PATH_PREFIX,
	createSourceInfo,
	getResourcePathKey,
	getSyntheticPathSource,
	hasPackageRoot,
	isSyntheticPath,
	ResourcePathCache,
	type SourceInfo,
} from "./source-info.ts";
import { resetTimings } from "./timings.ts";
import { ProjectTrustStore } from "./trust-manager.ts";
import type { WorkingSession, WorkingSessionLaunch } from "./working-session.ts";

export interface ResourceExtensionPaths {
	skillPaths?: Array<{ path: string; metadata: PathMetadata }>;
	promptPaths?: Array<{ path: string; metadata: PathMetadata }>;
	themePaths?: Array<{ path: string; metadata: PathMetadata }>;
}

export interface ResourceLoaderReloadOptions {
	resolveProjectTrust?: (input: { extensionsResult: LoadExtensionsResult }) => Promise<boolean>;
	/** Restore native selection before discovery; settings follow file reload but precede factories. */
	workingSession?: WorkingSession;
	/** Native owners can prepare resources without passing conversation history. */
	workingSessionPolicy?: Pick<WorkingSession, "cwd" | "launch" | "settings" | "settingsLayers" | "flags">;
}

const HOST_PROVIDED_EXTENSION_PACKAGES = new Set([
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"@mariozechner/pi-agent-core",
	"@mariozechner/pi-ai",
	"@mariozechner/pi-coding-agent",
	"@mariozechner/pi-tui",
	"@sinclair/typebox",
	"typebox",
]);

function collectExtensionPackageWarnings(
	extensionPaths: string[],
	resources: ResolvedResource[],
): Array<{ path: string; warning: string }> {
	const warnings: Array<{ path: string; warning: string }> = [];
	const selected = new Set(extensionPaths);
	const packageRoots = new Set(
		resources
			.filter(({ path }) => selected.has(path))
			.map(({ metadata }) => metadata.packageRoot)
			.filter((packageRoot): packageRoot is string => packageRoot !== undefined),
	);
	for (const packageRoot of packageRoots) {
		const packageJsonPath = join(packageRoot, "package.json");
		if (!existsSync(packageJsonPath)) continue;
		const manifest: unknown = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8")));
		if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
			continue;
		}
		const dependencies = "dependencies" in manifest ? manifest.dependencies : undefined;
		if (typeof dependencies !== "object" || dependencies === null || Array.isArray(dependencies)) {
			continue;
		}
		const hostDependencies = Object.keys(dependencies)
			.filter((name) => HOST_PROVIDED_EXTENSION_PACKAGES.has(name))
			.sort();
		if (hostDependencies.length === 0) continue;
		warnings.push({
			path: packageJsonPath,
			warning: `Host-provided extension packages must be declared in peerDependencies with a "*" range, not dependencies: ${hostDependencies.join(", ")}. Installed copies can bypass the extension loader and create duplicate runtime modules.`,
		});
	}
	return warnings;
}

function setExplicitExtensionMetadata(metadataByPath: Map<string, PathMetadata>, resources: ResolvedResource[]): void {
	for (const { path, metadata, enabled } of resources) {
		if (!enabled) continue;
		const packageSource = metadata.packageSource ?? (metadata.packageRoot ? metadata.source : undefined);
		metadataByPath.set(path, {
			source: "cli",
			scope: "temporary",
			origin: "top-level",
			...(packageSource ? { packageSource } : {}),
		});
	}
}

/** Describe a package that was skipped because it could not be installed, including how to drop it. */
function describePackageInstallFailure(failure: PackageInstallFailure): string {
	const hint =
		failure.scope === "temporary"
			? "Check the source and try again."
			: `Run "${APP_NAME} remove ${failure.source}${failure.scope === "project" ? " --local" : ""}" to remove it from settings.json.`;
	return `failed to install (${failure.message}). ${hint}`;
}

/** One-line startup warning for a package that could not be installed. */
export function formatPackageInstallWarning(failure: PackageInstallFailure): string {
	return `Extension package "${failure.source}": ${describePackageInstallFailure(failure)}`;
}

function collectPackageInstallWarnings(
	...failures: Array<PackageInstallFailure[] | undefined>
): Array<{ path: string; warning: string }> {
	return failures.flatMap((entries) =>
		(entries ?? []).map((failure) => ({ path: failure.source, warning: describePackageInstallFailure(failure) })),
	);
}

function mergeExtensionWarnings(
	result: LoadExtensionsResult,
	warnings: Array<{ path: string; warning: string }>,
): void {
	result.warnings = [
		...new Map([...(result.warnings ?? []), ...warnings].map((warning) => [warning.path, warning])).values(),
	];
}

type BuiltinExtension = Exclude<InlineExtension, ExtensionFactory>;

function isInlineChangeWorkingDir(input: InlineExtension): boolean {
	return isChangeWorkingDirFactory(typeof input === "function" ? input : input.factory);
}

// Migration bridge for DOT-290 and pi-fitch-kit's retiredPackageSources. Remove once
// active rollout manifests no longer reference the archived fitchmultz/pi-change-working-dir package.
function omitStandaloneChangeWorkingDir(
	paths: string[],
	resources: ResolvedResource[],
	cache = new ResourcePathCache(),
): string[] {
	const standalone = new Set(
		resources
			.filter(
				({ enabled, path, metadata }) => enabled && isExternalChangeWorkingDirSourceInfo({ path, ...metadata }),
			)
			.map(({ path }) => cache.key(path)),
	);
	return standalone.size === 0 ? paths : paths.filter((path) => !standalone.has(cache.key(path)));
}

/** Built-in extensions supply the code of `builtin:<name>` extension paths (see `InlineExtension`). */
export function isBuiltinExtension(input: InlineExtension): input is BuiltinExtension {
	return typeof input !== "function" && input.builtin === true;
}

/**
 * Leave out replaceable extensions (see `InlineExtension`) that share a tool, command, or flag name
 * with another extension. For example, a third-party MCP extension that registers `/mcp` replaces
 * the built-in MCP extension instead of both connecting the same servers.
 */
function omitReplacedExtensions(
	extensions: Extension[],
	warnings?: Array<{ path: string; warning: string }>,
): Extension[] {
	const names = (extension: Extension) => [
		...[...extension.tools.keys()].map((name) => `tool:${name}`),
		...[...extension.commands.keys()].map((name) => `command:${name}`),
		...[...extension.flags.keys()].map((name) => `flag:${name}`),
	];
	const taken = new Map(
		extensions
			.filter((extension) => !extension.replaceable)
			.flatMap((extension) => names(extension).map((name) => [name, extension] as const)),
	);
	return extensions.filter((extension) => {
		if (!extension.replaceable) return true;
		const replacement = names(extension)
			// /cwd alone doesn't replace change_dir; if only /cwd collides, omit built-in /cwd below.
			.filter((name) => extension.path !== `${BUILTIN_PATH_PREFIX}change-working-dir` || name !== "command:cwd")
			.map((name) => ({ name, extension: taken.get(name) }))
			.find((value): value is { name: string; extension: Extension } => value.extension !== undefined);
		if (!replacement) {
			if (extension.path === `${BUILTIN_PATH_PREFIX}change-working-dir`) {
				const cwdOwner = taken.get("command:cwd");
				if (cwdOwner && extension.commands.delete("cwd")) {
					warnings?.push({
						path: extension.path,
						warning: `Extension ${cwdOwner.path} registers command \`/cwd\`, so built-in extension \`change-working-dir\` kept \`change_dir\` and omitted its \`/cwd\` command.`,
					});
				}
			}
			return true;
		}
		for (const unsubscribe of extension.factorySubscriptions ?? []) unsubscribe();
		if (extension.path.startsWith(BUILTIN_PATH_PREFIX)) {
			const builtinName = extension.path.slice(BUILTIN_PATH_PREFIX.length);
			const [kind, rawName] = replacement.name.split(":", 2);
			const registeredName = kind === "command" ? `/${rawName}` : kind === "flag" ? `--${rawName}` : rawName;
			warnings?.push({
				path: extension.path,
				warning: `Extension ${replacement.extension.path} registers ${kind} \`${registeredName}\`, so built-in extension \`${builtinName}\` was not loaded. To use \`${builtinName}\`, run \`pi config\` and make sure it is enabled under Built-in extensions, then disable or remove the existing extension. We recommend only having one or the other loaded at a time.`,
			});
		}
		return false;
	});
}

type ContextFile = { path: string; content: string };
export type ScopedContextTargets = ReadonlyMap<string, "read" | "work">;

export interface ResourceLoader {
	/** Complete persistence also requires honoring reload({ workingSession }) under saved settings. */
	getWorkingSessionResources?(): Omit<WorkingSessionLaunch, "agentDir" | "trustProject" | "offline">;
	getEventBus?(): EventBus;
	getExtensions(): LoadExtensionsResult;
	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] };
	getThemes(): { themes: Theme[]; diagnostics: ResourceDiagnostic[] };
	getAgentsFiles(): { agentsFiles: Array<{ path: string; content: string }> };
	/** Discover instructions for one batch of local targets without changing the startup context. */
	readonly loadScopedContextFiles?:
		| ((targets: ScopedContextTargets) => { files: ContextFile[]; missing: ReadonlySet<string> })
		| undefined;
	getSystemPrompt(): string | undefined;
	getSystemPromptSource(): { path: string } | undefined;
	getAppendSystemPrompt(): string[];
	getAppendSystemPromptSources(): Array<{ path: string }>;
	extendResources(paths: ResourceExtensionPaths): void;
	reload(options?: ResourceLoaderReloadOptions): Promise<void>;
}

function resolvePromptInput(input: string | undefined, description: string): string | undefined {
	if (!input) {
		return undefined;
	}

	if (existsSync(input)) {
		try {
			return stripBom(readFileSync(input, "utf-8"));
		} catch (error) {
			console.error(chalk.yellow(`Warning: Could not read ${description} file ${input}: ${error}`));
			return input;
		}
	}

	return input;
}

export const CONTEXT_FILE_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;

function loadContextFileFromDir(dir: string, allow?: (path: string) => boolean): ContextFile | null {
	for (const filename of CONTEXT_FILE_NAMES) {
		const filePath = join(dir, filename);
		if (existsSync(filePath)) {
			try {
				if ((allow && !allow(filePath)) || !statSync(filePath).isFile()) {
					continue;
				}
				return {
					path: filePath,
					content: stripBom(readFileSync(filePath, "utf-8")),
				};
			} catch (error) {
				console.error(chalk.yellow(`Warning: Could not read ${filePath}: ${error}`));
			}
		}
	}
	return null;
}

/**
 * The main repo's context file that a nested linked worktree's own copy shadows: both
 * occupy the same logical repository scope, so loading both applies that context twice. Returns
 * undefined when nothing is shadowed, leaving normal ancestor inheritance alone.
 *
 * Returned canonicalized (realpath), because `git worktree add` writes the `.git`
 * file's `gitdir:` target in realpath form while cwd may still be symlinked
 * (macOS `/tmp` -> `/private/tmp`).
 */
function findShadowedContextFile(cwd: string, load: (dir: string) => ContextFile | null): string | undefined {
	const gitPaths = findGitPaths(cwd);
	if (!gitPaths) return undefined;
	const commonGitDir = canonicalizePath(gitPaths.commonGitDir);
	const worktreeRoot = canonicalizePath(gitPaths.repoDir);
	const mainRepoRoot = dirname(commonGitDir);
	// False for an ordinary repo, where the two are the same dir, and for a sibling
	// worktree (`git worktree add ../feat`), whose main repo is not an ancestor.
	if (!isPathWithin(mainRepoRoot, worktreeRoot) || pathsEqual(worktreeRoot, mainRepoRoot)) return undefined;
	// dirname of the common git dir is the main worktree root only when that dir is
	// itself checked out from the same repo. In a bare layout (`proj/.bare` +
	// `proj/main`) it is just the directory holding `.bare`, which tracks nothing; a
	// submodule's gitdir has no `commondir`, so it lands under `.git/modules`.
	if (!pathsEqual(canonicalizePath(join(mainRepoRoot, ".git")), commonGitDir)) return undefined;
	const worktreeContextFile = load(worktreeRoot);
	return worktreeContextFile ? join(mainRepoRoot, basename(worktreeContextFile.path)) : undefined;
}

export function loadProjectContextFiles(options: {
	cwd: string;
	agentDir: string;
}): Array<{ path: string; content: string }> {
	return loadContextFiles(resolvePath(options.cwd), loadContextFileFromDir(resolvePath(options.agentDir)));
}

function loadContextFiles(
	resolvedCwd: string,
	globalContext?: ContextFile | null,
	load: (dir: string) => ContextFile | null = loadContextFileFromDir,
	root?: string,
): ContextFile[] {
	const contextFiles: ContextFile[] = [];
	// Keyed by real path and platform casing: the agent dir can name an ancestor's
	// file through a symlink or, on Windows, in different casing (`C:\Temp\demo`
	// vs `C:\Temp\Demo`), and the same file must be injected only once.
	const seenPathKeys = new Set<string>();

	if (globalContext) {
		contextFiles.push(globalContext);
		seenPathKeys.add(getResourcePathKey(globalContext.path));
	}

	const ancestorContextFiles: Array<{ path: string; content: string }> = [];

	const shadowedContextFile = findShadowedContextFile(resolvedCwd, load);
	let currentDir = resolvedCwd;

	while (true) {
		const contextFile = load(currentDir);
		// Compare the directory's real path, not the file's: a worktree AGENTS.md that
		// symlinks to the main repo's file resolves to the shadowed path itself.
		const isShadowed =
			shadowedContextFile !== undefined &&
			contextFile !== null &&
			pathsEqual(join(canonicalizePath(currentDir), basename(contextFile.path)), shadowedContextFile);
		if (contextFile && !isShadowed) {
			const pathKey = getResourcePathKey(contextFile.path);
			if (!seenPathKeys.has(pathKey)) {
				ancestorContextFiles.unshift(contextFile);
				seenPathKeys.add(pathKey);
			}
		}

		if (root && pathsEqual(currentDir, root)) break;
		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) break;
		currentDir = parentDir;
	}

	contextFiles.push(...ancestorContextFiles);

	return contextFiles;
}

/** A copied .git file must not grant trust. Git records the reverse link in the common directory. */
export function instructionCheckout(directory: string) {
	const paths = findGitPaths(directory);
	if (!paths) return undefined;
	try {
		const root = realpathSync.native(paths.repoDir);
		const common = realpathSync.native(paths.commonGitDir);
		const marker = join(root, ".git");
		if (!pathsEqual(marker, common)) {
			const gitDir = realpathSync.native(dirname(paths.headPath));
			if (!pathsEqual(dirname(gitDir), join(common, "worktrees"))) return undefined;
			const backlinkPath = join(gitDir, "gitdir");
			if (!statSync(backlinkPath).isFile()) return undefined;
			const backlink = readFileSync(backlinkPath, "utf8").trimEnd();
			if (!pathsEqual(realpathSync.native(resolve(gitDir, backlink)), marker)) return undefined;
		}
		return { root, common };
	} catch {
		return undefined;
	}
}

/** Resolve a trusted linked worktree root when workspace is a sibling checkout or a non-git container/trusted parent. */
function linkedInstructionRoot(
	workspace: string,
	directory: string,
	trust: ReturnType<ProjectTrustStore["snapshot"]>,
): string | undefined {
	const target = instructionCheckout(directory);
	if (!target) return undefined;
	const checkout = instructionCheckout(workspace);
	if (checkout) {
		if (pathsEqual(checkout.root, target.root) || !pathsEqual(checkout.common, target.common)) return undefined;
		return target.root;
	}
	// Workspace is not itself a Git repo: allow verified linked worktrees whose main checkout lives in
	// the workspace or holds a saved trust grant (unless the main checkout is explicitly denied).
	if (pathsEqual(join(target.root, ".git"), target.common)) return undefined;
	const main = dirname(target.common);
	const mainTrust = trust(main);
	if (mainTrust?.decision === false) return undefined;
	return isPathWithin(workspace, main) || mainTrust?.decision === true ? target.root : undefined;
}

/** Reuse startup precedence and worktree handling, but only read trusted scopes, once per batch. */
function loadScopedFiles(targets: ScopedContextTargets, cwd: string, agentDir: string, settings: SettingsManager) {
	const files = new Map<string, ContextFile>();
	const missing = new Set<string>();
	const cache = new Map<string, ContextFile | null>();
	const workspace = canonicalizePath(cwd);
	const always = settings.getDefaultProjectTrust() === "always";
	let trust: ReturnType<ProjectTrustStore["snapshot"]>;
	try {
		trust = new ProjectTrustStore(agentDir).snapshot();
	} catch {
		// A malformed trust file must not grant access or turn a successful read into an error.
		return { files: [], missing };
	}
	for (const [directory, intent] of targets) {
		const decision = trust(directory);
		if (decision?.decision === false) continue;
		const root = isPathWithin(workspace, directory)
			? workspace
			: (decision?.path ?? linkedInstructionRoot(workspace, directory, trust));
		// An incidental read of downloaded sources is not a request to adopt their instructions.
		if (!root && (intent === "read" || !always)) continue;
		const load = (dir: string): ContextFile | null => {
			if (root && !isPathWithin(root, dir)) return null;
			if (cache.has(dir)) return cache.get(dir) ?? null;
			if (decision && trust(dir)?.decision === false) return null;
			const file = loadContextFileFromDir(dir, (path) => {
				const destination = canonicalizePath(path);
				if (pathsEqual(path, destination)) return true;
				const saved = trust(destination);
				return saved?.decision ?? isPathWithin(root ?? dir, destination);
			});
			cache.set(dir, file);
			if (!file) missing.add(getPathComparisonKey(dir));
			return file;
		};
		// Sibling scopes may deliberately link to one shared file. Each still needs its own scope label.
		for (const file of loadContextFiles(directory, null, load, root))
			files.set(getPathComparisonKey(dirname(file.path)), file);
	}
	return { files: [...files.values()], missing };
}

export interface DefaultResourceLoaderOptions {
	cwd: string;
	agentDir: string;
	settingsManager?: SettingsManager;
	eventBus?: EventBus;
	/** Where git and npm output goes when packages are installed or refreshed. Default `inherit`. */
	packageCommandOutput?: PackageCommandOutput;
	/** Called when packages are installed or refreshed, e.g. to show `Installing npm:foo...`. */
	onPackageProgress?: ProgressCallback;
	additionalExtensionPaths?: string[];
	additionalSkillPaths?: string[];
	additionalPromptTemplatePaths?: string[];
	additionalThemePaths?: string[];
	extensionFactories?: InlineExtension[];
	/** @internal One-shot CLI commands exit before creating a session or runtime record. */
	trackLoadedSources?: boolean;
	noExtensions?: boolean;
	/** Built-in extensions not to load, by name (such as `mcp`), even when settings or `-e` enable them. */
	disabledBuiltinExtensions?: string[];
	noSkills?: boolean;
	noPromptTemplates?: boolean;
	noThemes?: boolean;
	noContextFiles?: boolean;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
		prompts: PromptTemplate[];
		diagnostics: ResourceDiagnostic[];
	};
	themesOverride?: (base: { themes: Theme[]; diagnostics: ResourceDiagnostic[] }) => {
		themes: Theme[];
		diagnostics: ResourceDiagnostic[];
	};
	agentsFilesOverride?: (base: { agentsFiles: Array<{ path: string; content: string }> }) => {
		agentsFiles: Array<{ path: string; content: string }>;
	};
	systemPromptOverride?: (base: string | undefined) => string | undefined;
	appendSystemPromptOverride?: (base: string[]) => string[];
}

export class DefaultResourceLoader implements ResourceLoader {
	private cwd: string;
	private agentDir: string;
	private settingsManager: SettingsManager;
	private eventBus: EventBus;
	private packageManager: PackageResolver;
	private readonly options: DefaultResourceLoaderOptions;
	private additionalExtensionPaths: string[];
	private additionalSkillPaths: string[];
	private additionalPromptTemplatePaths: string[];
	private additionalThemePaths: string[];
	private extensionFactories: InlineExtension[];
	private builtinExtensions: Map<string, BuiltinExtension>;
	private noExtensions: boolean;
	private disabledBuiltinExtensions: Set<string>;
	private noSkills: boolean;
	private noPromptTemplates: boolean;
	private noThemes: boolean;
	private noContextFiles: boolean;
	private systemPromptSource?: string;
	private appendSystemPromptSource?: string[];
	private extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	private skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	private promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
		prompts: PromptTemplate[];
		diagnostics: ResourceDiagnostic[];
	};
	private themesOverride?: (base: { themes: Theme[]; diagnostics: ResourceDiagnostic[] }) => {
		themes: Theme[];
		diagnostics: ResourceDiagnostic[];
	};
	private agentsFilesOverride?: (base: { agentsFiles: Array<{ path: string; content: string }> }) => {
		agentsFiles: Array<{ path: string; content: string }>;
	};
	private systemPromptOverride?: (base: string | undefined) => string | undefined;
	private appendSystemPromptOverride?: (base: string[]) => string[];

	private extensionsResult: LoadExtensionsResult;
	private skills: Skill[];
	private skillDiagnostics: ResourceDiagnostic[];
	private prompts: PromptTemplate[];
	private promptDiagnostics: ResourceDiagnostic[];
	private themes: Theme[];
	private themeDiagnostics: ResourceDiagnostic[];
	private agentsFiles: Array<{ path: string; content: string }>;
	private systemPrompt?: string;
	private systemPromptSourcePath?: string;
	private appendSystemPrompt: string[];
	private appendSystemPromptSourcePaths: Array<string | undefined>;
	private lastSkillPaths: string[];
	private extensionSkillSourceInfos: Map<string, SourceInfo>;
	private extensionPromptSourceInfos: Map<string, SourceInfo>;
	private extensionThemeSourceInfos: Map<string, SourceInfo>;
	private resourceMetadataByPath: Map<string, PathMetadata>;
	private lastPromptPaths: string[];
	private lastThemePaths: string[];
	private loaded: boolean;

	constructor(options: DefaultResourceLoaderOptions) {
		this.options = options;
		this.cwd = resolvePath(options.cwd);
		this.agentDir = resolvePath(options.agentDir);
		this.settingsManager = options.settingsManager ?? SettingsManager.create(this.cwd, this.agentDir);
		this.eventBus = options.eventBus ?? createEventBus();
		const factories = options.extensionFactories ?? [];
		this.extensionFactories = factories.filter((input) => !isBuiltinExtension(input));
		this.builtinExtensions = new Map(factories.filter(isBuiltinExtension).map((input) => [input.name, input]));
		this.packageManager = new PackageResolver({
			cwd: this.cwd,
			agentDir: this.agentDir,
			settingsManager: this.settingsManager,
			builtinExtensions: [...this.builtinExtensions.keys()],
			commandOutput: options.packageCommandOutput,
		});
		this.packageManager.setProgressCallback(options.onPackageProgress);
		this.additionalExtensionPaths = options.additionalExtensionPaths ?? [];
		this.additionalSkillPaths = options.additionalSkillPaths ?? [];
		this.additionalPromptTemplatePaths = options.additionalPromptTemplatePaths ?? [];
		this.additionalThemePaths = options.additionalThemePaths ?? [];
		this.noExtensions = options.noExtensions ?? false;
		this.disabledBuiltinExtensions = new Set(options.disabledBuiltinExtensions);
		this.noSkills = options.noSkills ?? false;
		this.noPromptTemplates = options.noPromptTemplates ?? false;
		this.noThemes = options.noThemes ?? false;
		this.noContextFiles = options.noContextFiles ?? false;
		this.systemPromptSource = options.systemPrompt;
		this.appendSystemPromptSource = options.appendSystemPrompt;
		this.extensionsOverride = options.extensionsOverride;
		this.skillsOverride = options.skillsOverride;
		this.promptsOverride = options.promptsOverride;
		this.themesOverride = options.themesOverride;
		this.agentsFilesOverride = options.agentsFilesOverride;
		this.systemPromptOverride = options.systemPromptOverride;
		this.appendSystemPromptOverride = options.appendSystemPromptOverride;

		this.extensionsResult = { extensions: [], errors: [], runtime: createExtensionRuntime() };
		this.skills = [];
		this.skillDiagnostics = [];
		this.prompts = [];
		this.promptDiagnostics = [];
		this.themes = [];
		this.themeDiagnostics = [];
		this.agentsFiles = [];
		this.appendSystemPrompt = [];
		this.appendSystemPromptSourcePaths = [];
		this.lastSkillPaths = [];
		this.extensionSkillSourceInfos = new Map();
		this.extensionPromptSourceInfos = new Map();
		this.extensionThemeSourceInfos = new Map();
		this.resourceMetadataByPath = new Map();
		this.lastPromptPaths = [];
		this.lastThemePaths = [];
		this.loaded = false;
	}

	getExtensions(): LoadExtensionsResult {
		return this.extensionsResult;
	}

	getEventBus(): EventBus {
		return this.eventBus;
	}

	getWorkingSessionResources(): Omit<WorkingSessionLaunch, "agentDir" | "trustProject" | "offline"> {
		return {
			extensions: this.additionalExtensionPaths.map((path) =>
				isLocalPath(path) ? this.resolveResourcePath(path) : path,
			),
			skills: this.additionalSkillPaths.map((path) => this.resolveResourcePath(path)),
			prompts: this.additionalPromptTemplatePaths.map((path) => this.resolveResourcePath(path)),
			themes: this.additionalThemePaths.map((path) => this.resolveResourcePath(path)),
			noExtensions: this.noExtensions,
			disabledBuiltinExtensions: [...this.disabledBuiltinExtensions],
			noSkills: this.noSkills,
			noPromptTemplates: this.noPromptTemplates,
			noThemes: this.noThemes,
			noContextFiles: this.noContextFiles,
			systemPrompt:
				this.systemPromptSource === undefined
					? undefined
					: (this.systemPromptSourcePath ?? this.systemPromptSource),
			appendSystemPrompt: this.appendSystemPromptSource?.map(
				(source, index) => this.appendSystemPromptSourcePaths[index] ?? source,
			),
		};
	}

	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
		return { skills: this.skills, diagnostics: this.skillDiagnostics };
	}

	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] } {
		return { prompts: this.prompts, diagnostics: this.promptDiagnostics };
	}

	getThemes(): { themes: Theme[]; diagnostics: ResourceDiagnostic[] } {
		return { themes: this.themes, diagnostics: this.themeDiagnostics };
	}

	getAgentsFiles(): { agentsFiles: Array<{ path: string; content: string }> } {
		return { agentsFiles: this.agentsFiles };
	}

	/** Refresh only the default loader's global entry, retaining each snapshot's local files. */
	static refreshGlobalContext(
		loader: ResourceLoader,
		base: { contextFiles: ContextFile[] },
		run?: { contextFiles: ContextFile[] },
		contextFilesReplaced = false,
	): boolean {
		if (
			!(loader instanceof DefaultResourceLoader) ||
			loader.getAgentsFiles !== DefaultResourceLoader.prototype.getAgentsFiles ||
			loader.noContextFiles ||
			loader.agentsFilesOverride
		) {
			return false;
		}
		const next = loadContextFileFromDir(loader.agentDir);
		const isGlobal = (file: ContextFile) => dirname(file.path) === loader.agentDir;
		const first = base.contextFiles[0];
		const previous = first && isGlobal(first) ? first : undefined;
		if (previous?.path === next?.path && previous?.content === next?.content) return false;

		const refresh = (files: ContextFile[], index = 0) =>
			files.toSpliced(index, files[index] && isGlobal(files[index]) ? 1 : 0, ...(next ? [{ ...next }] : []));
		// A handler may reorder the files, replace the global entry or filter it out for this run.
		if (run) {
			let index = 0;
			if (previous) {
				index = run.contextFiles.findIndex(
					(file) => file.path === previous.path && file.content === previous.content,
				);
				if (index < 0) return false;
			} else {
				// An explicit replacement can be empty even when the inherited list was empty too.
				if (contextFilesReplaced) return false;
				// No inherited global entry to match: don't insert a new one through a filtered list.
				const paths = new Set(run.contextFiles.map((file) => file.path));
				if (run.contextFiles.some(isGlobal) || base.contextFiles.some((file) => !paths.has(file.path)))
					return false;
			}
			run.contextFiles = refresh(run.contextFiles, index);
		}
		// A working-session restore can have a different global entry from the freshly loaded one.
		base.contextFiles = refresh(base.contextFiles);
		loader.agentsFiles = refresh(loader.agentsFiles);
		return true;
	}

	get loadScopedContextFiles(): ResourceLoader["loadScopedContextFiles"] {
		// An SDK override owns the context list. Don't bypass its filtering on local tool calls.
		if (this.noContextFiles || this.agentsFilesOverride || !this.settingsManager.isProjectTrusted()) return undefined;
		return (targets) => loadScopedFiles(targets, this.cwd, this.agentDir, this.settingsManager);
	}

	getSystemPrompt(): string | undefined {
		return this.systemPrompt;
	}

	getSystemPromptSource(): { path: string } | undefined {
		return this.systemPromptSourcePath ? { path: this.systemPromptSourcePath } : undefined;
	}

	getAppendSystemPrompt(): string[] {
		return this.appendSystemPrompt;
	}

	getAppendSystemPromptSources(): Array<{ path: string }> {
		return this.appendSystemPromptSourcePaths.flatMap((path) => (path ? [{ path }] : []));
	}

	extendResources(paths: ResourceExtensionPaths): void {
		const skillPaths = this.normalizeExtensionPaths(paths.skillPaths ?? []);
		const promptPaths = this.normalizeExtensionPaths(paths.promptPaths ?? []);
		const themePaths = this.normalizeExtensionPaths(paths.themePaths ?? []);

		for (const entry of skillPaths) {
			const metadata = isMcpSkillsPath(this.agentDir, entry.path)
				? { ...entry.metadata, source: "mcp" }
				: entry.metadata;
			this.extensionSkillSourceInfos.set(entry.path, createSourceInfo(entry.path, metadata));
		}
		for (const entry of promptPaths) {
			this.extensionPromptSourceInfos.set(entry.path, createSourceInfo(entry.path, entry.metadata));
		}
		for (const entry of themePaths) {
			this.extensionThemeSourceInfos.set(entry.path, createSourceInfo(entry.path, entry.metadata));
		}

		if (skillPaths.length > 0) {
			this.lastSkillPaths = this.mergePaths(
				this.lastSkillPaths,
				skillPaths.map((entry) => entry.path),
			);
			this.updateSkillsFromPaths(this.lastSkillPaths, this.resourceMetadataByPath);
		}

		if (promptPaths.length > 0) {
			this.lastPromptPaths = this.mergePaths(
				this.lastPromptPaths,
				promptPaths.map((entry) => entry.path),
			);
			this.updatePromptsFromPaths(this.lastPromptPaths, this.resourceMetadataByPath);
		}

		if (themePaths.length > 0) {
			this.lastThemePaths = this.mergePaths(
				this.lastThemePaths,
				themePaths.map((entry) => entry.path),
			);
			this.updateThemesFromPaths(this.lastThemePaths, this.resourceMetadataByPath);
		}
	}

	async loadProjectTrustExtensions(
		paths = new ResourcePathCache(),
		cache?: ExtensionCache,
	): Promise<LoadExtensionsResult> {
		// Bootstrap with user/global and temporary CLI extensions, excluding project-local discovery.
		this.settingsManager.setProjectTrusted(false);
		await this.settingsManager.reload();
		return this.loadPreTrustExtensionSet(paths, cache);
	}

	/** Only the unmodified default loader can prepare an isolated replacement. */
	static async prepareReload(loader: ResourceLoader, settingsManager: SettingsManager) {
		const { native, reload } = getResourceLoaderMethods(loader);
		const current = loader.getExtensions().runtime;
		const base = native && loader instanceof DefaultResourceLoader ? loader : undefined;
		const session = base && settingsManager.stageReload();
		let separate: typeof session;
		let target = loader;
		const discard = () => {
			session?.discard();
			separate?.discard();
			const runtime = target.getExtensions().runtime;
			if (runtime !== current) runtime.invalidate();
		};
		try {
			if (!base || !session) {
				await settingsManager.reload();
				await reload.call(loader);
				return { discard };
			}

			if (base.settingsManager !== settingsManager) {
				separate = base.settingsManager.stageReload();
				await session.settings.reload();
			}
			const events = stageEventBus(base.eventBus);
			const draft = new DefaultResourceLoader({
				...base.options,
				...base.getWorkingSessionResources(),
				additionalExtensionPaths: base.additionalExtensionPaths,
				additionalSkillPaths: base.additionalSkillPaths,
				additionalPromptTemplatePaths: base.additionalPromptTemplatePaths,
				additionalThemePaths: base.additionalThemePaths,
				settingsManager: (separate ?? session).settings,
				eventBus: events.bus,
			});
			target = draft;
			const imports = stageExtensionCache(draft.cwd, draft.options.trackLoadedSources !== false);
			await draft.reloadResources(undefined, imports.cache);
			return {
				discard,
				publish() {
					session.commit();
					separate?.commit();
					Object.assign(base, draft, {
						options: base.options,
						settingsManager: base.settingsManager,
						packageManager: base.packageManager,
						eventBus: base.eventBus,
					});
					events.commit();
					imports.publish();
				},
			};
		} catch (error) {
			discard();
			throw error;
		}
	}

	async reload(options?: ResourceLoaderReloadOptions): Promise<void> {
		const imports = this.loaded
			? stageExtensionCache(this.cwd, this.options.trackLoadedSources !== false)
			: undefined;
		await this.reloadResources(options, imports?.cache);
		imports?.publish();
	}

	private async reloadResources(options?: ResourceLoaderReloadOptions, cache?: ExtensionCache): Promise<void> {
		resetTimings("extensions");

		const saved = options?.workingSession ?? options?.workingSessionPolicy;
		if (saved) {
			if (
				!pathsEqual(resolvePath(saved.cwd), this.cwd) ||
				(saved.launch && !pathsEqual(resolvePath(saved.launch.agentDir), this.agentDir))
			)
				throw new Error("Working session and supplied resource loader directories disagree");
			if (saved.launch) {
				const launch = saved.launch;
				if (launch.trustProject !== undefined) this.settingsManager.setProjectTrusted(launch.trustProject);
				this.additionalExtensionPaths = launch.extensions;
				this.additionalSkillPaths = launch.skills;
				this.additionalPromptTemplatePaths = launch.prompts;
				this.additionalThemePaths = launch.themes;
				this.noExtensions = launch.noExtensions ?? false;
				this.disabledBuiltinExtensions = new Set(launch.disabledBuiltinExtensions);
				this.noSkills = launch.noSkills ?? false;
				this.noPromptTemplates = launch.noPromptTemplates ?? false;
				this.noThemes = launch.noThemes ?? false;
				this.noContextFiles = launch.noContextFiles ?? false;
				this.systemPromptSource = launch.systemPrompt;
				this.appendSystemPromptSource = launch.appendSystemPrompt;
			}
		}
		const paths = new ResourcePathCache();
		let preTrustExtensions: LoadExtensionsResult | undefined;
		if (options?.resolveProjectTrust && !saved) {
			// The trust callback can start another session. The final pass must still share
			// the package snapshots and module generation of the code already preloaded.
			cache ??= selectExtensionCache(this.cwd, this.options.trackLoadedSources !== false);
			preTrustExtensions = await this.loadProjectTrustExtensions(paths, cache);
			const projectTrusted = await options.resolveProjectTrust({ extensionsResult: preTrustExtensions });
			this.settingsManager.setProjectTrusted(projectTrusted);
		}

		// reload() preserves SettingsManager.projectTrusted and reloads settings for that trust state.
		await this.settingsManager.reload();
		if (saved) this.settingsManager.restoreWorkingSession(saved.settings, saved.settingsLayers);
		const { resolvedPaths, cliExtensionPaths } = await this.resolveResources(paths);
		const installWarnings = collectPackageInstallWarnings(
			resolvedPaths.installFailures,
			cliExtensionPaths.installFailures,
		);
		// Kept on the instance so post-reload passes (extendResources) can still resolve package metadata.
		this.resourceMetadataByPath = new Map();
		const metadataByPath = this.resourceMetadataByPath;

		this.extensionSkillSourceInfos = new Map();
		this.extensionPromptSourceInfos = new Map();
		this.extensionThemeSourceInfos = new Map();

		// Helper to extract enabled paths and store metadata
		const getEnabledResources = (resources: ResolvedResource[]): ResolvedResource[] => {
			for (const r of resources) {
				if (!metadataByPath.has(r.path)) {
					metadataByPath.set(r.path, r.metadata);
				}
			}
			return resources.filter((r) => r.enabled);
		};

		const getEnabledPaths = (resources: ResolvedResource[]): string[] =>
			getEnabledResources(resources).map((r) => r.path);
		const enabledExtensions = getEnabledPaths(resolvedPaths.extensions);
		const enabledSkillResources = getEnabledResources(resolvedPaths.skills);
		const enabledPrompts = getEnabledPaths(resolvedPaths.prompts);
		const enabledThemes = getEnabledPaths(resolvedPaths.themes);

		const enabledSkills = enabledSkillResources.map((resource) => this.mapSkillPath(resource, metadataByPath, paths));

		setExplicitExtensionMetadata(metadataByPath, cliExtensionPaths.extensions);
		for (const r of cliExtensionPaths.skills) {
			if (!metadataByPath.has(r.path)) {
				metadataByPath.set(r.path, { source: "cli", scope: "temporary", origin: "top-level" });
			}
		}

		const cliEnabledExtensions = getEnabledPaths(cliExtensionPaths.extensions);
		const cliEnabledSkills = getEnabledPaths(cliExtensionPaths.skills);
		const cliEnabledPrompts = getEnabledPaths(cliExtensionPaths.prompts);
		const cliEnabledThemes = getEnabledPaths(cliExtensionPaths.themes);

		const rawExtensionPaths = (
			this.noExtensions ? cliEnabledExtensions : this.mergePaths(cliEnabledExtensions, enabledExtensions, paths)
		).filter(
			(path) =>
				!path.startsWith(BUILTIN_PATH_PREFIX) ||
				!this.disabledBuiltinExtensions.has(path.slice(BUILTIN_PATH_PREFIX.length)),
		);
		const suppressExternalChangeWorkingDir =
			(this.builtinExtensions.has("change-working-dir") &&
				rawExtensionPaths.includes(`${BUILTIN_PATH_PREFIX}change-working-dir`)) ||
			this.extensionFactories.some(isInlineChangeWorkingDir);
		const extensionPaths = suppressExternalChangeWorkingDir
			? omitStandaloneChangeWorkingDir(
					rawExtensionPaths,
					[...resolvedPaths.extensions, ...cliExtensionPaths.extensions],
					paths,
				)
			: rawExtensionPaths;

		const packageWarnings = collectExtensionPackageWarnings(extensionPaths, [
			...resolvedPaths.extensions,
			...cliExtensionPaths.extensions,
		]);
		const extensionsResult = await this.loadFinalExtensionSet(extensionPaths, preTrustExtensions, paths, cache);
		mergeExtensionWarnings(extensionsResult, [...installWarnings, ...packageWarnings]);
		for (const p of this.additionalExtensionPaths) {
			if (isLocalPath(p)) {
				const resolved = this.resolveResourcePath(p);
				if (!existsSync(resolved)) {
					extensionsResult.errors.push({ path: resolved, error: `Extension path does not exist: ${resolved}` });
				}
			}
		}
		this.extensionsResult = extensionsResult;
		if (this.extensionsOverride) this.extensionsResult = this.extensionsOverride(extensionsResult);
		this.applyExtensionSourceInfo(
			this.extensionsResult.extensions,
			metadataByPath,
			new Set(preTrustExtensions?.extensions),
		);

		const skillPaths = this.noSkills
			? this.mergePaths(cliEnabledSkills, this.additionalSkillPaths, paths)
			: this.mergePaths([...cliEnabledSkills, ...enabledSkills], this.additionalSkillPaths, paths);

		this.lastSkillPaths = skillPaths;
		this.updateSkillsFromPaths(skillPaths, metadataByPath, paths);
		for (const p of this.additionalSkillPaths) {
			if (isLocalPath(p)) {
				const resolved = this.resolveResourcePath(p);
				if (!paths.stat(resolved) && !this.skillDiagnostics.some((d) => d.path === resolved)) {
					this.skillDiagnostics.push({ type: "error", message: "Skill path does not exist", path: resolved });
				}
			}
		}

		const promptPaths = this.noPromptTemplates
			? this.mergePaths(cliEnabledPrompts, this.additionalPromptTemplatePaths, paths)
			: this.mergePaths([...cliEnabledPrompts, ...enabledPrompts], this.additionalPromptTemplatePaths, paths);

		this.lastPromptPaths = promptPaths;
		this.updatePromptsFromPaths(promptPaths, metadataByPath);
		for (const p of this.additionalPromptTemplatePaths) {
			if (isLocalPath(p)) {
				const resolved = this.resolveResourcePath(p);
				if (!existsSync(resolved) && !this.promptDiagnostics.some((d) => d.path === resolved)) {
					this.promptDiagnostics.push({
						type: "error",
						message: "Prompt template path does not exist",
						path: resolved,
					});
				}
			}
		}

		const themePaths = this.noThemes
			? this.mergePaths(cliEnabledThemes, this.additionalThemePaths, paths)
			: this.mergePaths([...cliEnabledThemes, ...enabledThemes], this.additionalThemePaths, paths);

		this.lastThemePaths = themePaths;
		this.updateThemesFromPaths(themePaths, metadataByPath);
		for (const p of this.additionalThemePaths) {
			const resolved = this.resolveResourcePath(p);
			if (!existsSync(resolved) && !this.themeDiagnostics.some((d) => d.path === resolved)) {
				this.themeDiagnostics.push({ type: "error", message: "Theme path does not exist", path: resolved });
			}
		}

		const agentsFiles = {
			agentsFiles: this.noContextFiles
				? []
				: loadProjectContextFiles({
						cwd: this.cwd,
						agentDir: this.agentDir,
					}),
		};
		const resolvedAgentsFiles = this.agentsFilesOverride ? this.agentsFilesOverride(agentsFiles) : agentsFiles;
		this.agentsFiles = resolvedAgentsFiles.agentsFiles;

		const systemPromptSource = this.systemPromptSource ?? this.discoverSystemPromptFile();
		const baseSystemPrompt = resolvePromptInput(systemPromptSource, "system prompt");
		this.systemPrompt = this.systemPromptOverride ? this.systemPromptOverride(baseSystemPrompt) : baseSystemPrompt;
		this.systemPromptSourcePath =
			systemPromptSource && existsSync(systemPromptSource) ? resolvePath(systemPromptSource) : undefined;

		let appendSources = this.appendSystemPromptSource;
		if (!appendSources) {
			const discoveredAppendSystemPromptFile = this.discoverAppendSystemPromptFile();
			appendSources = discoveredAppendSystemPromptFile ? [discoveredAppendSystemPromptFile] : [];
		}
		const baseAppend = appendSources
			.map((s) => resolvePromptInput(s, "append system prompt"))
			.filter((s): s is string => s !== undefined);
		this.appendSystemPrompt = this.appendSystemPromptOverride
			? this.appendSystemPromptOverride(baseAppend)
			: baseAppend;
		this.appendSystemPromptSourcePaths = appendSources.map((source) =>
			existsSync(source) ? resolvePath(source) : undefined,
		);
		this.loaded = true;
	}

	private async resolveResources(
		paths: ResourcePathCache,
	): Promise<{ resolvedPaths: ResolvedPaths; cliExtensionPaths: ResolvedPaths }> {
		const resolvedPaths = await this.packageManager.resolve(undefined, paths);
		const cliExtensionPaths = await this.packageManager.resolveExtensionSources(
			this.additionalExtensionPaths,
			{ temporary: true },
			paths,
		);
		return { resolvedPaths, cliExtensionPaths };
	}

	private async loadPreTrustExtensionSet(
		paths: ResourcePathCache,
		cache?: ExtensionCache,
	): Promise<LoadExtensionsResult> {
		const { resolvedPaths, cliExtensionPaths } = await this.resolveResources(paths);
		const enabledExtensions = resolvedPaths.extensions.filter((r) => r.enabled).map((r) => r.path);
		const cliEnabledExtensions = cliExtensionPaths.extensions.filter((r) => r.enabled).map((r) => r.path);
		const deferExternalChangeWorkingDir =
			(this.builtinExtensions.has("change-working-dir") &&
				!this.disabledBuiltinExtensions.has("change-working-dir")) ||
			this.extensionFactories.some(isInlineChangeWorkingDir);
		// Built-in extensions wait for the final pass: project settings can disable them, and a loaded
		// extension cannot be unloaded. External `pi-change-working-dir` waits alongside it so an active
		// built-in replacement never collides with a preloaded event-bus responder during rollout.
		const enabled = (
			this.noExtensions ? cliEnabledExtensions : this.mergePaths(cliEnabledExtensions, enabledExtensions, paths)
		).filter((path) => !path.startsWith(BUILTIN_PATH_PREFIX));
		const resources = [...resolvedPaths.extensions, ...cliExtensionPaths.extensions];
		const extensionPaths = deferExternalChangeWorkingDir
			? omitStandaloneChangeWorkingDir(enabled, resources, paths)
			: enabled;
		const metadataByPath = new Map(resolvedPaths.extensions.map(({ path, metadata }) => [path, metadata]));
		setExplicitExtensionMetadata(metadataByPath, cliExtensionPaths.extensions);
		const packageWarnings = collectExtensionPackageWarnings(extensionPaths, resources);
		const installWarnings = collectPackageInstallWarnings(
			resolvedPaths.installFailures,
			cliExtensionPaths.installFailures,
		);
		const extensionsResult = await loadExtensionsCached(
			extensionPaths,
			this.cwd,
			this.eventBus,
			undefined,
			(path) => this.findSourceInfoForPath(path, undefined, metadataByPath),
			cache ?? selectExtensionCache(this.cwd, this.options.trackLoadedSources !== false),
		);
		mergeExtensionWarnings(extensionsResult, [...installWarnings, ...packageWarnings]);
		const inlineExtensions = await this.loadExtensionFactories(extensionsResult.runtime);
		extensionsResult.extensions.push(...inlineExtensions.extensions);
		extensionsResult.errors.push(...inlineExtensions.errors);
		const replacementWarnings: Array<{ path: string; warning: string }> = [];
		extensionsResult.extensions = omitReplacedExtensions(extensionsResult.extensions, replacementWarnings);
		this.applyExtensionSourceInfo(extensionsResult.extensions, metadataByPath);
		mergeExtensionWarnings(extensionsResult, replacementWarnings);
		return extensionsResult;
	}

	private resolveExtensionLoadPath(path: string): string {
		return isSyntheticPath(path) ? path : resolvePath(path, this.cwd);
	}

	/** Load extension paths: files from disk and `builtin:<name>` paths from the built-in extensions. */
	private async loadExtensionPaths(
		paths: string[],
		runtime: ExtensionRuntime | undefined,
		cache: ExtensionCache | undefined,
	): Promise<LoadExtensionsResult> {
		const isBuiltinPath = (path: string) => path.startsWith(BUILTIN_PATH_PREFIX);
		const diskPaths = paths.filter((path) => !isBuiltinPath(path));
		const result = await loadExtensionsCached(
			diskPaths,
			this.cwd,
			this.eventBus,
			runtime,
			(path) => this.findSourceInfoForPath(path, undefined, this.resourceMetadataByPath),
			cache ?? selectExtensionCache(this.cwd, this.options.trackLoadedSources !== false),
		);
		for (const path of paths.filter(isBuiltinPath)) {
			const builtin = this.builtinExtensions.get(path.slice(BUILTIN_PATH_PREFIX.length));
			if (!builtin) {
				result.errors.push({ path, error: `Unknown built-in extension: ${path}` });
				continue;
			}
			try {
				const extension = await loadExtensionFromFactory(
					builtin.factory,
					this.cwd,
					this.eventBus,
					result.runtime,
					path,
				);
				extension.hidden = true;
				extension.replaceable = builtin.replaceable === true;
				result.extensions.push(extension);
			} catch (error) {
				result.errors.push({ path, error: error instanceof Error ? error.message : "failed to load extension" });
			}
		}
		return result;
	}

	private async loadFinalExtensionSet(
		extensionPaths: string[],
		preTrustExtensions: LoadExtensionsResult | undefined,
		paths: ResourcePathCache,
		cache: ExtensionCache | undefined,
	): Promise<LoadExtensionsResult> {
		const key = (path: string) => paths.key(this.resolveExtensionLoadPath(path));
		// Without a pre-trust pass nothing is preloaded, and inline extensions load here.
		const preloaded = preTrustExtensions?.extensions ?? [];
		const preloadedByPath = new Map(
			preloaded
				.filter((extension) => !extension.path.startsWith("<inline:"))
				.map((extension) => [paths.key(extension.resolvedPath), extension]),
		);
		const failedPreloadPaths = new Set((preTrustExtensions?.errors ?? []).map((error) => key(error.path)));
		const remainingPaths = extensionPaths.filter((path) => {
			const pathKey = key(path);
			return !preloadedByPath.has(pathKey) && !failedPreloadPaths.has(pathKey);
		});
		const remainingExtensions = await this.loadExtensionPaths(remainingPaths, preTrustExtensions?.runtime, cache);
		const loadedByPath = new Map(preloadedByPath);
		for (const extension of remainingExtensions.extensions) {
			loadedByPath.set(paths.key(extension.resolvedPath), extension);
		}

		const inlineExtensions = preTrustExtensions
			? { extensions: preloaded.filter((extension) => extension.path.startsWith("<inline:")), errors: [] }
			: await this.loadExtensionFactories(remainingExtensions.runtime);
		const orderedExtensions = extensionPaths
			.map((path) => loadedByPath.get(key(path)))
			.filter((extension): extension is Extension => extension !== undefined);
		orderedExtensions.push(...inlineExtensions.extensions);

		const replacementWarnings: Array<{ path: string; warning: string }> = [];
		const extensionsResult: LoadExtensionsResult = {
			extensions: omitReplacedExtensions(orderedExtensions, replacementWarnings),
			errors: [...(preTrustExtensions?.errors ?? []), ...remainingExtensions.errors, ...inlineExtensions.errors],
			warnings: [...(preTrustExtensions?.warnings ?? []), ...(remainingExtensions.warnings ?? [])],
			runtime: remainingExtensions.runtime,
		};
		mergeExtensionWarnings(extensionsResult, replacementWarnings);
		this.addExtensionConflictDiagnostics(extensionsResult);
		return extensionsResult;
	}

	private addExtensionConflictDiagnostics(extensionsResult: LoadExtensionsResult): void {
		// Detect extension conflicts (tools, commands, flags with same names from different extensions)
		// Keep all extensions loaded. Conflicts are reported as diagnostics, and precedence is handled by load order.
		const conflicts = this.detectExtensionConflicts(extensionsResult.extensions);
		for (const conflict of conflicts) {
			extensionsResult.errors.push({ path: conflict.path, error: conflict.message });
		}
	}

	private mapSkillPath(
		resource: ResolvedResource,
		metadataByPath: Map<string, PathMetadata>,
		paths: ResourcePathCache,
	): string {
		if (resource.metadata.source !== "auto" && resource.metadata.origin !== "package") {
			return resource.path;
		}
		if (!paths.stat(resource.path)?.isDirectory()) return resource.path;
		const skillFile = join(resource.path, "SKILL.md");
		if (paths.stat(skillFile)) {
			if (!metadataByPath.has(skillFile)) {
				metadataByPath.set(skillFile, resource.metadata);
			}
			return skillFile;
		}
		return resource.path;
	}

	private normalizeExtensionPaths(
		entries: Array<{ path: string; metadata: PathMetadata }>,
	): Array<{ path: string; metadata: PathMetadata }> {
		return entries.map((entry) => {
			const metadata = entry.metadata.baseDir
				? { ...entry.metadata, baseDir: this.resolveResourcePath(entry.metadata.baseDir) }
				: entry.metadata;
			return {
				path: this.resolveResourcePath(entry.path),
				metadata,
			};
		});
	}

	private updateSkillsFromPaths(
		skillPaths: string[],
		metadataByPath?: Map<string, PathMetadata>,
		paths?: ResourcePathCache,
	): void {
		let skillsResult: { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
		if (this.noSkills && skillPaths.length === 0) {
			skillsResult = { skills: [], diagnostics: [] };
		} else {
			skillsResult = loadSkills(
				{
					cwd: this.cwd,
					agentDir: this.agentDir,
					skillPaths,
					includeDefaults: false,
				},
				paths,
			);
		}
		const resolvedSkills = this.skillsOverride ? this.skillsOverride(skillsResult) : skillsResult;
		this.skills = resolvedSkills.skills.map((skill) => ({
			...skill,
			sourceInfo:
				this.findSourceInfoForPath(skill.filePath, this.extensionSkillSourceInfos, metadataByPath) ??
				skill.sourceInfo ??
				this.getDefaultSourceInfoForPath(skill.filePath),
		}));
		this.skillDiagnostics = resolvedSkills.diagnostics;
	}

	private updatePromptsFromPaths(promptPaths: string[], metadataByPath?: Map<string, PathMetadata>): void {
		let promptsResult: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] };
		if (this.noPromptTemplates && promptPaths.length === 0) {
			promptsResult = { prompts: [], diagnostics: [] };
		} else {
			const loaded = loadPromptTemplates({
				cwd: this.cwd,
				agentDir: this.agentDir,
				promptPaths,
				includeDefaults: false,
			});
			const deduped = this.dedupePrompts(loaded.templates);
			promptsResult = {
				prompts: deduped.prompts,
				diagnostics: [...loaded.diagnostics, ...deduped.diagnostics],
			};
		}
		const resolvedPrompts = this.promptsOverride ? this.promptsOverride(promptsResult) : promptsResult;
		this.prompts = resolvedPrompts.prompts.map((prompt) => ({
			...prompt,
			sourceInfo:
				this.findSourceInfoForPath(prompt.filePath, this.extensionPromptSourceInfos, metadataByPath) ??
				prompt.sourceInfo ??
				this.getDefaultSourceInfoForPath(prompt.filePath),
		}));
		this.promptDiagnostics = resolvedPrompts.diagnostics;
	}

	private updateThemesFromPaths(themePaths: string[], metadataByPath?: Map<string, PathMetadata>): void {
		let themesResult: { themes: Theme[]; diagnostics: ResourceDiagnostic[] };
		if (this.noThemes && themePaths.length === 0) {
			themesResult = { themes: [], diagnostics: [] };
		} else {
			// Theme construction only needs trueColor, so skip the unrelated tmux hyperlink probe.
			const colorMode = getTerminalColorMode({
				...detectCapabilities(() => false),
				...this.settingsManager.getTerminalCapabilityOverrides(),
			});
			const loaded = this.loadThemes(themePaths, false, colorMode);
			const deduped = this.dedupeThemes(loaded.themes);
			themesResult = { themes: deduped.themes, diagnostics: [...loaded.diagnostics, ...deduped.diagnostics] };
		}
		const resolvedThemes = this.themesOverride ? this.themesOverride(themesResult) : themesResult;
		this.themes = resolvedThemes.themes.map((theme) => {
			const sourcePath = theme.sourcePath;
			theme.sourceInfo = sourcePath
				? (this.findSourceInfoForPath(sourcePath, this.extensionThemeSourceInfos, metadataByPath) ??
					theme.sourceInfo ??
					this.getDefaultSourceInfoForPath(sourcePath))
				: theme.sourceInfo;
			return theme;
		});
		this.themeDiagnostics = resolvedThemes.diagnostics;
	}

	private applyExtensionSourceInfo(
		extensions: Extension[],
		metadataByPath: Map<string, PathMetadata>,
		preloaded?: ReadonlySet<Extension>,
	): void {
		for (const extension of extensions) {
			const info =
				this.findSourceInfoForPath(extension.path, undefined, metadataByPath) ??
				this.getDefaultSourceInfoForPath(extension.path);
			const initialRoot = hasPackageRoot(extension.sourceInfo) ? extension.sourceInfo.baseDir : undefined;
			const root = hasPackageRoot(info) ? info.baseDir : undefined;
			// Trust can change discovery without re-running a preloaded factory.
			if (!preloaded?.has(extension) || initialRoot === root) extension.sourceInfo = info;
			for (const command of extension.commands.values()) {
				command.sourceInfo = extension.sourceInfo;
			}
			for (const tool of extension.tools.values()) {
				tool.sourceInfo = extension.sourceInfo;
			}
		}
	}

	private findSourceInfoForPath(
		resourcePath: string,
		extraSourceInfos?: Map<string, SourceInfo>,
		metadataByPath?: Map<string, PathMetadata>,
	): SourceInfo | undefined {
		if (!resourcePath) {
			return undefined;
		}

		if (isSyntheticPath(resourcePath)) {
			return this.getDefaultSourceInfoForPath(resourcePath);
		}

		const normalizedResourcePath = resolve(resourcePath);
		if (extraSourceInfos) {
			for (const [sourcePath, sourceInfo] of extraSourceInfos.entries()) {
				if (isPathWithin(sourcePath, normalizedResourcePath)) {
					return { ...sourceInfo, path: resourcePath };
				}
			}
		}

		if (metadataByPath) {
			const exact = metadataByPath.get(normalizedResourcePath) ?? metadataByPath.get(resourcePath);
			if (exact) {
				return createSourceInfo(resourcePath, exact);
			}

			for (const [sourcePath, metadata] of metadataByPath.entries()) {
				if (isPathWithin(sourcePath, normalizedResourcePath)) {
					return createSourceInfo(resourcePath, metadata);
				}
			}
		}

		return undefined;
	}

	private getDefaultSourceInfoForPath(filePath: string): SourceInfo {
		const syntheticSource = getSyntheticPathSource(filePath);
		if (syntheticSource) {
			return {
				path: filePath,
				source: syntheticSource,
				scope: "temporary",
				origin: "top-level",
			};
		}

		const normalizedPath = resolve(filePath);
		const agentRoots = [
			join(this.agentDir, "skills"),
			join(this.agentDir, "prompts"),
			join(this.agentDir, "themes"),
			join(this.agentDir, "extensions"),
		];
		const projectRoots = [
			join(this.cwd, CONFIG_DIR_NAME, "skills"),
			join(this.cwd, CONFIG_DIR_NAME, "prompts"),
			join(this.cwd, CONFIG_DIR_NAME, "themes"),
			join(this.cwd, CONFIG_DIR_NAME, "extensions"),
		];

		if (isMcpSkillsPath(this.agentDir, normalizedPath)) {
			return {
				path: filePath,
				source: "mcp",
				scope: "temporary",
				origin: "top-level",
				baseDir: join(this.agentDir, "mcp-skills"),
			};
		}

		for (const root of agentRoots) {
			if (this.isUnderPath(normalizedPath, root)) {
				return { path: filePath, source: "local", scope: "user", origin: "top-level", baseDir: root };
			}
		}

		for (const root of projectRoots) {
			if (this.isUnderPath(normalizedPath, root)) {
				return { path: filePath, source: "local", scope: "project", origin: "top-level", baseDir: root };
			}
		}

		return {
			path: filePath,
			source: "local",
			scope: "temporary",
			origin: "top-level",
			baseDir: statSync(normalizedPath).isDirectory() ? normalizedPath : resolve(normalizedPath, ".."),
		};
	}

	private mergePaths(primary: string[], additional: string[], paths = new ResourcePathCache()): string[] {
		const merged: string[] = [];
		const seen = new Set<string>();

		for (const p of [...primary, ...additional]) {
			const resolved = this.resolveResourcePath(p);
			const pathKey = paths.key(resolved);
			if (seen.has(pathKey)) continue;
			seen.add(pathKey);
			merged.push(resolved);
		}

		return merged;
	}

	private resolveResourcePath(p: string): string {
		return isSyntheticPath(p) ? p : resolvePath(p, this.cwd, { trim: true });
	}

	private loadThemes(
		paths: string[],
		includeDefaults: boolean,
		colorMode: TerminalColorMode,
	): {
		themes: Theme[];
		diagnostics: ResourceDiagnostic[];
	} {
		const themes: Theme[] = [];
		const diagnostics: ResourceDiagnostic[] = [];
		if (includeDefaults) {
			const defaultDirs = [join(this.agentDir, "themes"), join(this.cwd, CONFIG_DIR_NAME, "themes")];

			for (const dir of defaultDirs) {
				this.loadThemesFromDir(dir, themes, diagnostics, colorMode);
			}
		}

		for (const p of paths) {
			const resolved = this.resolveResourcePath(p);
			if (!existsSync(resolved)) {
				diagnostics.push({ type: "warning", message: "theme path does not exist", path: resolved });
				continue;
			}

			try {
				const stats = statSync(resolved);
				if (stats.isDirectory()) {
					this.loadThemesFromDir(resolved, themes, diagnostics, colorMode);
				} else if (stats.isFile() && resolved.endsWith(".json")) {
					this.loadThemeFromFile(resolved, themes, diagnostics, colorMode);
				} else {
					diagnostics.push({ type: "warning", message: "theme path is not a json file", path: resolved });
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : "failed to read theme path";
				diagnostics.push({ type: "warning", message, path: resolved });
			}
		}

		return { themes, diagnostics };
	}

	private loadThemesFromDir(
		dir: string,
		themes: Theme[],
		diagnostics: ResourceDiagnostic[],
		colorMode: TerminalColorMode,
	): void {
		if (!existsSync(dir)) {
			return;
		}

		try {
			const entries = readdirSync(dir, { withFileTypes: true });
			for (const entry of entries) {
				let isFile = entry.isFile();
				if (entry.isSymbolicLink()) {
					try {
						isFile = statSync(join(dir, entry.name)).isFile();
					} catch {
						continue;
					}
				}
				if (!isFile) {
					continue;
				}
				if (!entry.name.endsWith(".json")) {
					continue;
				}
				this.loadThemeFromFile(join(dir, entry.name), themes, diagnostics, colorMode);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to read theme directory";
			diagnostics.push({ type: "warning", message, path: dir });
		}
	}

	private loadThemeFromFile(
		filePath: string,
		themes: Theme[],
		diagnostics: ResourceDiagnostic[],
		colorMode: TerminalColorMode,
	): void {
		try {
			themes.push(loadThemeFromPath(filePath, colorMode));
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to load theme";
			diagnostics.push({ type: "warning", message, path: filePath });
		}
	}

	private async loadExtensionFactories(runtime: ExtensionRuntime): Promise<{
		extensions: Extension[];
		errors: Array<{ path: string; error: string }>;
	}> {
		const extensions: Extension[] = [];
		const errors: Array<{ path: string; error: string }> = [];

		for (const [index, input] of this.extensionFactories.entries()) {
			const isNamed = typeof input !== "function";
			const factory = isNamed ? input.factory : input;
			const extensionPath = `<inline:${isNamed ? input.name : index + 1}>`;
			try {
				const extension = await loadExtensionFromFactory(factory, this.cwd, this.eventBus, runtime, extensionPath);
				extension.hidden = isNamed && input.hidden;
				extension.replaceable = isNamed && input.replaceable === true;
				extensions.push(extension);
			} catch (error) {
				const message = error instanceof Error ? error.message : "failed to load extension";
				errors.push({ path: extensionPath, error: message });
			}
		}

		return { extensions, errors };
	}

	private dedupePrompts(prompts: PromptTemplate[]): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] } {
		const seen = new Map<string, PromptTemplate>();
		const diagnostics: ResourceDiagnostic[] = [];

		for (const prompt of prompts) {
			const existing = seen.get(prompt.name);
			if (existing) {
				diagnostics.push({
					type: "collision",
					message: `name "/${prompt.name}" collision`,
					path: prompt.filePath,
					collision: {
						resourceType: "prompt",
						name: prompt.name,
						winnerPath: existing.filePath,
						loserPath: prompt.filePath,
					},
				});
			} else {
				seen.set(prompt.name, prompt);
			}
		}

		return { prompts: Array.from(seen.values()), diagnostics };
	}

	private dedupeThemes(themes: Theme[]): { themes: Theme[]; diagnostics: ResourceDiagnostic[] } {
		const seen = new Map<string, Theme>();
		const diagnostics: ResourceDiagnostic[] = [];

		for (const t of themes) {
			const name = t.name ?? "unnamed";
			const existing = seen.get(name);
			if (existing) {
				diagnostics.push({
					type: "collision",
					message: `name "${name}" collision`,
					path: t.sourcePath,
					collision: {
						resourceType: "theme",
						name,
						winnerPath: existing.sourcePath ?? "<builtin>",
						loserPath: t.sourcePath ?? "<builtin>",
					},
				});
			} else {
				seen.set(name, t);
			}
		}

		return { themes: Array.from(seen.values()), diagnostics };
	}

	private discoverSystemPromptFile(): string | undefined {
		const projectPath = join(this.cwd, CONFIG_DIR_NAME, "SYSTEM.md");
		if (this.settingsManager.isProjectTrusted() && existsSync(projectPath)) {
			return projectPath;
		}

		const globalPath = join(this.agentDir, "SYSTEM.md");
		if (existsSync(globalPath)) {
			return globalPath;
		}

		return undefined;
	}

	private discoverAppendSystemPromptFile(): string | undefined {
		const projectPath = join(this.cwd, CONFIG_DIR_NAME, "APPEND_SYSTEM.md");
		if (this.settingsManager.isProjectTrusted() && existsSync(projectPath)) {
			return projectPath;
		}

		const globalPath = join(this.agentDir, "APPEND_SYSTEM.md");
		if (existsSync(globalPath)) {
			return globalPath;
		}

		return undefined;
	}

	private isUnderPath(target: string, root: string): boolean {
		const normalizedRoot = resolve(root);
		if (target === normalizedRoot) {
			return true;
		}
		const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
		return target.startsWith(prefix);
	}

	private detectExtensionConflicts(extensions: Extension[]): Array<{ path: string; message: string }> {
		const conflicts: Array<{ path: string; message: string }> = [];

		// Track which extension registered each tool and flag
		const toolOwners = new Map<string, string>();
		const flagOwners = new Map<string, string>();

		for (const ext of extensions) {
			// Check tools
			for (const toolName of ext.tools.keys()) {
				const existingOwner = toolOwners.get(toolName);
				if (existingOwner && existingOwner !== ext.path) {
					conflicts.push({
						path: ext.path,
						message: `Tool "${toolName}" conflicts with ${existingOwner}`,
					});
				} else {
					toolOwners.set(toolName, ext.path);
				}
			}

			// Check flags
			for (const flagName of ext.flags.keys()) {
				const existingOwner = flagOwners.get(flagName);
				if (existingOwner && existingOwner !== ext.path) {
					conflicts.push({
						path: ext.path,
						message: `Flag "--${flagName}" conflicts with ${existingOwner}`,
					});
				} else {
					flagOwners.set(flagName, ext.path);
				}
			}
		}

		return conflicts;
	}
}

const nativeMethods = {
	reload: DefaultResourceLoader.prototype.reload,
	getWorkingSessionResources: DefaultResourceLoader.prototype.getWorkingSessionResources,
};

/** Snapshot SDK callbacks once, before restore or reload invokes any host code. */
export function getResourceLoaderMethods(loader?: ResourceLoader) {
	const { getWorkingSessionResources, reload } = loader ?? nativeMethods;
	const native =
		!loader ||
		(Object.getPrototypeOf(loader) === DefaultResourceLoader.prototype &&
			reload === nativeMethods.reload &&
			getWorkingSessionResources === nativeMethods.getWorkingSessionResources);
	return { getWorkingSessionResources, reload, native };
}
