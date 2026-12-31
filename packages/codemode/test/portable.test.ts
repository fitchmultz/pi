import { describe, expect, it, vi } from "vitest";
import {
	type CodemodeRemote,
	type CodemodeRemoteExchange,
	type CodemodeRemoteRequest,
	type CodemodeServeOptions,
	InlineCodemodeSandbox,
	loadQuickJSWasm,
	RemoteCodemodeSandbox,
} from "../src/index.ts";
import { type CodemodeRemoteMessage, serveCodemodeRemote } from "../src/portable.ts";

const wasm = loadQuickJSWasm();

/** An in-process remote that records what crosses the boundary, cloned as Workers RPC would. */
function recordingRemote(options: Partial<CodemodeServeOptions> = {}) {
	const exchanges: number[] = [];
	const served: Promise<void>[] = [];
	const remote: CodemodeRemote = {
		execute(request: CodemodeRemoteRequest, exchange: CodemodeRemoteExchange) {
			const done = serveCodemodeRemote(
				structuredClone(request),
				async (messages) => {
					exchanges.push(messages.length);
					return structuredClone(await exchange(structuredClone(messages)));
				},
				{ wasm, ...options },
			);
			served.push(done);
			return done;
		},
	};
	return { remote, exchanges, served };
}

describe("InlineCodemodeSandbox", () => {
	it("fails a script that computes past its interrupt budget as a timeout", async () => {
		const sandbox = new InlineCodemodeSandbox({ wasm, interruptBudget: 1_000 });
		for (const code of ["while (true) {}", "while (true) await null"]) {
			const result = await sandbox.execute(code, { timeoutMs: Number.POSITIVE_INFINITY });
			expect(result).toMatchObject({
				ok: false,
				error: { kind: "timeout", message: "Execution exceeded its interrupt budget of 1000" },
			});
		}
	});

	it("counts the budget across waits on tools", async () => {
		const sandbox = new InlineCodemodeSandbox({
			wasm,
			interruptBudget: 1_000,
			tools: [{ name: "tick", execute: () => 1 }],
		});
		const result = await sandbox.execute("for (;;) { for (let i = 0; i < 1e5; i++); await tools.tick(); }");
		expect(result).toMatchObject({ ok: false, error: { kind: "timeout" } });
		expect(result.calls.length).toBeGreaterThan(1);
	});

	it.each(["ok", "error"] as const)("keeps a completed %s call when the tool update hook throws", async (status) => {
		const clock = vi.spyOn(performance, "now").mockReturnValue(100);
		const sandbox = new InlineCodemodeSandbox({
			wasm,
			tools: [
				{
					name: "read",
					execute: () => {
						clock.mockReturnValue(125);
						if (status === "error") throw new Error("read failed");
						return "done";
					},
				},
			],
		});
		try {
			const result = await sandbox.execute("return await tools.read()", {
				getToolUpdates: () => {
					clock.mockReturnValue(140);
					throw new Error("tool update failed");
				},
			});
			expect(result).toMatchObject({
				ok: false,
				error: { kind: "sandbox", message: "tool update failed" },
				calls: [{ name: "read", status, durationMs: 25 }],
			});
		} finally {
			clock.mockRestore();
			await sandbox.close();
		}
	});

	// The VM's messages arrive in microtasks, so its second call is already queued when the first call's tool aborts.
	it("runs no call that arrives after the execution has its outcome", async () => {
		const controller = new AbortController();
		const ran: string[] = [];
		const sandbox = new InlineCodemodeSandbox({
			wasm,
			tools: [
				{
					name: "first",
					execute: () => {
						ran.push("first");
						controller.abort(new Error("cancelled"));
					},
				},
				{ name: "second", execute: () => void ran.push("second") },
			],
		});
		const result = await sandbox.execute("await Promise.all([tools.first(), tools.second()])", {
			signal: controller.signal,
		});
		expect(result).toMatchObject({ ok: false, error: { kind: "aborted", message: "cancelled" } });
		expect(ran).toEqual(["first"]);
		expect(result.calls).toHaveLength(1);
	});
});

