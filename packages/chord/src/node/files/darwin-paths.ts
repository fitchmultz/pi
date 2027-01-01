// Shared Darwin vnode watches for path resolution, file writes, and direct directory entries.
import { AsyncResource } from "node:async_hooks";
import { type BigIntStats, lstatSync, readlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { codeOf } from "./content-reads.ts";
import { joinPath } from "./file-targets.ts";

/** Chord's vnode binding needs the Node libuv loop on Apple Silicon. Importing this module does not load it. */
export const DARWIN_PATH_WATCH_AVAILABLE =
	process.platform === "darwin" && process.arch === "arm64" && process.versions.bun === undefined;

type Notify = (identity: boolean, error?: NodeJS.ErrnoException) => void;
type Vnode = Pick<BigIntStats, "dev" | "ino">;
type Registration = Vnode & { readonly close: () => void };
type NativeWatch = (path: string, changes: boolean, notify: Notify) => Registration;
type Changed = (paths: readonly string[], uncertain: ReadonlySet<string>) => void;
type Shared = {
	readonly key: string;
	readonly handle: Registration;
	ctime: bigint;
	subscribers: Set<Binding>;
	dispatching?: Set<Binding>;
	revoked: boolean;
};
type Binding = {
	readonly shared: Shared;
	readonly notify: (binding: Binding, identity: boolean, error: NodeJS.ErrnoException | undefined) => void;
	context: AsyncResource | undefined;
};
type Edge = { readonly stamp: string | undefined; readonly targets: Set<string> };
type Interest = {
	readonly binding: Binding;
	readonly file: boolean;
	readonly targets: Set<string>;
	readonly edges: Map<string, Edge>;
	entries?: Set<string>;
};
type Node = { readonly path: string; readonly stats: BigIntStats };
type Mode = "paths" | "directories" | "best-effort-files";
type Coverage = { readonly fileContents: boolean; readonly directoryEntries: boolean };
type Role = "identity" | "file" | "entries" | "edge";
type Step = Exclude<Role, "file"> | "terminal";
type Attach = (node: Node, step: Step) => Interest | undefined;

const RETRY = new Error("path changed during registration");
const MAX_SYNC_PASSES = 10; // Match the native file watchers' reconciliation budget.
const MAX_SYMLINKS = 32; // Darwin's MAXSYMLINKS.
const DENIED_CHECK_MS = 500;
const registrations = new Map<string, Shared>();
let nativeWatch: NativeWatch | undefined;

function loadWatch(): NativeWatch {
	if (nativeWatch !== undefined) {
		return nativeWatch;
	}
	const require = createRequire(import.meta.url);
	let path = join(dirname(process.execPath), "../lib/chord-native/watch-arm64.node");
	try {
		const manifest = require.resolve("@earendil-works/chord/package.json");
		path = require.resolve(join(dirname(manifest), "native/darwin/watch-arm64.node"));
	} catch (error) {
		// Roam's common piece includes the package manifest, but the platform piece installs the binding by Node.
		if (codeOf(error) !== "MODULE_NOT_FOUND") {
			throw error;
		}
	}
	const binding: unknown = require(path);
	if (!isBinding(binding)) {
		throw new Error(`Invalid Darwin vnode binding: ${path}`);
	}
	nativeWatch = binding.watch;
	return nativeWatch;
}

function isBinding(value: unknown): value is { readonly watch: NativeWatch } {
	return typeof value === "object" && value !== null && "watch" in value && typeof value.watch === "function";
}

function unavailable(error: unknown): boolean {
	const code = codeOf(error);
	return code === "EACCES" || code === "EPERM";
}

function moved(error: unknown): boolean {
	const code = codeOf(error);
	return code === "ENOENT" || code === "ENOTDIR" || code === "ESTALE";
}

function readNode(path: string): BigIntStats | undefined {
	try {
		return lstatSync(path, { bigint: true, throwIfNoEntry: false });
	} catch (error) {
		if (moved(error) || unavailable(error)) {
			return undefined;
		}
		throw error;
	}
}

function vnodeKey(stats: Vnode): string {
	return `${stats.dev}:${stats.ino}`;
}

function edgeStamp(stats: BigIntStats | undefined): string | undefined {
	return stats === undefined ? undefined : `${vnodeKey(stats)}:${stats.mode}:${stats.uid}:${stats.gid}`;
}

function deniedStamp(stats: BigIntStats | undefined): string | undefined {
	// ACL edits update ctime even if the POSIX mode does not change.
	return stats === undefined ? undefined : `${vnodeKey(stats)}:${stats.ctimeNs}`;
}

/**
 * Watches the vnodes that resolve absolute paths, including writes to an explicit regular-file target. Directory
 * entry events are scoped to requested directories and to edges that are missing or cannot themselves be watched.
 * A shared registration may already have a pending event when a watcher joins it.
 * Call sync before scanning and after invalidation.
 */
export class DarwinPathWatcher {
	readonly #changed: Changed;
	readonly #failed: (error: Error) => void;
	readonly #mode: Mode;
	#interests = new Map<string, Interest>();
	#denied = new Map<string, Edge>();
	#deniedTimer: ReturnType<typeof setInterval> | undefined;
	#routes = new Map<string, string>();
	readonly #pending = new Map<string, boolean>();
	readonly #reported = new Set<string>();
	#closed = false;

	/**
	 * `uncertain` paths still have a missing edge: kqueue cannot distinguish its short-lived creation from a sibling.
	 * `best-effort-files` keeps watching when access to open a requested file is denied.
	 */
	constructor(changed: Changed, failed: (error: Error) => void, mode: Mode = "paths") {
		this.#changed = changed;
		this.#failed = failed;
		this.#mode = mode;
	}

	/**
	 * Arms new coverage before releasing old coverage. Also reports each `entryDirectories` path for changes to its
	 * direct entries, even if absent from `paths`; writes inside existing children do not count. Throws ESTALE if
	 * repeated races prevent setup.
	 */
	sync(paths: Iterable<string>, entryDirectories: Iterable<string> = []): void {
		if (this.#closed) {
			return;
		}
		const previous = this.#interests;
		const targets = watchTargets(paths, entryDirectories, this.#mode);
		const watch = targets.size === 0 ? undefined : loadWatch();
		const routes = new Map<string, string>();
		const next = new Map<string, Interest>();
		const denied = new Map<string, Edge>();
		const observed = new Map<string, BigIntStats>();
		const lookup = (path: string) => readObserved(path, observed);
		for (let pass = 1; pass <= MAX_SYNC_PASSES; pass++) {
			if (watch === undefined) {
				break;
			}
			try {
				for (const [target, coverage] of targets) {
					routes.set(
						target,
						trace(target, lookup, coverage, (node, step) => {
							const role = resolveRole(step, node.stats, coverage);
							const interest = this.#attach(watch, next, target, node, role);
							if (interest === undefined && role !== "edge" && (role === "file" || node.stats.isDirectory())) {
								recordEdge(denied, target, node.path, deniedStamp(node.stats));
							}
							return interest;
						}),
					);
				}
				break;
			} catch (error) {
				this.#closeUnused(next, this.#interests);
				if (this.#superseded(previous)) {
					return;
				}
				if (error !== RETRY) {
					throw error;
				}
				if (pass === MAX_SYNC_PASSES) {
					const failure = new Error(`Darwin path watches could not stabilize after ${MAX_SYNC_PASSES} passes`);
					throw Object.assign(failure, { code: "ESTALE" });
				}
				next.clear();
				routes.clear();
				denied.clear();
				observed.clear();
			}
		}
		if (this.#superseded(previous)) {
			this.#closeUnused(next, this.#interests);
			return;
		}
		this.#closeUnused(this.#interests, next);
		this.#interests = next;
		this.#denied = denied;
		this.#updateRoutes(routes);
		this.#checkDeniedLater();
	}

	/** Releases registrations and discards queued notifications. */
	close(): void {
		this.#closed = true;
		for (const { binding } of this.#interests.values()) {
			release(binding);
		}
		this.#interests.clear();
		this.#denied.clear();
		this.#checkDeniedLater();
		this.#routes.clear();
		this.#pending.clear();
		this.#reported.clear();
	}

	#attach(
		watch: NativeWatch,
		next: Map<string, Interest>,
		target: string,
		{ path, stats }: Node,
		role: Role,
	): Interest | undefined {
		// Keep the identity registration when adding or removing an entry watch on the same directory, so any
		// coalesced rename there survives. Shared ancestors (and alternate spellings of a vnode) share registrations.
		const changes = role !== "identity";
		const key = `${changes ? "changes" : "identity"}:${vnodeKey(stats)}`;
		let interest = next.get(key);
		if (interest === undefined) {
			let binding = this.#interests.get(key)?.binding;
			if (binding === undefined || binding.shared.revoked) {
				try {
					binding = subscribe(watch, key, path, stats, changes, (token, identity, error) =>
						this.#event(key, token, identity, error),
					);
				} catch (error) {
					if (moved(error)) {
						throw RETRY;
					}
					if ((role !== "file" || this.#mode === "best-effort-files") && unavailable(error)) {
						return undefined;
					}
					throw error;
				}
			}
			interest = { binding, file: role === "file", targets: new Set(), edges: new Map() };
			next.set(key, interest);
		}
		interest.targets.add(target);
		if (role === "entries") {
			interest.entries ??= new Set();
			interest.entries.add(target);
		}
		return interest;
	}

	#closeUnused(from: Map<string, Interest>, keep: Map<string, Interest>): void {
		for (const [key, { binding }] of from) {
			if (keep.get(key)?.binding !== binding) {
				release(binding);
			}
		}
	}

	#superseded(previous: Map<string, Interest>): boolean {
		// An async init hook can close or re-sync this watcher during an open.
		return this.#closed || this.#interests !== previous;
	}

	#updateRoutes(routes: Map<string, string>): void {
		let changed: string[] | undefined;
		for (const [path, route] of this.#routes) {
			// An ordinary re-sync can retire a vnode with a pending kernel event. Do not lose that invalidation.
			const updated = routes.get(path);
			if (updated !== undefined && updated !== route && !this.#reported.has(path)) {
				changed ??= [];
				changed.push(path);
			}
		}
		this.#routes = routes;
		this.#reported.clear();
		if (changed !== undefined) {
			this.#queue(changed);
		}
	}

	#checkDeniedLater(): void {
		if (this.#denied.size === 0) {
			clearInterval(this.#deniedTimer);
			this.#deniedTimer = undefined;
		} else if (this.#deniedTimer === undefined) {
			const denied = this.#denied;
			const timer = setInterval(() => this.#checkDenied(), DENIED_CHECK_MS).unref();
			// An init hook may replace the denied set or close the watcher before setInterval returns.
			if (this.#denied === denied && denied.size !== 0) {
				this.#deniedTimer = timer;
			} else {
				clearInterval(timer);
			}
		}
	}

	#checkDenied(): void {
		// chmod/ACL changes on a path we could not open do not notify its parent's vnode.
		try {
			for (const [path, edge] of this.#denied) {
				if (deniedStamp(readNode(path)) !== edge.stamp) {
					this.#denied.delete(path);
					this.#queue(edge.targets);
				}
			}
		} catch (error) {
			this.#fail(error);
		}
		this.#checkDeniedLater();
	}

	#fail(error: unknown): void {
		this.close();
		this.#failed(error instanceof Error ? error : new Error(String(error)));
	}

	#event(key: string, binding: Binding, identity: boolean, error: NodeJS.ErrnoException | undefined): void {
		const interest = this.#interests.get(key);
		if (interest === undefined || binding !== interest.binding) {
			return;
		}
		if (error !== undefined && !(identity && error.code === "ESTALE")) {
			this.#fail(error);
			return;
		}
		if (identity || interest.file) {
			this.#queue(interest.targets);
			return;
		}
		if (interest.entries !== undefined) {
			this.#queue(interest.entries);
		}
		try {
			for (const [path, edge] of interest.edges) {
				const current = edgeStamp(readNode(path));
				if (current !== edge.stamp) {
					this.#queue(edge.targets);
				} else if (current === undefined) {
					this.#queue(edge.targets, true);
				}
			}
		} catch (cause) {
			this.#fail(cause);
		}
	}

	#queue(targets: Iterable<string>, uncertain = false): void {
		const idle = this.#pending.size === 0;
		for (const path of targets) {
			if (!uncertain || !this.#pending.has(path)) {
				this.#pending.set(path, uncertain);
			}
		}
		if (!idle) {
			return;
		}
		queueMicrotask(() => {
			const changed: string[] = [];
			const maybe = new Set<string>();
			for (const [path, unconfirmed] of this.#pending) {
				if (!this.#routes.has(path)) {
					continue;
				}
				changed.push(path);
				if (unconfirmed) {
					maybe.add(path);
				} else {
					this.#reported.add(path);
				}
			}
			this.#pending.clear();
			if (changed.length > 0) {
				this.#changed(changed, maybe);
			}
		});
	}
}

