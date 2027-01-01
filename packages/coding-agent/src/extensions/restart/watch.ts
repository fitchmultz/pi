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
	ignorePackageDirectory,
	isPackageCodeInput,
	type SourceFiles,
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
	target: string;
	projections: Map<string, Set<SourceFiles | undefined>>;
	unresolved: Set<string>;
}

function ignoresProjection(source: SourceFiles | undefined, alias: string, name: string): boolean {
	for (let part = name; part !== dirname(part); part = dirname(part)) {
		if (ignorePackageDirectory(source, join(alias, part))) {
			return true;
		}
	}
	return false;
}

function ignored({ projections, target, unresolved }: DirectoryWatch, name: string): boolean {
	// Node's recursive walker follows file links and can throw ENOTDIR for the whole tree.
	// Leave unresolved links and their targets to the filtered parent watches instead.
	if (unresolved.has(join(target, name))) {
		return true;
	}
	// Apply exclusions relative to the logical import path. An alias can itself point into node_modules.
	for (const [alias, sources] of projections) {
		for (const source of sources) {
			if (!ignoresProjection(source, alias, name)) {
				return false;
			}
		}
	}
	return true;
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
	targets: Map<string, WatchTarget>;
}

type WatchTarget = { path: string; identity: string | undefined } & (
	| { kind: "parent"; names: Set<string>; required: boolean }
	| { kind: "directory"; directory: DirectoryWatch }
);

interface AttachedWatch {
	target: WatchTarget;
	watcher: FSWatcher;
}

function watchIdentity(path: string): string | undefined {
	try {
		const info = statSync(path, { bigint: true, throwIfNoEntry: false });
		return info && `${info.dev}:${info.ino}`;
	} catch (error) {
		// Let the open handle the existing permission policy for optional ancestor watches.
		if (!denied(error)) {
			throw error;
		}
		return undefined;
	}
}

type WatchedSource = CodeSource & { files?: SourceFiles };