describe("RemoteCodemodeSandbox", () => {
	it("runs tools in the caller and the script on the remote", async () => {
		const { remote, served } = recordingRemote();
		const seen: unknown[] = [];
		const sandbox = new RemoteCodemodeSandbox({
			remote: () => remote,
			tools: [
				{
					name: "add",
					execute: (args) => {
						seen.push(args);
						return (args as { a: number }).a + 1;
					},
				},
			],
		});
		const result = await sandbox.execute("text('hi'); return await tools.add({ a: 1 })", { store: { k: 1 } });
		expect(result).toMatchObject({ ok: true, value: 2, output: [{ type: "text", text: "hi" }] });
		expect(seen).toEqual([{ a: 1 }]);
		expect(result.calls).toMatchObject([{ name: "add", status: "ok" }]);
		await Promise.all(served);
	});

	it("batches output instead of making one exchange per line", async () => {
		const { remote, exchanges } = recordingRemote();
		const sandbox = new RemoteCodemodeSandbox({ remote: () => remote });
		const result = await sandbox.execute("for (let i = 0; i < 5000; i++) console.log(i); return 'ok'");
		expect(result).toMatchObject({ ok: true, value: "ok" });
		expect(result.output).toHaveLength(5000);
		expect(result.output[4999]).toEqual({ type: "text", text: "4999", console: true });
		expect(exchanges.length).toBeLessThanOrEqual(6);
	});

	it("caps the interrupt budget and memory at the remote's limits", async () => {
		const { remote } = recordingRemote({ maxInterruptBudget: 1_000, maxMemoryLimitBytes: 8 * 1024 * 1024 });
		const sandbox = new RemoteCodemodeSandbox({ remote: () => remote, interruptBudget: 1e9 });
		try {
			for (const script of ["while (true) {}", "while (true) await null"]) {
				expect(await sandbox.execute(script, { timeoutMs: Infinity })).toMatchObject({
					ok: false,
					error: { kind: "timeout", message: "Execution exceeded its interrupt budget of 1000" },
				});
			}
			const memory = await sandbox.execute(
				"const parts = []; for (;;) parts.push('x'.repeat(1 << 20) + parts.length);",
			);
			expect(memory.ok).toBe(false);
			expect(memory.ok ? undefined : memory.error.message).toContain("out of memory");
		} finally {
			await sandbox.close();
		}
	});

	it("distinguishes an image extraction failure from invalid base64", async () => {
		const { remote } = recordingRemote({ maxMemoryLimitBytes: 32 * 1024 * 1024 });
		const sandbox = new RemoteCodemodeSandbox({ remote: () => remote });
		// The wrapped PNG fits as a QuickJS string, but its UTF-8 copy exceeds the heap limit.
		const wrapped = await sandbox.execute(
			'image({ type: "image", data: "iVBORw0KGgo=" + "\\u2000".repeat(7 << 20) })',
		);
		expect(wrapped).toMatchObject({ ok: false, error: { name: "InternalError", message: "out of memory" } });
		const literal = await sandbox.execute('image({ type: "image", data: "<null>" })');
		expect(literal).toMatchObject({
			ok: false,
			error: { name: "TypeError", message: expect.stringContaining("not valid base64") },
		});
	});

	it("tells the remote to stop when the caller aborts", async () => {
		const { remote, served } = recordingRemote();
		let started: () => void = () => {};
		const call = new Promise<void>((resolve) => {
			started = resolve;
		});
		const sandbox = new RemoteCodemodeSandbox({
			remote: () => remote,
			tools: [
				{
					name: "hang",
					execute: () => {
						started();
						return new Promise(() => {});
					},
				},
			],
		});
		const controller = new AbortController();
		const pending = sandbox.execute("await tools.hang(); return 'never'", { signal: controller.signal });
		await call;
		controller.abort();
		expect(await pending).toMatchObject({ ok: false, error: { kind: "aborted" } });
		// The remote's pending exchange is answered with "stop", so its VM is disposed and execute() returns.
		await Promise.all(served);
	});

	it("reports a failing or vanishing remote as a sandbox error", async () => {
		const failing = new RemoteCodemodeSandbox({
			remote: () => ({ execute: () => Promise.reject(new Error("object reset")) }),
		});
		expect(await failing.execute("return 1")).toMatchObject({
			ok: false,
			error: { kind: "sandbox", message: "Remote sandbox failed: object reset" },
		});

		const silent = new RemoteCodemodeSandbox({ remote: () => ({ execute: () => Promise.resolve() }) });
		expect(await silent.execute("return 1")).toMatchObject({
			ok: false,
			error: { kind: "sandbox", message: "Remote sandbox returned before the script settled" },
		});

		const unreachable = new RemoteCodemodeSandbox({
			remote: () => {
				throw new Error("no binding");
			},
		});
		expect(await unreachable.execute("return 1")).toMatchObject({
			ok: false,
			error: { kind: "sandbox", message: "Failed to reach the remote sandbox: no binding" },
		});
	});
});

describe("serveCodemodeRemote", () => {
	it("uses a result's display with plain VM start data", async () => {
		const seen: CodemodeRemoteMessage[] = [];
		const payload = JSON.stringify({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
		await serveCodemodeRemote(
			{
				data: {
					code: "const [result] = await show(tools.photo()); return result.value;",
					tools: [{ name: "photo", jsName: "photo", description: "" }],
					globals: [],
					pendingNamespaces: [],
					store: {},
					memoryLimitBytes: undefined,
				},
			},
			async (messages) => {
				seen.push(...messages);
				const call = messages.find((message) => message.type === "call");
				return call ? { type: "result", id: call.id, ok: true, payload, display: "Image preview" } : null;
			},
			{ wasm },
		);
		expect(seen).toMatchObject([
			{ type: "call", target: "tool", name: "photo" },
			{ type: "output", item: { type: "text", text: "photo\nImage preview" } },
			{ type: "done", ok: true, value: payload },
		]);
	});
});