function subscribe(
	watch: NativeWatch,
	vnode: string,
	path: string,
	stats: BigIntStats,
	changes: boolean,
	notify: Binding["notify"],
): Binding {
	const context = new AsyncResource("DarwinPathWatch", { requireManualDestroy: true });
	try {
		// Only share opens for the same spelling, and revalidate the open when metadata may reflect a chmod or ACL edit.
		const key = `${vnode}:${path}`;
		let shared = registrations.get(key);
		if (shared === undefined) {
			shared = register(watch, key, path, stats, changes);
		} else {
			const current = readNode(path);
			if (current === undefined || current.dev !== stats.dev || current.ino !== stats.ino) {
				throw RETRY;
			}
			if (current.ctimeNs !== shared.ctime) {
				shared = register(watch, key, path, current, changes);
			}
		}
		const binding = { shared, notify, context };
		if (shared.subscribers === shared.dispatching) {
			// A reentrant subscription must not receive the event already being dispatched.
			shared.subscribers = new Set(shared.subscribers);
		}
		shared.subscribers.add(binding);
		return binding;
	} catch (error) {
		context.emitDestroy();
		throw error;
	}
}

function register(watch: NativeWatch, key: string, path: string, stats: BigIntStats, changes: boolean): Shared {
	// Native callbacks only run after this synchronous open has armed the queue.
	const handle = watch(path, changes, (identity, error) => signal(opened, identity, error));
	if (handle.dev !== stats.dev || handle.ino !== stats.ino) {
		handle.close();
		throw RETRY;
	}
	// A permission recheck or a reentrant open may leave an existing handle. Keep its pending kernel events.
	const current = registrations.get(key);
	if (current !== undefined) {
		handle.close();
		current.ctime = stats.ctimeNs;
		return current;
	}
	const opened: Shared = { key, handle, ctime: stats.ctimeNs, subscribers: new Set(), revoked: false };
	registrations.set(key, opened);
	return opened;
}

