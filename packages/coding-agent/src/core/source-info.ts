import { type Stats, statSync } from "node:fs";
import { canonicalizePath, getPathComparisonKey } from "../utils/paths.ts";
import type { PathMetadata } from "./package-manager.ts";

export type SourceScope = "user" | "project" | "temporary";
export type SourceOrigin = "package" | "top-level";

export interface SourceInfo {
	path: string;
	source: string;
	scope: SourceScope;
	origin: SourceOrigin;
	baseDir?: string;
	/** A file listed directly in `packages`. Its baseDir is the parent, not a package root. */
	singleFilePackage?: boolean;
	changelogPath?: string;
	/** Package source when it differs from the resource's reported source. */
	packageSource?: string;
}

export function hasPackageRoot(info: SourceInfo | undefined): info is SourceInfo & { baseDir: string } {
	return info?.origin === "package" && !info.singleFilePackage && info.baseDir !== undefined;
}

export interface SourcePackageIdentity {
	source: string;
	scope: SourceScope;
}

export function getSourcePackageKey(identity: SourcePackageIdentity): string {
	return JSON.stringify({
		source: identity.source,
		scope: identity.scope,
	});
}

/** Prefix of built-in tool and extension paths, such as `builtin:read` or `builtin:mcp`. */
export const BUILTIN_PATH_PREFIX = "builtin:";

/**
 * Source of a path that names no file: `builtin` for `builtin:<name>`, or the prefix of an
 * angle-bracket path such as `inline` for `<inline:name>`. Undefined for file paths.
 */
export function getSyntheticPathSource(path: string): string | undefined {
	if (path.startsWith(BUILTIN_PATH_PREFIX)) return "builtin";
	if (path.startsWith("<") && path.endsWith(">")) return path.slice(1, -1).split(":")[0] || "temporary";
	return undefined;
}

export function isSyntheticPath(path: string): boolean {
	return path.startsWith(BUILTIN_PATH_PREFIX) || path.startsWith("<");
}

/** Key for deduplicating resource paths: synthetic paths as-is, file paths via realpath and platform casing. */
export function getResourcePathKey(path: string): string {
	return isSyntheticPath(path) ? path : getPathComparisonKey(canonicalizePath(path));
}

/** One discovery pass. A later reload must see changed symlinks and newly installed files. */
export class ResourcePathCache {
	private readonly keys = new Map<string, string>();
	private readonly stats = new Map<string, Stats | undefined>();

	key(path: string): string {
		let key = this.keys.get(path);
		if (key === undefined) {
			key = getResourcePathKey(path);
			this.keys.set(path, key);
		}
		return key;
	}

	stat(path: string): Stats | undefined {
		if (!this.stats.has(path)) {
			try {
				this.stats.set(path, statSync(path, { throwIfNoEntry: false }));
			} catch {
				// Match existsSync for inaccessible paths and non-directory ancestors.
				this.stats.set(path, undefined);
			}
		}
		return this.stats.get(path);
	}
}

export function createSourceInfo(path: string, metadata: PathMetadata): SourceInfo {
	return {
		path,
		source: metadata.source,
		scope: metadata.scope,
		origin: metadata.origin,
		baseDir: metadata.baseDir,
		...(metadata.singleFilePackage ? { singleFilePackage: true } : {}),
		...(metadata.changelogPath ? { changelogPath: metadata.changelogPath } : {}),
		...(metadata.packageSource ? { packageSource: metadata.packageSource } : {}),
	};
}

export function createSyntheticSourceInfo(
	path: string,
	options: {
		source: string;
		scope?: SourceScope;
		origin?: SourceOrigin;
		baseDir?: string;
		changelogPath?: string;
	},
): SourceInfo {
	return {
		path,
		source: options.source,
		scope: options.scope ?? "temporary",
		origin: options.origin ?? "top-level",
		baseDir: options.baseDir,
		...(options.changelogPath ? { changelogPath: options.changelogPath } : {}),
	};
}
