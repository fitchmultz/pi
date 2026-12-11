// The `@` search on a machine whose pi-env daemon searches (`openFileSearch`): the daemon walks the folder once into its
// memory and ranks each query there (fzf-like), so a query costs a round trip, not a listing of the whole folder
// (`search.ts`, which stays for machines without it). One `FileIndex` per `Files` object, kept while it lives (its `linger` keeps it over typing pauses and a
// closed list): one walk, of the folder last searched over the connection last reached; another folder or connection
// starts a new one. A walk goes stale, as nothing tells it of changed files: a query once it is `REFRESH_FACTOR` times
// as old as it took (at least `REFRESH_MIN_MS`) starts the next walk, and queries answer from the current one until the
// next is complete, so a refresh never shows a half-walked folder. A query on a walk still under way asks again every
// `WALKING_MS` until `WALKING_WAIT_MS` after the walk's start, so the first query in a repository sees it whole, and a
// folder too large for that (a home folder) answers what was found so far. Dotted paths go last unless the query is
// dotted (`dotted`), as in `search.ts`; otherwise the daemon's order.

import { setTimeout as delay } from "node:timers/promises";
import { awaitWithContext, BACKGROUND_CONTEXT, type Context } from "@earendil-works/p4/v1";
import type { ExecutionEnv, FileError, Result } from "@earendil-works/p4/v1/server";
import type { MachineHost } from "@earendil-works/p4/v1/server/environments";
import type { FilesFound } from "./contract.ts";
import { dotted } from "./dotted.ts";
import { must } from "./places.ts";
import { SEARCH_MAX } from "./search.ts";

/** The searches of one `Files` object (see the file's head). */
export class FileIndex {
	#current: Walk | undefined;
	#next: Walk | undefined;

