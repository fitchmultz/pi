import {
	accessSync,
	constants,
	existsSync,
	type FSWatcher,
	lstatSync,
	readlinkSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, parse, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	type CodeSource,
	getPackageLinks,
	ignorePackageDirectory,
	isPackageCodeInput,
} from "../../core/loaded-sources.ts";
import { fileErrorCode } from "../../utils/atomic-file.ts";
import { closeWatcher, watchWithErrorHandler } from "../../utils/fs-watch.ts";
import { isPathWithin } from "../../utils/paths.ts";

const STALE_CHECK_INTERVAL_MS = 60_000;
const DEBOUNCE_MS = 500;

// The kernel follows an alias before applying a subsequent "..". Keep every intermediate
// link in the worklist so replacing it also invalidates the watch.
function followLink(path: string, files: Set<string>): void {
	const link = readlinkSync(path);
	const { root } = parse(link);
	let target = root === "" ? realpathSync.native(dirname(path)) : root;
	for (const part of link.slice(root.length).split(sep)) {
		if (part === ".." && !isPathWithin(target, path)) {
			// Removing the directory we are about to leave also breaks the link.
			files.add(target);
		}
		target = join(target, part);
		const info = lstatSync(target, { throwIfNoEntry: false });
		if (!info) {
			break; // Watch this missing segment before a later ".." can erase it.
		}
		if (info.isSymbolicLink()) {
			files.add(target);
			// Native resolution enforces the platform's link limit. A dangling link
			// stays in the worklist to watch its first missing component.
			if (!existsSync(target)) {
				break;
			}
			target = realpathSync.native(target);
			if (!statSync(target).isDirectory()) {
				break;
			}
		} else if (!info.isDirectory()) {
			break;
		}
	}
	files.add(target);
}

interface DirectoryWatch {
	root: string;
	target: string;
	alias: string;
	unresolved: ReadonlySet<string> | undefined;
}

function ignored({ root, alias, target, unresolved }: DirectoryWatch, name: string): boolean {
	// Node's recursive walker follows file links and can throw ENOTDIR for the whole tree.
	// Leave unresolved links and their targets to the filtered parent watches instead.
	if (unresolved?.has(join(target, name)) === true) {
		return true;
	}
	// Apply exclusions relative to the logical import path. An alias can itself point into node_modules.
	for (let part = name; part !== dirname(part); part = dirname(part)) {
		if (ignorePackageDirectory(root, join(alias, part))) {
			return true;
		}
	}
	return false;
}

function denied(error: unknown): boolean {
	const code = fileErrorCode(error);
	return code === "EACCES" || code === "EPERM";
}

function cannotReplaceChildren(parent: string): boolean {
	// A directory may deny listing and watching while still allowing a named child to be renamed.
	try {
		accessSync(parent, constants.W_OK | constants.X_OK);
		return false;
	} catch (error) {
		return denied(error);
	}
}

interface WatchPlan {
	files: Set<string>;
	parents: Map<string, Set<string>>;
	required: Set<string>;
	directories: Set<DirectoryWatch>;
}

function planWatches(sources: CodeSource[], runtimeFiles: string[]): WatchPlan {
	const links = getPackageLinks(sources);
	const files = new Set(runtimeFiles);
	const directories = new Set<DirectoryWatch>();
	const roots = new Set<string>();
	const linkOrigins = new Map<string, string>();
	for (const { kind, path } of sources) {
		files.add(path);
		if (kind !== "package") {
			continue;
		}
		roots.add(path);
		// The parent watch covers recreation. Only an existing tree needs a recursive watch.
		if (statSync(path, { throwIfNoEntry: false }) === undefined) {
			continue;
		}
		const target = realpathSync.native(path);
		const packageLinks = links.get(path);
		for (const file of packageLinks?.paths ?? []) {
			files.add(file);
			linkOrigins.set(file, target);
		}
		roots.add(target);
		const unresolved = packageLinks?.unresolved;
		directories.add({ root: path, target, alias: "", unresolved });
		for (const [alias, directory] of packageLinks?.directories ?? []) {
			directories.add({ root: path, target: directory, alias, unresolved });
		}
	}
	return { files, directories, ...watchPaths(files, [...directories], roots, linkOrigins) };
}