function release(binding: Binding): void {
	const { context, shared } = binding;
	if (context === undefined) {
		return;
	}
	binding.context = undefined;
	shared.subscribers.delete(binding);
	if (shared.subscribers.size === 0 && !shared.revoked) {
		forget(shared);
		shared.handle.close();
	}
	context.emitDestroy();
}

function forget(shared: Shared): void {
	if (registrations.get(shared.key) === shared) {
		registrations.delete(shared.key);
	}
}

function signal(shared: Shared, identity: boolean, error: NodeJS.ErrnoException | undefined): void {
	if (error !== undefined) {
		// The addon has already removed the failed knote, including on REVOKE.
		shared.revoked = true;
		forget(shared);
		if (!identity || error.code !== "ESTALE") {
			// A failed queue reports each knote separately. Let it retire them all before a failure handler reopens one.
			setImmediate(dispatch, shared, identity, error);
			return;
		}
	}
	dispatch(shared, identity, error);
}

function dispatch(shared: Shared, identity: boolean, error: NodeJS.ErrnoException | undefined): void {
	const subscribers = shared.subscribers;
	shared.dispatching = subscribers;
	try {
		for (const binding of subscribers) {
			try {
				binding.context?.runInAsyncScope(binding.notify, undefined, binding, identity, error);
			} catch (cause) {
				queueMicrotask(() => {
					throw cause;
				});
			} finally {
				if (error !== undefined) {
					release(binding);
				}
			}
		}
	} finally {
		delete shared.dispatching;
	}
}

