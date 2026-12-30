// The upload seam (`send.ts`): `putFile` resolves the route's status for every end of its request but the caller's
// abort: a status that landed or refused, 0 for a network failure, a request the browser aborted, or one that couldn't
// be sent (reported); it rejects only with the signal's reason, also when aborted before anything was sent. A fake
// `XMLHttpRequest` plays each end. Run with `node --test` (no browser).

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { CHUNK_SIZE, CHUNK_THRESHOLD } from "../own.ts";
import { putFile } from "../send.ts";

/** How the fake request ends: an answer of that status, a network failure, a browser abort, a throwing send, or held. */
type End = number | "error" | "abort" | "throw" | "held" | { status: number; json?: object; loaded?: number };

let end: End = 200;
/** The fake request made last, to abort it from the caller's signal. */
let last: FakeRequest | undefined;
let script: End[] = [];
let requests: FakeRequest[] = [];

/** A fake `XMLHttpRequest`: its `send` ends as `end` says. */
class FakeRequest {
	readonly upload: { onprogress?: ((event: { loaded: number }) => void) | null } = {};
	status = 0;
	responseText = "";
	method = "";
	url = "";
	body: Blob | string | null = null;
	onload?: () => void;
	onerror?: () => void;
	onabort?: () => void;
	constructor() {
		last = this;
		requests.push(this);
	}
	open(method: string, url: string): void {
		this.method = method;
		this.url = url;
	}
	setRequestHeader(): void {}
	send(body: Blob | string | null): void {
		this.body = body;
		const next = script.shift() ?? end;
		if (next === "throw") throw new Error("the test's send refused");
		if (next === "held") return;
		queueMicrotask(() => {
			if (next === "error") this.onerror?.();
			else if (next === "abort") this.onabort?.();
			else if (typeof next === "number") {
				this.status = next;
				this.onload?.();
			} else {
				if (next.loaded !== undefined) this.upload.onprogress?.({ loaded: next.loaded });
				this.status = next.status;
				this.responseText = JSON.stringify(next.json ?? {});
				this.onload?.();
			}
		});
	}
	abort(): void {
		this.onabort?.();
	}
}

const FILE = new File(["bytes"], "crash.log");
const LARGE = new File([new Uint8Array(CHUNK_THRESHOLD + 1)], "large.bin");
const ID = "a".repeat(32);
const START = { status: 200, json: { uploadId: ID, url: "/up?day=token", chunkSize: CHUNK_SIZE, offset: 0 } };
const SINGLE_CHUNK = { ...START, json: { ...START.json, chunkSize: LARGE.size } };
const CHUNK_IDLE_MS = 60_000;

/** A `putFile` with a live signal, as it settles: its status, or what it rejected with. */
const settled = () =>
	putFile("/up", FILE, () => {}, new AbortController().signal).catch((error: unknown) => ({ rejected: error }));