function firstWatchableEntry(file: string): string {
	let path = file;
	while (path !== dirname(path) && statSync(dirname(path), { throwIfNoEntry: false })?.isDirectory() !== true) {
		path = dirname(path);
	}
	return path;
}

/** bin/pi can point through a separately swapped package selector. Inspect ancestors for links
 * without subscribing to unrelated writes under every ancestor of the installation. */
function collectSelectors(files: Set<string>): void {
	const inspected = new Set<string>();
	for (const file of files) {
		for (let path = firstWatchableEntry(file); !inspected.has(path); path = dirname(path)) {
			const parent = dirname(path);
			if (parent === dirname(parent)) {
				break;
			}
			inspected.add(path);
			try {
				if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
					files.add(path);
					followLink(path, files);
				}
			} catch (error) {
				if (path !== file && denied(error) && cannotReplaceChildren(parent)) {
					break;
				}
				throw error;
			}
		}
	}
}

function watchPaths(
	files: Set<string>,
	directories: DirectoryWatch[],
	roots: Set<string>,
	linkOrigins: Map<string, string>,
): Pick<WatchPlan, "parents" | "required"> {
	collectSelectors(files);
	const parents = new Map<string, Set<string>>();
	const required = new Set<string>();
	const home = homedir();
	for (const file of files) {
		const first = firstWatchableEntry(file);
		const origin = linkOrigins.get(file);
		required.add(dirname(first));
		for (let path = first; path !== dirname(path); path = dirname(path)) {
			const parent = dirname(path);
			// Only package links need generation watches. Stop below the common ancestor
			// with their package, the home directory, and OS roots.
			if (
				parent === dirname(parent) ||
				(path !== first &&
					(origin === undefined ||
						isPathWithin(parent, dirname(origin)) ||
						isPathWithin(parent, home) ||
						dirname(parent) === parse(parent).root))
			) {
				break;
			}
			// A nested package still needs its own replacement signal to rebind its recursive watch.
			if (
				!roots.has(path) &&
				directories.some((dir) => isPathWithin(dir.target, parent) && !ignored(dir, relative(dir.target, path)))
			) {
				continue;
			}
			const names = parents.get(parent) ?? new Set<string>();
			names.add(basename(path));
			parents.set(parent, names);
		}
	}
	return { parents, required };
}

function relevant(directory: DirectoryWatch, files: Set<string>, event: string, name: string | null): boolean {
	if (name === null || name === "") {
		return true;
	}
	// The native ignore option reduces event traffic where supported; eligibility is the same everywhere.
	if (ignored(directory, name)) {
		return false;
	}
	const path = join(directory.target, name);
	if (files.has(path) || isPackageCodeInput(directory.root, join(directory.alias, name))) {
		return true;
	}
	if (event !== "rename") {
		return false;
	}
	// A new directory or link can bring code into the tree without any individual file events.
	try {
		const entry = lstatSync(path, { throwIfNoEntry: false });
		return entry !== undefined && (entry.isDirectory() || entry.isSymbolicLink());
	} catch {
		return true;
	}
}

export interface StaleWatch {
	settled: () => void;
	close: () => void;
}

