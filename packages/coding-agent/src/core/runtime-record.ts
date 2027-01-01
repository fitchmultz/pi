/**
 * The `pi.runtime` session entry: the build, packages, extensions and context files one session start
 * ran with. Core appends one before each `session_start` so later analysis can tell what was running
 * when. It is a plain custom entry, so it never enters model context.
 */

import { createHash } from "node:crypto";
import { getBuildInfo } from "../config.ts";
import type { Extension, ExtensionMode, ManagedHost, SessionStartEvent } from "./extensions/types.ts";
import { getLoadedCodeSources, type LoadedCodeSource, SourceFiles } from "./loaded-sources.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { getSourcePackageKey, hasPackageRoot, type SourceInfo, type SourceScope } from "./source-info.ts";

/** Custom entry type of the runtime record. */
export const RUNTIME_RECORD_ENTRY = "pi.runtime";

/** A package that supplied at least one loaded extension, skill, prompt template or theme. */
export interface RuntimeRecordPackage {
	/** Source as configured, such as `git:github.com/user/repo` or `npm:name@1.2.3`. */
	source: string;
	scope: SourceScope;
	/** Directory the package's resources were loaded from. */
	path: string;
	/** `version` of the `package.json` in `path`, if there is one, when the package's extension code was imported. */
	version?: string;
	/** Checked-out commit, if `path` is the root of a git checkout, when the package's extension code was imported. */
	commit?: string;
}

/** A loaded extension that no package supplied. */
export interface RuntimeRecordExtension {
	/** Entry file, or a name without a file such as `builtin:mcp` or `<inline:name>`. */
	path: string;
	/** Configured file in `packages`, or where it was found: `auto`, `local`, `cli`, `builtin` or `inline`. */
	source: string;
	scope: SourceScope;
	/** SHA-256 of the entry file's bytes when it was imported. Absent for names without a file. */
	sha256?: string;
}

/** A context file, such as `AGENTS.md`, that was loaded for the system prompt. */
export interface RuntimeRecordContextFile {
	path: string;
	/** UTF-8 byte length of the loaded text. */
	bytes: number;
	/** SHA-256 of the loaded text. */
	sha256: string;
}

/** `data` of a `pi.runtime` custom entry. */
export interface RuntimeRecordData {
	/** Format version of this record. */
	version: 1;
	/** Reason of the `session_start` event this record precedes, or `"restart"` when resuming from a managed restart handoff. */
	trigger: SessionStartEvent["reason"] | "restart";
	process: {
		pid: number;
		/** Run mode, as extensions see it in `ctx.mode`. */
		mode: ExtensionMode;
		/** Managed launcher that owns this worker. It stays the same when `pi restart` replaces the worker. */
		launcherPid?: number;
	};
	/** The running package, Node runtime and fork installer receipt, as `pi --build-info` prints them. */
	build: ReturnType<typeof getBuildInfo>;
	packages: RuntimeRecordPackage[];
	extensions: RuntimeRecordExtension[];
	contextFiles: RuntimeRecordContextFile[];
}

interface ManagedWorkerRuntime {
	pid: number;
	packageDir: string;
	packages: Array<{ path: string; commit: string }>;
}

// Keep only the private projection until the managed restart control directory is ready.
const managedWorkerRuntimes = new WeakMap<ManagedHost, ManagedWorkerRuntime>();

export function captureManagedWorkerRuntime(host: ManagedHost, data: RuntimeRecordData): void {
	managedWorkerRuntimes.set(host, {
		pid: data.process.pid,
		packageDir: data.build.package.path,
		packages: data.packages.flatMap(({ path, commit }) => (commit === undefined ? [] : [{ path, commit }])),
	});
}

export function takeManagedWorkerRuntime(host: ManagedHost): ManagedWorkerRuntime | undefined {
	const data = managedWorkerRuntimes.get(host);
	managedWorkerRuntimes.delete(host);
	return data;
}

/** Describe what a session start runs with: this process and build, and what `resourceLoader` loaded. */
export async function describeRuntime(
	start: Pick<RuntimeRecordData, "trigger" | "process">,
	resourceLoader: ResourceLoader,
	extensions: readonly Extension[],
): Promise<RuntimeRecordData> {
	const loadedPackages = new Map<string, LoadedCodeSource[]>();
	const loadedExtensions = new Map<string, LoadedCodeSource>();
	for (const source of getLoadedCodeSources(extensions)) {
		if (source.kind === "extension") {
			loadedExtensions.set(source.path, source);
			continue;
		}
		const generations = loadedPackages.get(source.path) ?? [];
		// Trust can admit another entry after preloading one from this package. The journal
		// distinguishes generations only when their recorded package provenance differs.
		if (
			!generations.some(
				({ loaded }) => loaded.version === source.loaded.version && loaded.commit === source.loaded.commit,
			)
		) {
			generations.push(source);
			loadedPackages.set(source.path, generations);
		}
	}
	const packageSources = [
		...extensions.map((extension) => extension.sourceInfo),
		...resourceLoader.getSkills().skills.map((skill) => skill.sourceInfo),
		...resourceLoader.getPrompts().prompts.map((prompt) => prompt.sourceInfo),
		...resourceLoader.getThemes().themes.flatMap((theme) => theme.sourceInfo ?? []),
	].filter(hasPackageRoot);
	const packagePaths = new Map(packageSources.map((info) => [getSourcePackageKey(info), info]));
	const [packages, looseExtensions] = await Promise.all([
		Promise.all(
			[...packagePaths.values()].flatMap((info) =>
				(loadedPackages.get(info.baseDir) ?? [undefined]).map((source) => describePackage(info, source)),
			),
		),
		Promise.all(
			extensions
				.filter((extension) => !hasPackageRoot(extension.sourceInfo))
				.map((extension) => describeExtension(extension, loadedExtensions.get(extension.resolvedPath))),
		),
	]);
	return {
		version: 1,
		...start,
		build: getBuildInfo(),
		packages,
		extensions: looseExtensions,
		contextFiles: resourceLoader.getAgentsFiles().agentsFiles.map(({ path, content }) => ({
			path,
			bytes: Buffer.byteLength(content),
			sha256: createHash("sha256").update(content).digest("hex"),
		})),
	};
}

/** A package as its extension code was imported, or as it is on disk now when it supplied no extension. */
async function describePackage(
	{ source, scope, baseDir }: SourceInfo & { baseDir: string },
	imported: LoadedCodeSource | undefined,
): Promise<RuntimeRecordPackage> {
	const { version, commit } =
		imported?.loaded ?? (await new SourceFiles({ kind: "package", path: baseDir }).readPackageProvenance());
	return {
		source,
		scope,
		path: baseDir,
		...(version === undefined ? {} : { version }),
		...(commit === undefined ? {} : { commit }),
	};
}

/** An extension that no package supplied, as its entry file was imported. */
async function describeExtension(
	{ resolvedPath, sourceInfo }: Extension,
	imported: LoadedCodeSource | undefined,
): Promise<RuntimeRecordExtension> {
	const { source, scope } = sourceInfo;
	return {
		path: resolvedPath,
		source,
		scope,
		...(imported?.loaded ?? (await new SourceFiles({ kind: "extension", path: resolvedPath }).readIdentity())),
	};
}
