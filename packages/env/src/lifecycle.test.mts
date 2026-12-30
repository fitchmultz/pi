import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection, type ConnectionOptions, type Json, type TransportEvents } from "./connection.ts";
import { connectionFetch, fetchWithEndpointHeaders } from "./http.ts";

const connections: Connection[] = [];
afterEach(async () => {
	await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

function replyFrame(type: number, id: number, json: Json): Buffer {
	const payload = Buffer.from(JSON.stringify(json));
	const frame = Buffer.alloc(13 + payload.length);
	frame.writeUInt32BE(9 + payload.length);
	frame.writeUInt8(type, 4);
	frame.writeUInt32BE(id, 5);
	frame.writeUInt32BE(payload.length, 9);
	frame.set(payload, 13);
	return frame;
}

interface WireRequest {
	type: number;
	id: number;
	json: Json;
}

function daemon(
	options: {
		onHello?: (events: TransportEvents) => void;
		onWrite?: (request: WireRequest, events: TransportEvents) => void;
		close?: () => void;
	} = {},
) {
	const frames: WireRequest[] = [];
	const close = vi.fn<() => void>(options.close ?? (() => {}));
	const start = vi.fn<NonNullable<ConnectionOptions["transport"]>>(async (token, events) => ({
		write(bytes: Uint8Array) {
			const wire = Buffer.from(bytes);
			const type = wire.readUInt8(4);
			const id = wire.readUInt32BE(5);
			const decoded: unknown = JSON.parse(wire.toString("utf8", 13, 13 + wire.readUInt32BE(9)));
			if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
				throw new Error("Expected a JSON object in the request frame");
			}
			const json: Json = { ...decoded };
			frames.push({ type, id, json });
			if (json.op === "hello") {
				events.data(
					Buffer.concat([
						Buffer.from(`PI-ENV ${token}\n`),
						replyFrame(2, id, { protocol: 1, cwd: "/", exe: "/pi-env", features: ["process"] }),
					]),
				);
				options.onHello?.(events);
			} else {
				options.onWrite?.({ type, id, json }, events);
			}
		},
		close,
	}));
	const connection = new Connection({ transport: start });
	connections.push(connection);
	return { connection, frames, close, start };
}

describe("pi-env request lifecycle", () => {
	it.each(["frame", "onStart", "write"] as const)(
		"deregisters a failed request after a synchronous %s error",
		async (phase) => {
			const fault = new Error(phase);
			const { connection, frames, start } = daemon({
				onWrite: () => {
					throw fault;
				},
			});
			const session = await connection.session();
			const controller = new AbortController();
			const onEvent = vi.fn<() => void>();
			const onStart = vi.fn<() => void>(() => {
				if (phase === "onStart") {
					throw fault;
				}
			});
			const failure = connection.request(
				"failing",
				{
					value: {
						toJSON() {
							if (phase === "frame") {
								throw fault;
							}
						},
					},
				},
				{ session, signal: controller.signal, onStart, onEvent },
			);
			await expect(failure).rejects.toBe(fault);
			// A late response on the failed request ID is ignored, even if write threw after handing bytes off.
			start.mock.calls[0]?.[1].data(replyFrame(4, 2, { kind: "output" }));
			expect(onEvent).not.toHaveBeenCalled();
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
			controller.abort();
			expect(frames.some(({ type }) => type === 5)).toBe(false);
			expect(onStart).toHaveBeenCalledTimes(phase === "frame" ? 0 : 1);
		},
	);

	it("fails startup if the stream ends synchronously after hello, then starts a fresh daemon", async () => {
		const onHello = vi.fn<(events: TransportEvents) => void>((events) =>
			events.end("daemon exited right after hello"),
		);
		const { connection, start, close } = daemon({ onHello });
		await expect(connection.info()).rejects.toThrow("daemon exited right after hello");
		expect(close).toHaveBeenCalledTimes(1);
		onHello.mockImplementation(() => {});
		await expect(connection.session()).resolves.toBe(2);
		expect(start).toHaveBeenCalledTimes(2);
	});

	it("rejects pending requests even when transport close throws synchronously", async () => {
		const { connection, close } = daemon({
			close: () => {
				throw new Error("close failed");
			},
		});
		const session = await connection.session();
		const { signal } = new AbortController();
		const request = connection.request("waiting", {}, { session, signal }).catch((error: unknown) => error);
		const shutdown = connection.close();
		expect(close).toHaveBeenCalledTimes(1);
		await expect(shutdown).resolves.toBeUndefined();
		await expect(request).resolves.toMatchObject({ message: "Connection closed" });
		expect(getEventListeners(signal, "abort")).toHaveLength(0);
	});

	it.each(["info", "request"] as const)("does not start the daemon for pre-aborted %s", async (operation) => {
		const { connection, start } = daemon();
		const signal = AbortSignal.abort();
		const result = operation === "info" ? connection.info(signal) : connection.request("stat", {}, { signal });
		await expect(result).rejects.toMatchObject({ code: "aborted" });
		expect(start).not.toHaveBeenCalled();
	});

	it("does not send lone surrogates in nested object keys or values", async () => {
		const { connection, frames } = daemon({ onWrite: ({ id }, events) => events.data(replyFrame(2, id, {})) });
		await connection.request("exec", { env: [{ ["KEY\udc00"]: "value\ud800", ["__proto__"]: "keep", ok: "🙂" }] });
		expect(frames[1]?.json).toEqual({ op: "exec", env: [{ ["KEY�"]: "value�", ["__proto__"]: "keep", ok: "🙂" }] });
	});
});

describe("pi-env HTTP lifetime", () => {
	it("cancels a stalled request body reader and never dispatches it", async () => {
		const controller = new AbortController();
		const reason = new Error("body aborted");
		const reading = Promise.withResolvers<undefined>();
		const cancel = vi.fn<(reason: unknown) => void>();
		const body = new ReadableStream<Uint8Array>(
			{ pull: () => reading.resolve(undefined), cancel },
			{ highWaterMark: 0 },
		);
		const endpoint = "https://example.test/mcp";
		const dispatch = vi.fn<() => Promise<Response>>(async () => new Response());
		const fetch = fetchWithEndpointHeaders(endpoint, { "X-Token": "token" }, dispatch);
		const init: RequestInit & { duplex: "half" } = {
			method: "POST",
			body,
			signal: controller.signal,
			duplex: "half",
		};
		const result = fetch(endpoint, init).catch((error: unknown) => error);
		await reading.promise;
		controller.abort(reason);
		await expect(result).resolves.toBe(reason);
		expect(cancel).toHaveBeenCalledWith(reason);
		expect(body.locked).toBe(false);
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("does not open HTTP or start a daemon for a pre-aborted fetch", async () => {
		const { connection, start } = daemon();
		const http = connectionFetch(connection);
		try {
			const reason = new Error("pre-aborted fetch");
			await expect(http.fetch("https://example.test", { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
			expect(start).not.toHaveBeenCalled();
		} finally {
			http.close();
		}
	});

	it(
		"rejects all fetches waiting for the HTTP subprocess and cancels its opening on close",
		{ timeout: 1000 },
		async () => {
			const processRequested = Promise.withResolvers<undefined>();
			const processCancelled = Promise.withResolvers<undefined>();
			const { connection, frames } = daemon({
				onWrite: ({ type, id, json }, events) => {
					if (json.op === "process") {
						processRequested.resolve(undefined);
					}
					if (type === 5) {
						events.data(replyFrame(3, id, { code: "aborted" }));
						processCancelled.resolve(undefined);
					}
				},
			});
			const http = connectionFetch(connection);
			try {
				const first = http.fetch("https://example.test/first").catch((error: unknown) => error);
				const second = http.fetch("https://example.test/second").catch((error: unknown) => error);
				await processRequested.promise;
				http.close();
				await expect(first).resolves.toMatchObject({ message: "Closed" });
				await expect(second).resolves.toMatchObject({ message: "Closed" });
				await processCancelled.promise;
				await expect(http.fetch("https://example.test/late")).rejects.toThrow("Closed");
				expect(frames.map(({ json }) => json.op)).toEqual(["hello", "process", undefined]);
			} finally {
				http.close();
			}
		},
	);
});