function watchTargets(paths: Iterable<string>, entryDirectories: Iterable<string>, mode: Mode): Map<string, Coverage> {
	const targets = new Map<string, Coverage>();
	for (const path of paths) {
		targets.set(path, { fileContents: mode !== "directories", directoryEntries: false });
	}
	for (const path of entryDirectories) {
		targets.set(path, { fileContents: targets.get(path)?.fileContents ?? false, directoryEntries: true });
	}
	for (const target of targets.keys()) {
		if (!target.startsWith("/")) {
			throw new Error(`Expected an absolute watch path: ${target}`);
		}
	}
	return targets;
}

function resolveRole(step: Step, stats: BigIntStats, { fileContents }: Coverage): Role {
	if (step !== "terminal") {
		return step;
	}
	return fileContents && stats.isFile() ? "file" : "identity";
}

function readObserved(path: string, observed: Map<string, BigIntStats>): BigIntStats | undefined {
	const known = observed.get(path);
	if (known !== undefined) {
		return known;
	}
	const stats = readNode(path);
	if (stats !== undefined) {
		observed.set(path, stats);
	}
	return stats;
}

/** Walk components rather than realpath alone: every link and the ancestry on both sides matters. */
function trace(
	target: string,
	lookup: (path: string) => BigIntStats | undefined,
	{ directoryEntries }: Coverage,
	attach: Attach,
): string {
	const route: string[] = [];
	const parts = reverseComponents(target);
	let followed = 0;
	let path = "/";
	let parent: Node | undefined;
	for (;;) {
		const stats = lookup(path);
		route.push(path, stats === undefined ? "" : vnodeKey(stats));
		if (stats === undefined) {
			observeEdge(parent, target, path, undefined, attach);
			break;
		}
		const node = { path, stats };
		observeNode(parent, target, node, parts.length === 0 ? "terminal" : "identity", attach);
		if (stats.isSymbolicLink()) {
			if (++followed > MAX_SYMLINKS) {
				break;
			}
			const link = readLink(path);
			if (link === undefined) {
				break;
			}
			parts.push(...reverseComponents(link));
			path = link.startsWith("/") ? "/" : dirname(path);
			parent = undefined;
			continue;
		}
		if (!stats.isDirectory()) {
			break;
		} // A non-directory prefix is itself an identity watch, not a missing dirent.
		let name = parts.pop();
		while (name === ".") {
			name = parts.pop();
		}
		if (name === undefined) {
			if (directoryEntries) {
				attach(node, "entries");
			}
			break;
		}
		if (name === "..") {
			path = dirname(path);
			parent = undefined;
		} else {
			parent = node;
			path = joinPath(path, name);
		}
	}
	return route.join("\0");
}

