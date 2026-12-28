// The hint added to a "not found" error: the nearest existing parent and its entries closest to the missing name.

import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "../env/index.ts";

/** How many entry names a hint lists. */
const LISTED_ENTRIES = 12;

async function pathExists(env: ExecutionEnv, path: string, context: Context): Promise<boolean> {
	const result = await env.exists(path, context);
	return result.ok && result.value;
}

async function parentDir(env: ExecutionEnv, path: string, context: Context): Promise<string | undefined> {
	const joined = await env.joinPath([path, ".."], context);
	return joined.ok ? joined.value : undefined;
}

function basenameAfter(path: string, parent: string): string {
	const trimmed = path.replace(/[/\\]+$/, "");
	const sep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	if (sep !== -1) {
		return trimmed.slice(sep + 1);
	}
	if (trimmed.startsWith(parent)) {
		return trimmed.slice(parent.length + (/[/\\]$/.test(parent) ? 0 : 1));
	}
	return trimmed;
}

function compareNames(a: string, b: string): number {
	if (a < b) {
		return -1;
	}
	return a > b ? 1 : 0;
}

/**
 * `message` followed by a line that tells what exists near the missing `absolutePath`: its nearest existing
 * parent and the names in it closest to the first missing part. The message alone when the path exists or no
 * parent does. Called only after a failure, so a successful call pays nothing.
 */
export async function withMissingPathHint(
	env: ExecutionEnv,
	message: string,
	absolutePath: string,
	context: Context,
): Promise<string> {
	if (await pathExists(env, absolutePath, context)) {
		return message;
	}
	let missing = absolutePath;
	let parent = await parentDir(env, missing, context);
	if (parent === undefined || parent === missing) {
		return message;
	}
	while (!(await pathExists(env, parent, context))) {
		const next = await parentDir(env, parent, context);
		if (next === undefined || next === parent) {
			return message;
		}
		missing = parent;
		parent = next;
	}
	const found = `${message}\nNearest existing parent: ${parent}.`;
	const listed = await env.listDir(parent, context);
	if (!listed.ok) {
		return found;
	}
	const entries = listed.value.map((entry) => entry.name);
	if (entries.length === 0) {
		return `${found} It has no entries.`;
	}
	const wanted = basenameAfter(missing, parent);
	const closest = entries
		.map((name) => ({ name, distance: editDistance(wanted.toLowerCase(), name.toLowerCase()) }))
		.sort((a, b) => (a.distance !== b.distance ? a.distance - b.distance : compareNames(a.name, b.name)))
		.slice(0, LISTED_ENTRIES)
		.map((entry) => entry.name)
		.join(", ");
	return entries.length > LISTED_ENTRIES
		? `${found} Closest of its ${entries.length} entries to "${wanted}": ${closest}.`
		: `${found} Its entries: ${closest}.`;
}

/** Levenshtein distance: the single-character insertions, deletions and substitutions that turn `a` into `b`. */
function editDistance(a: string, b: string): number {
	let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const current: number[] = [i];
		for (let j = 1; j <= b.length; j++) {
			const deletion = (previous[j] ?? 0) + 1;
			const insertion = (current[j - 1] ?? 0) + 1;
			const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
			current[j] = Math.min(deletion, insertion, substitution);
		}
		previous = current;
	}
	return previous[b.length] ?? 0;
}
