import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { findNodePackageDir } from "../config.ts";
import { canonicalizePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";

export interface PiManifest {
	extensions?: string[];
	skills?: string[];
	prompts?: string[];
	themes?: string[];
	changelogPath?: string;
}

const RESOURCE_FIELDS = ["extensions", "skills", "prompts", "themes"] as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readPiManifest(packageJsonPath: string): PiManifest | null {
	return readPackageManifest(packageJsonPath)?.pi ?? null;
}

export function localPackageSourceFromManifest(manifest: ReturnType<typeof readPackageManifest>): string | undefined {
	return manifest?.name ? `npm:${manifest.name}` : undefined;
}

/** Identify the package containing an extension entry, following symlinks to the entry's real location. */
export function getLocalPackageSourceForFile(filePath: string): string | undefined {
	const packageDir = findNodePackageDir(dirname(canonicalizePath(filePath)));
	return localPackageSourceFromManifest(readPackageManifest(join(packageDir, "package.json")));
}

export function readPackageManifest(packageJsonPath: string): { name?: string; pi?: PiManifest } | null {
	try {
		const pkg: unknown = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8")));
		if (!isObject(pkg)) {
			return null;
		}

		const name = typeof pkg.name === "string" ? pkg.name : undefined;
		if (!isObject(pkg.pi)) {
			return { name };
		}

		const manifest: PiManifest = {};
		for (const field of RESOURCE_FIELDS) {
			const entries = pkg.pi[field];
			if (Array.isArray(entries) && entries.every((entry) => typeof entry === "string")) {
				manifest[field] = entries;
			}
		}

		const changelogPath = pkg.pi.changelogPath;
		if (typeof changelogPath === "string") {
			manifest.changelogPath = changelogPath;
		}

		return { name, pi: manifest };
	} catch {
		return null;
	}
}
