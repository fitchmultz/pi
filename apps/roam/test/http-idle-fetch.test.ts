// `httpIdleFetch` (`src/api/v1/worker.ts`): applies a session's HTTP idle limit through the process dispatcher without
// owning a pool, loading undici on the first request; a failed load is retried, and stalled headers and bodies time
// out without poisoning the fetch for later requests.

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { registerHooks } from "node:module";
import { describe, it, type TestContext } from "node:test";
import { isTransportFetch } from "@earendil-works/pi-ai";
import { httpIdleFetch } from "@earendil-works/pi-roam/v1/worker";

/** A server on a loopback port of its own, closed with its sockets after `t`. */
async function listen(
	t: TestContext,
	handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
	const server = createServer(handler);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			resolve();
		});
	});
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address !== null && typeof address !== "string");
	return `http://127.0.0.1:${address.port}`;
}

/** Asserts `error` is undici's timeout for `code`. */
function assertTimeout(error: unknown, code: string): void {
	assert.ok(error instanceof TypeError);
	assert.ok(error.cause instanceof Error);
	assert.equal((error.cause as Error & { code?: unknown }).code, code);
}

await describe("httpIdleFetch", async () => {
	await it("loads undici on the first request, shares it across concurrent requests, and retries after a failed load", async (t) => {
		const url = await listen(t, (_request, response) => response.end("ok"));
		let loads = 0;
		const hooks = registerHooks({
			resolve(specifier, context, nextResolve) {
				if (specifier === "undici") {
					loads += 1;
					if (loads === 1) {
						throw new Error("undici unavailable");
					}
				}
				return nextResolve(specifier, context);
			},
		});
		try {
			const idleFetch = httpIdleFetch(1000);
			assert.ok(isTransportFetch(idleFetch));
			assert.equal(loads, 0, "making the fetch loads no undici");
			const first = await Promise.allSettled([
				idleFetch(`${url}/first`, { signal: AbortSignal.timeout(5000) }),
				idleFetch(`${url}/second`, { signal: AbortSignal.timeout(5000) }),
			]);
			for (const result of first) {
				assert.equal(result.status, "rejected");
				assert.match(String(result.reason), /undici unavailable/);
			}
			assert.equal(loads, 1, "concurrent requests shared the one failed load");
			const response = await idleFetch(`${url}/ok`, { signal: AbortSignal.timeout(5000) });
			assert.equal(await response.text(), "ok");
			assert.equal(loads, 2, "the next request loaded undici again");
			const next = await idleFetch(`${url}/next`, { signal: AbortSignal.timeout(5000) });
			assert.equal(await next.text(), "ok");
			assert.equal(loads, 2, "later requests reuse the loaded dispatcher");
		} finally {
			hooks.deregister();
		}
	});

	await it("times out stalled headers and bodies, then keeps serving later requests", async (t) => {
		const url = await listen(t, (request, response) => {
			if (request.url === "/headers") {
				return;
			}
			if (request.url === "/body") {
				response.writeHead(200);
				response.write("first chunk");
				return;
			}
			response.end("ok");
		});
		const idleFetch = httpIdleFetch(100);
		await assert.rejects(idleFetch(`${url}/headers`, { signal: AbortSignal.timeout(5000) }), (error: unknown) => {
			assertTimeout(error, "UND_ERR_HEADERS_TIMEOUT");
			return true;
		});
		const stalled = await idleFetch(`${url}/body`, { signal: AbortSignal.timeout(5000) });
		await assert.rejects(stalled.text(), (error: unknown) => {
			assertTimeout(error, "UND_ERR_BODY_TIMEOUT");
			return true;
		});
		const response = await idleFetch(`${url}/ok`, { signal: AbortSignal.timeout(5000) });
		assert.equal(await response.text(), "ok");
	});
});
