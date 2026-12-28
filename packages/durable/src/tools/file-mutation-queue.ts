import type { Context } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "../env/index.ts";

/** Tail of the mutation chain of each file, keyed by file system id and canonical path. */
const queues = new Map<string, Promise<void>>();

async function mutationKey(env: ExecutionEnv, path: string, context: Context): Promise<string> {
	const absolutePath = getOrThrow(await env.absolutePath(path, context));
	return `${env.id}\0${await canonical(env, absolutePath, context)}`;
}

/**
 * Missing files and symlinks with unresolvable targets use the canonical parent and entry name, so directory
 * aliases share one key even before a file is created.
 */
async function canonical(env: ExecutionEnv, absolutePath: string, context: Context): Promise<string> {
	const result = await env.canonicalPath(absolutePath, context);
	if (result.ok) return result.value;
	if (result.error.code === "not_supported") return absolutePath;
	if (result.error.code === "aborted") throw result.error;
	if (result.error.code !== "not_found") {
		const info = await env.fileInfo(absolutePath, context);
		if (!info.ok || info.value.kind !== "symlink") throw result.error;
	}
	// The file system splits the path, so a name may contain characters that are separators elsewhere.
	const parent = getOrThrow(await env.joinPath([absolutePath, ".."], context));
	if (parent === absolutePath || !absolutePath.startsWith(parent)) return absolutePath;
	const name = absolutePath.slice(parent.length + (/[/\\]$/.test(parent) ? 0 : 1));
	return getOrThrow(await env.joinPath([await canonical(env, parent, context), name], context));
}

/** Serialize a mutation of one file with `edit`, `write`, and any batch that includes it. */
export function withFileMutationQueue<T>(
	env: ExecutionEnv,
	path: string,
	fn: () => Promise<T>,
	context: Context,
): Promise<T> {
	return withFileMutationQueues(env, [path], fn, context);
}

/**
 * Reserve all files together in the order their sets of canonical keys resolve. Disjoint sets run in parallel.
 * Cancellation stops the wait, never a running mutation. Not a lock against `bash` or other processes.
 */
export async function withFileMutationQueues<T>(
	env: ExecutionEnv,
	paths: readonly string[],
	fn: () => Promise<T>,
	context: Context,
): Promise<T> {
	const signal = context.abortSignal;
	if (signal?.aborted) throw abortError(signal);
	if (paths.length === 0) return await fn();

	const resolvedKeys = await waitOrAbort(Promise.all(paths.map((path) => mutationKey(env, path, context))), signal);
	if (signal?.aborted) throw abortError(signal);
	const keys = [...new Set(resolvedKeys)];

	// Publish one tail without yielding, so even opposite path orders can only wait on earlier reservations.
	const previous = keys.map((key) => queues.get(key) ?? Promise.resolve());
	const gate = Promise.all(previous).then(() => undefined);
	const { promise: done, resolve: release } = Promise.withResolvers<void>();
	const tail = gate.then(
		() => done,
		() => done,
	);
	for (const key of keys) queues.set(key, tail);

	function cleanup(): void {
		release();
		for (const key of keys) {
			if (queues.get(key) === tail) queues.delete(key);
		}
	}

	try {
		await waitOrAbort(gate, signal);
	} catch (error) {
		// New arrivals must still wait for the writers ahead of this cancelled reservation.
		void gate.then(cleanup, cleanup);
		throw error;
	}
	try {
		if (signal?.aborted) throw abortError(signal);
		return await fn();
	} finally {
		cleanup();
	}
}

function waitOrAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) {
		void promise.catch(() => undefined);
		return Promise.reject(abortError(signal));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(abortError(signal));
		signal.addEventListener("abort", onAbort, { once: true });
		void promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(signal.aborted ? abortError(signal) : error);
			},
		);
	});
}

function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error("Operation aborted");
}