	/**
	 * The best `SEARCH_MAX` entries below `folder` (placed) on `at` for `query`, through the daemon's search; `undefined`
	 * where it has none: `searchFiles` answers then.
	 */
	async search(at: MachineHost, folder: string, query: string, context: Context): Promise<FilesFound | undefined> {
		if (at.env.openFileSearch === undefined) {
			this.close();
			return undefined;
		}
		let walk = this.#current;
		if (walk === undefined || walk.env !== at.env || walk.folder !== folder) {
			this.close();
			walk = publishWalk(at.env, folder, (created) => {
				this.#current = created;
				retain(created);
			});
		} else {
			retain(walk);
		}
		try {
			if (await awaitWithContext(walk.unsupported, context)) return undefined;
			const fresh = await this.#fromNext(at.env, folder, query, context);
			if (fresh !== undefined) return answer(fresh, query);
			// Another query may have promoted a refreshed walk for the same env and folder meanwhile.
			if (
				this.#current !== undefined &&
				this.#current !== walk &&
				this.#current.env === at.env &&
				this.#current.folder === folder
			) {
				const promoted = this.#current;
				retain(promoted);
				release(walk);
				walk = promoted;
			}
			if (this.#current === walk && this.#next === undefined && stale(walk)) {
				publishWalk(at.env, folder, (created) => {
					this.#next = created;
				});
			}
			return answer(await this.#walked(walk, query, context), query);
		} finally {
			release(walk);
		}
	}

	/** Retires every kept walk (closing each once in-flight queries finish); the next search starts anew. */
	close(): void {
		for (const walk of [this.#current, this.#next]) if (walk !== undefined) retire(walk);
		this.#current = undefined;
		this.#next = undefined;
	}

	/** The next walk's answer once it is complete for `(env, folder)`, which then replaces the current walk; else `undefined`. */
	async #fromNext(env: ExecutionEnv, folder: string, query: string, context: Context): Promise<Found | undefined> {
		const next = this.#next;
		if (next === undefined || next.env !== env || next.folder !== folder) return undefined;
		retain(next);
		try {
			const found = await this.#asked(next, query, context);
			if (!found.complete || this.#next !== next) return undefined;
			if (this.#current !== undefined) retire(this.#current);
			this.#current = next;
			this.#next = undefined;
			return found;
		} finally {
			release(next);
		}
	}

	/**
	 * `walk` asked for `query`, again every `WALKING_MS` while it walks, until `WALKING_WAIT_MS` after its start: a
	 * folder too large to walk by then (a home folder) answers what was found so far without waiting.
	 */
	async #walked(walk: Walk, query: string, context: Context): Promise<Found> {
		const until = walk.started + WALKING_WAIT_MS;
		for (;;) {
			const found = await this.#asked(walk, query, context);
			if (found.complete || Date.now() >= until) return found;
			await delay(WALKING_MS, undefined, { signal: context.abortSignal }).catch((error) => {
				context.abortSignal?.throwIfAborted();
				throw error;
			});
		}
	}

	/**
	 * `walk` asked for `query`. A walk that couldn't start, or a failure that is not the caller's cancellation (the
	 * connection lost), ends the walk, so the next search starts anew, and is thrown as the machine's refusal.
	 */
	async #asked(walk: Walk, query: string, context: Context): Promise<Found> {
		let search: Result<FileSearch, FileError>;
		try {
			search = await awaitWithContext(walk.search, context);
		} catch (error) {
			context.abortSignal?.throwIfAborted();
			this.#forget(walk);
			throw error;
		}
		if (!search.ok) this.#forget(walk);
		const result = await must(search).query(query, { limit: ASKED }, context);
		if (!result.ok) {
			context.abortSignal?.throwIfAborted();
			this.#forget(walk);
		}
		const found = must(result);
		if (found.complete) walk.walked ??= Date.now() - walk.started;
		return found;
	}

	/** Drops `walk` wherever it is kept, and retires it once in-flight callers finish. */
	#forget(walk: Walk): void {
		if (this.#current === walk) this.#current = undefined;
		if (this.#next === walk) this.#next = undefined;
		retire(walk);
	}
}

/** A daemon's search of one folder, as `openFileSearch` opens it. */
type FileSearch = Extract<Awaited<ReturnType<NonNullable<ExecutionEnv["openFileSearch"]>>>, { ok: true }>["value"];

/** What one query of a daemon's search answers. */
type Found = Extract<Awaited<ReturnType<FileSearch["query"]>>, { ok: true }>["value"];

/**
 * One walk of `folder` over `env`: its search as it opens (`unsupported`: the daemon has none, released before it),
 * when it started, how long it took once a query found it complete, and active caller retention so a concurrent
 * folder switch or close cannot end the daemon handle under an in-flight query.
 */
type Walk = {
	readonly env: ExecutionEnv;
	readonly folder: string;
	readonly started: number;
	readonly search: Promise<Result<FileSearch, FileError>>;
	readonly unsupported: Promise<boolean>;
	walked?: number;
	uses: number;
	retired: boolean;
	ended: boolean;
};

/** Names a walk leaves out with everything below them, as `listFiles` does for `search.ts`. */
const EXCLUDE = ["node_modules"];

/**
 * Publishes a walk of `folder` over `env` before invoking `openFileSearch`, so even a synchronous re-entrant
 * `search()` or `close()` sees and retires the walk cleanly instead of overwriting and leaking its handle.
 */
function publishWalk(env: ExecutionEnv, folder: string, publish: (walk: Walk) => void): Walk {
	const {
		promise: search,
		resolve: resolveSearch,
		reject: rejectSearch,
	} = Promise.withResolvers<Result<FileSearch, FileError>>();
	// Keep detached/cancelled opens from emitting unhandled rejections.
	search.catch(() => {});
	const unsupported = search.then(
		(opened) => !opened.ok && opened.error.code === "not_supported",
		() => false,
	);
	const walk: Walk = {
		env,
		folder,
		started: Date.now(),
		search,
		unsupported,
		uses: 0,
		retired: false,
		ended: false,
	};
	publish(walk);
	try {
		// Called only once `FileIndex.search` found the environment searching.
		env.openFileSearch!(folder, { exclude: EXCLUDE }, BACKGROUND_CONTEXT).then(resolveSearch, rejectSearch);
	} catch (error) {
		rejectSearch(error);
	}
	return walk;
}

/** Pins `walk` so its daemon handle stays open while an in-flight search uses it. */
function retain(walk: Walk): void {
	walk.uses += 1;
}

/** Releases one in-flight search pin on `walk`, closing the daemon handle if `walk` was retired. */
function release(walk: Walk): void {
	walk.uses -= 1;
	if (walk.retired && walk.uses === 0) end(walk);
}

/** Marks `walk` retired and closes its daemon handle immediately when no in-flight search holds it. */
function retire(walk: Walk): void {
	walk.retired = true;
	if (walk.uses === 0) end(walk);
}

/** Ends `walk`'s search in the daemon once, once it opened; detached close failures are contained. */
function end(walk: Walk): void {
	if (walk.ended) return;
	walk.ended = true;
	void walk.search.then(
		(opened) => (opened.ok ? opened.value.close(BACKGROUND_CONTEXT).catch(() => {}) : undefined),
		() => {},
	);
}

/** How much older than its walk took a walk may grow before a query starts the next one. */
const REFRESH_FACTOR = 5;

/** The least age at which a walk is refreshed: a repository walked in milliseconds is not walked on every keystroke. */
const REFRESH_MIN_MS = 1_000;

/** Whether `walk` is due to be walked again: complete, and older than its refresh age. */
function stale(walk: Walk): boolean {
	return (
		walk.walked !== undefined && Date.now() - walk.started >= Math.max(REFRESH_MIN_MS, REFRESH_FACTOR * walk.walked)
	);
}

/** How long after a walk's start queries wait for it to complete, at most. */
const WALKING_WAIT_MS = 600;

/** How often a query waiting on a walk asks again. */
const WALKING_MS = 50;

/** How many matches a query asks the daemon for: room to put dotted ones last and still answer `SEARCH_MAX`. */
const ASKED = 3 * SEARCH_MAX;

/**
 * What `found` answers for `query`: the best `SEARCH_MAX`, dotted paths last unless `query` is dotted, each scored by
 * its place (the first highest), and cut while the walk is under way or was cut.
 */
function answer(found: Found, query: string): FilesFound {
	const asksDotted = dotted(query);
	const first = found.matches.filter((match) => asksDotted || !dotted(match.path));
	const last = asksDotted ? [] : found.matches.filter((match) => dotted(match.path));
	const best = [...first, ...last].slice(0, SEARCH_MAX);
	return {
		files: best.map(({ path, dir }, index) => ({
			path,
			kind: dir ? "directory" : "file",
			score: best.length - index,
		})),
		partial: !found.complete || found.truncated,
	};
}
