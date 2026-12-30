/**
 * Ignore-file handling shared by installed-resource scans (packages, skills):
 * `.gitignore`-style rules from `.gitignore`, `.ignore` and `.fdignore` files,
 * with patterns from nested directories prefixed so they apply repo-wide.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type ignore from "ignore";

const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];

export type IgnoreMatcher = ReturnType<typeof ignore>;

export function toPosixPath(p: string): string {
	return p.split(sep).join("/");
}

function prefixIgnorePattern(line: string, prefix: string): string | null {
	const trimmed = line.trim();
	if (trimmed === "") {
		return null;
	}
	if (trimmed.startsWith("#") && !trimmed.startsWith("\\#")) {
		return null;
	}

	let pattern = line;
	let negated = false;

	if (pattern.startsWith("!")) {
		negated = true;
		pattern = pattern.slice(1);
	} else if (pattern.startsWith("\\!") && prefix !== "") {
		pattern = pattern.slice(1);
	}

	if (pattern.startsWith("/")) {
		pattern = pattern.slice(1);
	}

	const prefixed = `${prefix}${pattern}`;
	return negated ? `!${prefixed}` : prefixed;
}

export function addIgnoreRules(ig: IgnoreMatcher, dir: string, rootDir: string): void {
	const relativeDir = relative(rootDir, dir);
	const prefix = relativeDir !== "" ? `${toPosixPath(relativeDir)}/` : "";

	for (const filename of IGNORE_FILE_NAMES) {
		const ignorePath = join(dir, filename);
		if (!existsSync(ignorePath)) {
			continue;
		}
		try {
			const content = readFileSync(ignorePath, "utf-8");
			const patterns = content
				.split(/\r?\n/)
				.map((line) => prefixIgnorePattern(line, prefix))
				.filter((line): line is string => line !== null && line !== "");
			if (patterns.length > 0) {
				ig.add(patterns);
			}
		} catch {
			// Skip unreadable ignore files.
		}
	}
}