describe("putFile", () => {
	const real = globalThis.XMLHttpRequest;
	beforeEach(() => {
		end = 200;
		script = [];
		requests = [];
		Object.assign(globalThis, { XMLHttpRequest: FakeRequest });
	});
	afterEach(() => {
		Object.assign(globalThis, { XMLHttpRequest: real });
	});

	it("resolves the route's status: landed, refused, or 0 for a network failure", async () => {
		for (const [ends, status] of [
			[200, 200],
			[403, 403],
			["error", 0],
		] as const) {
			end = ends;
			assert.equal(await putFile("/up", FILE, () => {}, new AbortController().signal), status);
		}
	});

	// Astra, milestone 4: these rejected, and the composer's chip stayed uploading for good.
	it("resolves 0 for a request the browser aborted, and for one that couldn't be sent (reported)", async () => {
		end = "abort";
		assert.equal(await settled(), 0, "a PUT the browser aborted resolves 0");
		end = "throw";
		// `reportError` writes one console line.
		const reported = mock.method(console, "error", () => {});
		try {
			assert.equal(await settled(), 0, "a PUT that couldn't be sent resolves 0");
		} finally {
			reported.mock.restore();
		}
		assert.equal(reported.mock.callCount(), 1);
		assert.match(String(reported.mock.calls[0]?.arguments[0]), /files: an upload could not be sent/);
	});

	it("rejects with the signal's reason once the caller aborts, before or while sending", async () => {
		const before = new AbortController();
		before.abort(new Error("gone before"));
		await assert.rejects(
			putFile("/up", FILE, () => {}, before.signal),
			/gone before/,
		);
		end = "held";
		const during = new AbortController();
		const sending = putFile("/up", FILE, () => {}, during.signal);
		assert.ok(last !== undefined);
		during.abort(new Error("gone while sending"));
		await assert.rejects(sending, /gone while sending/);
	});

	it("still uses one PUT at 16 MiB and removes its abort listener when it settles", async (t) => {
		const file = new File([LARGE.slice(0, CHUNK_THRESHOLD)], "limit.bin");
		const signal = new AbortController().signal;
		const added = t.mock.method(signal, "addEventListener");
		const removed = t.mock.method(signal, "removeEventListener");
		assert.equal(await putFile("/up?once=token", file, () => {}, signal), 200);
		assert.deepEqual(
			requests.map(({ method, url }) => [method, url]),
			[["PUT", "/up?once=token"]],
		);
		assert.equal(requests[0]?.body, file);
		assert.equal(added.mock.callCount(), 1);
		assert.equal(removed.mock.callCount(), 1);
		assert.equal(added.mock.calls[0]?.arguments[1], removed.mock.calls[0]?.arguments[1]);
	});

	it("retries transient replies, resyncs on 409, and never moves byte progress backward", async () => {
		script = [
			START,
			{ status: 503, loaded: CHUNK_SIZE },
			{ status: 200, json: { offset: CHUNK_SIZE }, loaded: 5 },
			{ status: 409, json: { offset: CHUNK_THRESHOLD } },
			{ status: 200, json: { offset: LARGE.size }, loaded: 50 },
			"error",
			200,
		];
		const progress: number[] = [];
		assert.equal(
			await putFile("/up?once=token", LARGE, (sent) => progress.push(sent), new AbortController().signal),
			200,
		);
		assert.deepEqual(progress, [CHUNK_SIZE, CHUNK_THRESHOLD, LARGE.size]);
		const upload = `/up?day=token&upload=${ID}`;
		assert.deepEqual(
			requests.map(({ method, url, body }) => [method, url, body instanceof Blob ? body.size : body]),
			[
				["POST", "/up?once=token", JSON.stringify({ size: LARGE.size })],
				["PUT", `${upload}&offset=0`, CHUNK_SIZE],
				["PUT", `${upload}&offset=0`, CHUNK_SIZE],
				["PUT", `${upload}&offset=${CHUNK_SIZE}`, CHUNK_SIZE],
				["PUT", `${upload}&offset=${CHUNK_THRESHOLD}`, 1],
				["POST", `${upload}&complete=1`, null],
				["POST", `${upload}&complete=1`, null],
			],
		);
	});

	it("does not retry the single-use start, preserving the first reply or network failure", async () => {
		for (const [first, status] of [
			["error", 0],
			[500, 500],
			[503, 503],
		] as const) {
			requests = [];
			script = [first, 401];
			assert.equal(await putFile("/up?once=token", LARGE, () => {}, new AbortController().signal), status);
			assert.deepEqual(
				requests.map(({ method }) => method),
				["POST"],
			);
		}
	});

	it("aborts an inactive chunk as a network failure and retries the same offset", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const aborted = t.mock.method(FakeRequest.prototype, "abort");
		script = [SINGLE_CHUNK, "held", { status: 200, json: { offset: LARGE.size } }, 200];
		const sending = putFile("/up", LARGE, () => {}, new AbortController().signal);
		await new Promise<void>((resolve) => setImmediate(resolve));
		const stalled = last;
		assert.equal(stalled?.method, "PUT");
		t.mock.timers.tick(CHUNK_IDLE_MS);
		assert.equal(aborted.mock.callCount(), 1, "an XHR with no events must be aborted before the session expires");
		assert.equal(aborted.mock.calls[0]?.this, stalled);
		await new Promise<void>((resolve) => setImmediate(resolve));
		t.mock.timers.tick(1000); // Past the first retry's backoff.
		assert.equal(await sending, 200);
		assert.deepEqual(
			requests.map(({ method }) => method),
			["POST", "PUT", "PUT", "POST"],
		);
		assert.equal(requests[2]?.url, stalled?.url);
		assert.equal(aborted.mock.callCount(), 1);
	});

	it("gives an actively progressing chunk a fresh inactivity deadline and clears it on success", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const aborted = t.mock.method(FakeRequest.prototype, "abort");
		script = [SINGLE_CHUNK, "held", 200];
		const sending = putFile("/up", LARGE, () => {}, new AbortController().signal);
		await new Promise<void>((resolve) => setImmediate(resolve));
		const active = last;
		assert.ok(active !== undefined);
		assert.equal(active.method, "PUT");
		t.mock.timers.tick(CHUNK_IDLE_MS - 1000);
		active.upload.onprogress?.({ loaded: 1 });
		t.mock.timers.tick(CHUNK_IDLE_MS - 1000);
		assert.equal(aborted.mock.callCount(), 0, "progress since the original deadline keeps the request alive");
		active.status = 200;
		active.responseText = JSON.stringify({ offset: LARGE.size });
		active.onload?.();
		assert.equal(await sending, 200);
		t.mock.timers.tick(CHUNK_IDLE_MS);
		assert.equal(aborted.mock.callCount(), 0, "the settled chunk leaves no watchdog behind");
	});

	it("discards abandoned sessions after refusals or exhausted chunk retries", async (t) => {
		const discard = t.mock.method(globalThis, "fetch", async () => new Response());
		for (const status of [400, 401, 403, 409, 413, 503]) {
			requests = [];
			discard.mock.resetCalls();
			// A refused chunk must not consume the next scripted reply; a transient one can exhaust its retries.
			script = status === 503 ? [START, status, status, status, status] : [START, status, 200];
			assert.equal(await putFile("/up", LARGE, () => {}, new AbortController().signal), status);
			assert.deepEqual(
				requests.map(({ method }) => method),
				status === 503 ? ["POST", "PUT", "PUT", "PUT", "PUT"] : ["POST", "PUT"],
			);
			assert.equal(discard.mock.callCount(), 1);
			assert.deepEqual(discard.mock.calls[0]?.arguments, [
				`/up?day=token&upload=${ID}`,
				{ method: "DELETE", keepalive: true },
			]);
		}
	});

	it("does not delete a file whose completion may still be running after the caller aborts", async (t) => {
		const discard = t.mock.method(globalThis, "fetch", async () => new Response());
		script = [
			{ ...START, json: { ...START.json, chunkSize: LARGE.size } },
			{ status: 200, json: { offset: LARGE.size } },
			"held",
		];
		const controller = new AbortController();
		const sending = putFile("/up", LARGE, () => {}, controller.signal);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.match(last?.url ?? "", /&complete=1$/);
		const reason = new Error("canceled while completing");
		controller.abort(reason);
		await assert.rejects(sending, reason);
		assert.equal(discard.mock.callCount(), 0);
	});

	it("discards the upload if the server definitively refuses its first completion", async (t) => {
		const discard = t.mock.method(globalThis, "fetch", async () => new Response());
		script = [
			{ ...START, json: { ...START.json, chunkSize: LARGE.size } },
			{ status: 200, json: { offset: LARGE.size } },
			400,
		];
		assert.equal(await putFile("/up", LARGE, () => {}, new AbortController().signal), 400);
		assert.equal(discard.mock.callCount(), 1);
	});

	it("aborts the active chunk and asks the server to discard it without waiting", async (t) => {
		const discard = t.mock.method(globalThis, "fetch", async () => {
			throw new Error("gone offline");
		});
		const aborted = t.mock.method(FakeRequest.prototype, "abort");
		script = [START, "held"];
		const controller = new AbortController();
		const sending = putFile("/up", LARGE, () => {}, controller.signal);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(last?.method, "PUT");
		const reason = new Error("file removed");
		controller.abort(reason);
		await assert.rejects(sending, reason);
		assert.equal(aborted.mock.callCount(), 1);
		assert.deepEqual(discard.mock.calls[0]?.arguments, [
			`/up?day=token&upload=${ID}`,
			{ method: "DELETE", keepalive: true },
		]);
	});
});