function observeNode(parent: Node | undefined, target: string, node: Node, step: Step, attach: Attach): void {
	// Darwin cannot open a UNIX socket as a vnode watch. Its parent still reports unlink and replacement.
	if (node.stats.isSocket() || attach(node, step) === undefined) {
		observeEdge(parent, target, node.path, node.stats, attach);
	}
}

function observeEdge(
	parent: Node | undefined,
	target: string,
	path: string,
	stats: BigIntStats | undefined,
	attach: Attach,
): void {
	if (parent === undefined) {
		return;
	}
	const interest = attach(parent, "edge");
	if (interest === undefined) {
		return;
	}
	const stamp = edgeStamp(stats);
	// Check again after NOTE_WRITE is armed, otherwise the missing name can appear between lookup and attach.
	if (edgeStamp(readNode(path)) !== stamp) {
		throw RETRY;
	}
	recordEdge(interest.edges, target, path, stamp);
}

function recordEdge(edges: Map<string, Edge>, target: string, path: string, stamp: string | undefined): void {
	const previous = edges.get(path);
	if (previous === undefined) {
		edges.set(path, { stamp, targets: new Set([target]) });
	} else {
		if (previous.stamp !== stamp) {
			throw RETRY;
		}
		previous.targets.add(target);
	}
}

function readLink(path: string): string | undefined {
	try {
		return readlinkSync(path);
	} catch (error) {
		if (moved(error) || codeOf(error) === "EINVAL") {
			throw RETRY;
		}
		if (unavailable(error)) {
			return undefined;
		}
		throw error;
	}
}

function reverseComponents(path: string): string[] {
	const parts = path.split("/").filter((part) => part !== "");
	// A trailing slash requires a directory, even if the target has no more components.
	if (path.endsWith("/")) {
		parts.push(".");
	}
	return parts.reverse();
}
