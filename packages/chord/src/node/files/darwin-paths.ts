import { type BigIntStats, lstatSync, readlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { codeOf } from "./content-reads.ts";
import { joinPath } from "./file-targets.ts";

/** The platform shipped with Chord's vnode binding. Importing this module does not load it. */
export const DARWIN_PATH_WATCH_AVAILABLE = process.platform === "darwin" && process.arch === "arm64";

type Notify = (identity: boolean, error?: NodeJS.ErrnoException) => void;
type Vnode = Pick<BigIntStats, "dev" | "ino">;
type Registration = Vnode & { readonly close: () => void };
type NativeWatch = (path: string, changes: boolean, notify: Notify) => Registration;
type Changed = (paths: readonly string[], uncertain: ReadonlySet<string>) => void;
type Binding = Registration & { revoked: boolean };
type Edge = { readonly stamp: string | undefined; readonly targets: Set<string> };
type Interest = {
	readonly binding: Binding;
	readonly file: boolean;
	readonly targets: Set<string>;
	readonly edges: Map<string, Edge>;
};
type Node = { readonly path: string; readonly stats: BigIntStats };
type Attach = (node: Node, changes: boolean) => Interest | undefined;

const RETRY = new Error("path changed during registration");
const MAX_SYNC_PASSES = 10; // Match the native file watchers' reconciliation budget.
const MAX_SYMLINKS = 32; // Darwin's MAXSYMLINKS.
const DENIED_CHECK_MS = 500;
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
 * entry events are needed only where an exact edge is absent or cannot itself be watched. Call sync before scanning
 * and after topology changes; callers keep their own watches for directory content.
 */
export class DarwinPathWatcher {
	readonly #changed: Changed;
	readonly #failed: (error: Error) => void;
	readonly #mode: "paths" | "directories";
	#interests = new Map<string, Interest>();
	#denied = new Map<string, Edge>();
	#deniedTimer: ReturnType<typeof setInterval> | undefined;
	#routes = new Map<string, string>();
	readonly #pending = new Map<string, boolean>();
	readonly #reported = new Set<string>();
	#closed = false;

	/** `uncertain` paths still have a missing edge: kqueue cannot distinguish its short-lived creation from a sibling. */
	constructor(changed: Changed, failed: (error: Error) => void, mode: "paths" | "directories" = "paths") {
		this.#changed = changed;
		this.#failed = failed;
		this.#mode = mode;
	}

	/** Arms new coverage synchronously before releasing old coverage. Throws ESTALE if repeated races prevent setup. */
	sync(paths: Iterable<string>): void {
		const targets = new Set(paths);
		if (this.#closed) {
			return;
		}
		for (const target of targets) {
			if (!target.startsWith("/")) {
				throw new Error(`Expected an absolute watch path: ${target}`);
			}
		}
		const watch = targets.size === 0 ? undefined : loadWatch();
		const routes = new Map<string, string>();
		const next = new Map<string, Interest>();
		const denied = new Map<string, Edge>();
		const observed = new Map<string, BigIntStats>();
		const lookup = (path: string): BigIntStats | undefined => {
			const known = observed.get(path);
			if (known !== undefined) {
				return known;
			}
			const stats = readNode(path);
			if (stats !== undefined) {
				observed.set(path, stats);
			}
			return stats;
		};
		for (let pass = 1; pass <= MAX_SYNC_PASSES; pass++) {
			if (watch === undefined) {
				break;
			}
			try {
				for (const target of targets) {
					routes.set(
						target,
						trace(target, lookup, this.#mode === "paths", (node, changes) => {
							const interest = this.#attach(watch, next, target, node, changes);
							if (interest === undefined && !changes && node.stats.isDirectory()) {
								recordEdge(denied, target, node.path, deniedStamp(node.stats));
							}
							return interest;
						}),
					);
				}
				break;
			} catch (error) {
				this.#closeUnused(next, this.#interests);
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
		this.#closeUnused(this.#interests, next);
		this.#interests = next;
		this.#denied = denied;
		this.#checkDeniedLater();
		for (const [path, route] of this.#routes) {
			// An ordinary re-sync can retire a vnode with a pending kernel event. Do not lose that invalidation.
			const updated = routes.get(path);
			if (updated !== undefined && updated !== route && !this.#reported.has(path)) {
				this.#queue([path]);
			}
		}
		this.#routes = routes;
		this.#reported.clear();
	}

	close(): void {
		this.#closed = true;
		for (const { binding } of this.#interests.values()) {
			binding.close();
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
		changes: boolean,
	): Interest | undefined {
		// Keep the identity registration when adding or removing an entry watch on the same directory, so any
		// coalesced rename there survives. Shared ancestors (and alternate spellings of a vnode) share registrations.
		const key = `${changes ? "changes" : "identity"}:${vnodeKey(stats)}`;
		const file = changes && stats.isFile();
		const enlisted = next.get(key);
		if (enlisted !== undefined) {
			enlisted.targets.add(target);
			return enlisted;
		}
		let binding = this.#interests.get(key)?.binding;
		if (binding === undefined || binding.revoked) {
			try {
				const opened = watch(path, changes, (identity, error) => this.#event(key, binding, identity, error));
				if (opened.dev !== stats.dev || opened.ino !== stats.ino) {
					opened.close();
					throw RETRY;
				}
				binding = { ...opened, revoked: false };
			} catch (error) {
				if (error === RETRY || moved(error)) {
					throw RETRY;
				}
				if (!file && unavailable(error)) {
					return undefined;
				}
				throw error;
			}
		}
		const interest = { binding, file, targets: new Set([target]), edges: new Map<string, Edge>() };
		next.set(key, interest);
		return interest;
	}

	#closeUnused(from: Map<string, Interest>, keep: Map<string, Interest>): void {
		for (const [key, { binding }] of from) {
			if (keep.get(key)?.binding !== binding) {
				binding.close();
			}
		}
	}

	#checkDeniedLater(): void {
		if (this.#denied.size === 0) {
			clearInterval(this.#deniedTimer);
			this.#deniedTimer = undefined;
		} else {
			this.#deniedTimer ??= setInterval(() => this.#checkDenied(), DENIED_CHECK_MS).unref();
		}
	}

	#checkDenied(): void {
		// chmod/ACL changes on a directory we could not open do not notify its parent's vnode.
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

	#event(
		key: string,
		binding: Binding | undefined,
		identity: boolean,
		error: NodeJS.ErrnoException | undefined,
	): void {
		const interest = this.#interests.get(key);
		if (interest === undefined || binding !== interest.binding) {
			return;
		}
		if (error !== undefined) {
			binding.revoked = true;
			// Darwin removes the knote on REVOKE. Treat that as an invalidation, without reusing its dead registration.
			if (!(identity && error.code === "ESTALE")) {
				this.#fail(error);
				return;
			}
		}
		if (identity || interest.file) {
			this.#queue(interest.targets);
			return;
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

/** Walk components rather than realpath alone: every link and the ancestry on both sides matters. */
function trace(
	target: string,
	lookup: (path: string) => BigIntStats | undefined,
	fileContents: boolean,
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
		if (attach({ path, stats }, fileContents && stats.isFile() && parts.length === 0) === undefined) {
			observeEdge(parent, target, path, stats, attach);
		}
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
			break;
		}
		if (name === "..") {
			path = dirname(path);
			parent = undefined;
		} else {
			parent = { path, stats };
			path = joinPath(path, name);
		}
	}
	return route.join("\0");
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
	const interest = attach(parent, true);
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
