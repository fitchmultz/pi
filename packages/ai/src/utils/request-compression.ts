import { raceWithAbortSignal } from "./abort.ts";

const MIN_COMPRESSION_BYTES = 1024;

function isAnthropicEndpoint(input: Parameters<typeof globalThis.fetch>[0]): boolean {
	let url: URL;
	try {
		url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
	} catch {
		return false;
	}
	return (
		url.origin === "https://api.anthropic.com" &&
		url.pathname === "/v1/messages" &&
		url.username === "" &&
		url.password === ""
	);
}

function gzip(
	bytes: Uint8Array<ArrayBuffer>,
	signal: AbortSignal | null | undefined,
): Promise<Uint8Array<ArrayBuffer> | undefined> | undefined {
	// Native acquisition keeps Node builtins out of browser bundles.
	const zlib =
		typeof process !== "undefined" && typeof process.getBuiltinModule === "function"
			? process.getBuiltinModule("node:zlib")
			: undefined;
	let compression: Promise<Uint8Array<ArrayBuffer> | undefined> | undefined;
	if (zlib?.gzip) {
		compression = new Promise<Uint8Array<ArrayBuffer> | undefined>((resolve) => {
			// Prefer upload latency over maximum compression; do not block the event loop.
			zlib.gzip(bytes, { level: 1 }, (error, result) => resolve(error ? undefined : new Uint8Array(result)));
		});
	} else if (typeof CompressionStream !== "undefined") {
		// Direct Anthropic Messages permits Content-Encoding in its browser CORS preflight.
		const body = new Blob([bytes])
			.stream()
			.pipeThrough(new CompressionStream("gzip"), { signal: signal ?? undefined });
		compression = new Response(body).arrayBuffer().then((buffer) => new Uint8Array(buffer));
	}
	return compression;
}

async function tryCompression(
	bytes: Uint8Array<ArrayBuffer>,
	signal: AbortSignal | null | undefined,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
	try {
		const compression = gzip(bytes, signal);
		if (compression) {
			// Native work may be queued behind unrelated thread-pool jobs. Stop waiting
			// promptly on cancellation while still observing any late result/rejection.
			return await (signal ? raceWithAbortSignal(compression, signal) : compression);
		}
	} catch {
		// Compression is an optimization, not a prerequisite for a request.
	}
	return undefined;
}

/** Endpoint support evidence and deliberate exclusions are recorded in docs/compression.md. */
async function compressRequest(
	input: Parameters<typeof globalThis.fetch>[0],
	init?: RequestInit,
): Promise<RequestInit | undefined> {
	if (init?.method?.toUpperCase() !== "POST" || typeof init.body !== "string") {
		return init;
	}
	if (!isAnthropicEndpoint(input)) {
		return init;
	}
	const headers = uncompressedJsonHeaders(init.headers);
	if (!headers) {
		return init;
	}
	return compressBody(init, headers, init.body);
}

function uncompressedJsonHeaders(input: RequestInit["headers"]): Headers | undefined {
	const headers = new Headers(input);
	if (
		headers.has("content-encoding") ||
		headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
	) {
		return undefined;
	}
	return headers;
}

async function compressBody(init: RequestInit, headers: Headers, body: string): Promise<RequestInit> {
	const bytes = new TextEncoder().encode(body);
	if (bytes.byteLength < MIN_COMPRESSION_BYTES) {
		return init;
	}
	init.signal?.throwIfAborted();
	const compressed = await tryCompression(bytes, init.signal);
	init.signal?.throwIfAborted();
	if (!compressed || compressed.byteLength >= bytes.byteLength) {
		return init;
	}
	headers.set("content-encoding", "gzip");
	// The transport must calculate the length from the compressed bytes.
	headers.delete("content-length");
	return { ...init, headers, body: compressed };
}

export function createAnthropicRequestCompressionFetch(fetch?: typeof globalThis.fetch): typeof globalThis.fetch {
	return async (input, init) => (fetch ?? globalThis.fetch)(input, await compressRequest(input, init));
}