/** Own one session's watches, serializing filesystem changes, turn boundaries and quiet-period retries. */
export function watchStaleSources(
	sources: CodeSource[],
	runtimeFiles: string[],
	check: (isCurrent: () => boolean) => Promise<number | undefined>,
	reportError: (error: unknown) => void,
): StaleWatch {
	const watchers: FSWatcher[] = [];
	let timer: NodeJS.Timeout | undefined;
	let closed = false;
	let checking = false;
	let dirty = false;
	let reattach: NodeJS.Immediate | undefined;
	let unavailable = true;
	let installed: WatchPlan | undefined;

	function schedule(delay: number): void {
		clearTimeout(timer);
		timer = setTimeout(run, delay).unref();
	}

	function changed(): void {
		// Batch from the first event. A continuous stream must not keep moving the deadline.
		if (closed || dirty) {
			return;
		}
		dirty = true;
		if (!checking) {
			schedule(DEBOUNCE_MS);
		}
	}

	function failed(): void {
		unavailable = true;
		if (!closed && !checking && !timer) {
			schedule(STALE_CHECK_INTERVAL_MS);
		}
	}

	function detach(): void {
		clearImmediate(reattach);
		reattach = undefined;
		for (const watcher of watchers) {
			closeWatcher(watcher);
		}
		watchers.length = 0;
	}

	function currentPlan(): WatchPlan | undefined {
		try {
			return planWatches(sources, runtimeFiles);
		} catch {
			// A selector may disappear while resolving its target. Retry with the fallback scan.
			failed();
			return undefined;
		}
	}

	function attach(plan = currentPlan()): void {
		detach();
		if (!plan) {
			return;
		}
		unavailable = false;
		installed = plan;
		attachParents(plan);
		for (const directory of plan.directories) {
			const options = { recursive: true, persistent: false, ignore: (name: string) => ignored(directory, name) };
			const watcher = watchWithErrorHandler(
				directory.target,
				(event, name) => {
					if (relevant(directory, plan.files, event, name)) {
						changed();
					}
				},
				failed,
				options,
			);
			if (watcher) {
				watchers.push(watcher);
			}
		}
	}

	function attachParents(plan: WatchPlan): void {
		for (const [parent, names] of plan.parents) {
			const required = plan.required.has(parent);
			const watcher = watchWithErrorHandler(
				parent,
				(_event, name) => {
					if (!closed && (name === null || name === "" || names.has(name))) {
						// A swap leaves watches on the old inode. Give FSEvents the debounce window
						// to attach to the replacement before publishing the next disk snapshot.
						reattach ??= setImmediate(attach).unref();
						changed();
					}
				},
				(error) => {
					// Termux can watch its own data but not /data/data or the OS roots above it.
					if (required || !denied(error) || !cannotReplaceChildren(parent)) {
						failed();
					}
				},
			);
			if (watcher) {
				watcher.unref();
				watchers.push(watcher);
			}
		}
	}

	function finish(wait: number | undefined): void {
		checking = false;
		if (closed) {
			return;
		}
		// The endpoints can be unchanged while a new selector in between now controls them.
		// Confirm the snapshot once after installing a changed watch graph.
		const next = currentPlan();
		if (next && !isDeepStrictEqual(installed, next)) {
			attach(next);
			dirty = true;
		}
		if (dirty) {
			schedule(DEBOUNCE_MS);
		} else if (wait !== undefined) {
			schedule(wait);
		} else if (unavailable) {
			schedule(STALE_CHECK_INTERVAL_MS);
		}
	}

	function run(): void {
		if (closed || checking) {
			return;
		}
		clearTimeout(timer);
		checking = true;
		if (reattach || unavailable) {
			attach();
			// FSEvents can miss edits just after attachment. Let the first scan cover that
			// window, as the existing debounce already does for event-driven replacements.
			if (process.platform === "darwin" && !unavailable && watchers.length > 0) {
				timer = setTimeout(scan, DEBOUNCE_MS).unref();
				return;
			}
		}
		scan();
	}

	function scan(): void {
		timer = undefined;
		dirty = false;
		check(() => !closed && !dirty)
			.then(finish)
			.catch((error: unknown) => {
				if (!closed) {
					reportError(error);
				}
				unavailable = true;
				finish(undefined);
			});
	}

	run();
	return {
		// A real turn also covers silent event loss. Share the same bounded batch as disk edits.
		settled: changed,
		close(): void {
			closed = true;
			clearTimeout(timer);
			detach();
		},
	};
}