function planWatches(sources: WatchedSource[], runtimeFiles: string[]): WatchPlan {
	const files = new Set(runtimeFiles);
	const directories = new Map<string, DirectoryWatch>();
	const roots = new Set<string>();
	const linkOrigins = new Map<string, string>();
	const addDirectory = (alias: string, target: string, source: SourceFiles | undefined) => {
		// One native recursive watch for a physical directory, whichever aliases reach it.
		const watch: DirectoryWatch = directories.get(target) ?? {
			target,
			projections: new Map(),
			unresolved: new Set(),
		};
		const projected = watch.projections.get(alias) ?? new Set<SourceFiles | undefined>();
		projected.add(source);
		watch.projections.set(alias, projected);
		for (const unresolved of source?.links?.unresolved ?? []) {
			watch.unresolved.add(unresolved);
		}
		directories.set(target, watch);
	};
	for (const { kind, path, files: sourceFiles } of sources) {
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
		const packageLinks = sourceFiles?.links;
		for (const file of packageLinks?.paths ?? []) {
			files.add(file);
			linkOrigins.set(file, target);
		}
		roots.add(target);
		for (const [alias, directory] of [["", target] as const, ...(packageLinks?.directories ?? [])]) {
			addDirectory(alias, directory, sourceFiles);
		}
	}
	const { parents, required } = watchPaths(files, [...directories.values()], roots, linkOrigins);
	const targets = new Map<string, WatchTarget>();
	for (const [path, names] of parents) {
		targets.set(path, { kind: "parent", path, names, required: required.has(path), identity: watchIdentity(path) });
	}
	for (const [path, directory] of directories) {
		targets.set(`\0${path}`, {
			kind: "directory",
			path,
			directory,
			identity: watchIdentity(path),
		});
	}
	return { files, targets };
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
): { parents: Map<string, Set<string>>; required: Set<string> } {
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
	const path = join(directory.target, name);
	if (directory.unresolved.has(path)) {
		return false;
	}
	let eligible = false;
	for (const [alias, sources] of directory.projections) {
		const logicalPath = join(alias, name);
		for (const source of sources) {
			if (ignoresProjection(source, alias, name)) {
				continue;
			}
			if (files.has(path) || isPackageCodeInput(source, logicalPath)) {
				return true;
			}
			eligible = true;
		}
	}
	if (!eligible || event !== "rename") {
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

function sameWatch(previous: WatchTarget, next: WatchTarget | undefined): boolean {
	if (!next || previous.kind !== next.kind || previous.path !== next.path || previous.identity !== next.identity) {
		return false;
	}
	// Parent name filters are read from the live plan. Recursive ignore rules also affect native traversal.
	return (
		previous.kind === "parent" || (next.kind === "directory" && isDeepStrictEqual(previous.directory, next.directory))
	);
}

export interface StaleWatch {
	settled: () => void;
	close: () => void;
}

/** Own one session's watches, serializing filesystem changes, turn boundaries and quiet-period retries. */
export function watchStaleSources(
	sources: WatchedSource[],
	runtimeFiles: string[],
	check: (isCurrent: () => boolean) => Promise<number | undefined>,
	reportError: (error: unknown) => void,
): StaleWatch {
	const watchers = new Map<string, AttachedWatch>();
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

	function currentPlan(): WatchPlan | undefined {
		try {
			return planWatches(sources, runtimeFiles);
		} catch {
			// A selector may disappear while resolving its target.
			return undefined;
		}
	}

	function attach(plan = currentPlan()): void {
		clearImmediate(reattach);
		reattach = undefined;
		if (!plan) {
			failed();
			return;
		}
		unavailable = false;
		installed = plan;
		for (const [key, { target, watcher }] of watchers) {
			if (!sameWatch(target, plan.targets.get(key))) {
				watchers.delete(key);
				closeWatcher(watcher);
			}
		}
		for (const [key, target] of plan.targets) {
			if (!watchers.has(key)) {
				attachTarget(key, target);
			}
		}
	}

	function attachTarget(key: string, target: WatchTarget): void {
		let watcher: FSWatcher | null = null;
		const onError = (error: unknown) => {
			if (watcher) {
				if (watchers.get(key)?.watcher !== watcher) {
					return;
				}
				watchers.delete(key);
				closeWatcher(watcher);
			}
			const current = installed?.targets.get(key) ?? target;
			// Termux can watch its own data but not /data/data or the OS roots above it.
			if (
				current.kind === "directory" ||
				current.required ||
				!denied(error) ||
				!cannotReplaceChildren(current.path)
			) {
				failed();
			}
		};
		if (target.kind === "parent") {
			watcher = watchWithErrorHandler(
				target.path,
				(_event, name) => {
					const current = installed?.targets.get(key);
					if (!closed && current?.kind === "parent" && (name === null || name === "" || current.names.has(name))) {
						// A swap can leave watches on the old inode. Rebind before publishing the next disk snapshot.
						reattach ??= setImmediate(attach).unref();
						changed();
					}
				},
				onError,
			);
			watcher?.unref();
		} else {
			const { directory } = target;
			const options = { recursive: true, persistent: false, ignore: (name: string) => ignored(directory, name) };
			watcher = watchWithErrorHandler(
				target.path,
				(event, name) => {
					if (installed && relevant(directory, installed.files, event, name)) {
						changed();
					}
				},
				onError,
				options,
			);
		}
		if (watcher) {
			watchers.set(key, { target, watcher });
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
		if (!next) {
			unavailable = true;
		} else if (!isDeepStrictEqual(installed, next)) {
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
			if (process.platform === "darwin" && !unavailable && watchers.size > 0) {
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
			clearImmediate(reattach);
			for (const { watcher } of watchers.values()) {
				closeWatcher(watcher);
			}
			watchers.clear();
		},
	};
}
