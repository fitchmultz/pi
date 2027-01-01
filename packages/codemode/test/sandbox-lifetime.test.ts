import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { CodemodeSandbox, MAX_OUTPUT_CHARS, MAX_OUTPUT_IMAGE_CHARS, MAX_OUTPUT_ITEMS } from "../src/index.ts";
import { MAX_STORE_TOTAL_CHARS, MAX_STORE_VALUE_CHARS } from "../src/store-limits.ts";
import { echo, sandboxBackends, sandboxFactory } from "./sandbox-fixture.ts";

describe.each(sandboxBackends)("%s backend", (backend) => {
	const { createSandbox } = sandboxFactory(backend);

	describe("limits and lifetime", () => {
		// W2-S25-14: Node otherwise clamps out-of-range delays to 1 ms.
		it.each([3_000_000_000, Infinity])("does not time out immediately with timeoutMs=%s", async (timeoutMs) => {
			const warnings: string[] = [];
			const onWarning = (warning: Error) => {
				warnings.push(`${warning.name}: ${warning.message}`);
			};
			process.on("warning", onWarning);
			try {
				const sandbox = createSandbox([{ name: "wait", execute: () => delay(50, "done") }]);
				const result = await sandbox.execute("return await tools.wait()", { timeoutMs });
				expect(result).toMatchObject({ ok: true, value: "done" });
				expect(warnings.filter((w) => w.includes("TimeoutOverflowWarning"))).toEqual([]);
			} finally {
				process.off("warning", onWarning);
			}
		});
		it("fails a script that waits on a promise nothing can settle", async () => {
			const sandbox = createSandbox([echo]);
			const result = await sandbox.execute("await tools.echo(1); await new Promise(() => {}); return 'never'", {
				timeoutMs: Number.POSITIVE_INFINITY,
			});
			const unsettled: unknown = expect.stringContaining("can never settle");
			expect(result).toMatchObject({
				ok: false,
				error: { kind: "script", message: unsettled },
			});
			// Returning while a call is still pending is not a stall.
			const returned = await sandbox.execute("tools.echo(2); return 'early'", {
				timeoutMs: Number.POSITIVE_INFINITY,
			});
			expect(returned).toMatchObject({ ok: true, value: "early" });
		});

		it("aborts via signal and cancels in-flight calls", async () => {
			const controller = new AbortController();
			let toolSignal: AbortSignal | undefined;
			// Resolves on each call, so the test waits for the worker instead of a fixed delay.
			let called: () => void = () => {};
			const nextCall = () =>
				new Promise<void>((resolve) => {
					called = resolve;
				});
			const sandbox = createSandbox([
				{
					name: "hang",
					execute: (_args, { signal }) => {
						toolSignal = signal;
						called();
						return new Promise(() => {});
					},
				},
			]);
			const firstCall = nextCall();
			const promise = sandbox.execute("await tools.hang(); return 'never'");
			await firstCall;
			controller.abort(new Error("user cancelled"));
			expect(toolSignal?.aborted).toBe(false);
			const result = await sandbox.execute("await tools.hang()", { signal: controller.signal });
			expect(result).toMatchObject({ ok: false, error: { kind: "aborted", message: "user cancelled" } });

			const second = new AbortController();
			const secondCall = nextCall();
			const pending = sandbox.execute("await tools.hang(); return 'never'", { signal: second.signal });
			await secondCall;
			second.abort();
			const aborted = await pending;
			expect(aborted).toMatchObject({ ok: false, error: { kind: "aborted" } });
			expect(aborted.calls).toMatchObject([{ name: "hang", status: "cancelled" }]);
			expect(toolSignal?.aborted).toBe(true);

			await sandbox.close();
			expect(await promise).toMatchObject({ ok: false, error: { kind: "aborted", message: "Sandbox closed" } });
		});

		// #10283: the host keeps all output, so a script that prints in a loop must not grow it without bound.
		it("fails a script whose text output passes the limits, even if it catches the error", async () => {
			const sandbox = createSandbox();
			const tooMuchText: unknown = expect.stringContaining("script output exceeded");
			for (const print of ["text(s)", "console.log(s)"]) {
				const result = await sandbox.execute(`
					const s = "x".repeat(1 << 20);
					for (;;) { try { ${print}; } catch {} }
				`);
				expect(result).toMatchObject({
					ok: false,
					error: {
						kind: "script",
						name: "RangeError",
						message: tooMuchText,
					},
				});
				const chars = result.output.reduce((sum, item) => sum + (item.type === "text" ? item.text.length : 0), 0);
				expect(chars).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
				expect(chars).toBeGreaterThan(MAX_OUTPUT_CHARS - (2 << 20));
			}

			const empty = await sandbox.execute(`for (;;) text("");`);
			expect(empty).toMatchObject({ ok: false, error: { name: "RangeError" } });
			expect(empty.output).toHaveLength(MAX_OUTPUT_ITEMS);
		});

		it("tracks image output against a separate budget above MAX_OUTPUT_CHARS", async () => {
			const sandbox = createSandbox();
			// Three ~6 MiB screenshots (~18 MiB base64) exceed MAX_OUTPUT_CHARS (16 MiB) but fit in the image budget.
			const multi = await sandbox.execute(`
				const png = "data:image/png;base64,iVBORw0KGgoA" + "A".repeat(6 << 20);
				text("summary");
				image(png);
				image(png);
				image(png);
				return "ok";
			`);
			expect(multi).toMatchObject({ ok: true, value: "ok" });
			expect(multi.output.filter((item) => item.type === "image")).toHaveLength(3);
			expect(multi.output.filter((item) => item.type === "text")).toHaveLength(1);

			// Audio and images share MAX_OUTPUT_IMAGE_CHARS, even if the script catches the error.
			const bigLoop = await sandbox.execute(`
				const p = "iVBORw0KGgoA" + "A".repeat(4 << 20);
				await show({ type: "audio", data: "UklGRgAAAABXQVZF" + "A".repeat(4 << 20), mimeType: "audio/wav" });
				for (;;) { try { image("data:image/png;base64," + p); } catch {} }
			`);
			const tooMuchMedia: unknown = expect.stringContaining("script image output exceeded");
			expect(bigLoop).toMatchObject({
				ok: false,
				error: {
					kind: "script",
					name: "RangeError",
					message: tooMuchMedia,
				},
			});
			expect(bigLoop.output[0].type).toBe("audio");
			const mediaChars = bigLoop.output.reduce(
				(sum, item) => sum + (item.type === "image" || item.type === "audio" ? item.data.length : 0),
				0,
			);
			expect(mediaChars).toBeLessThanOrEqual(MAX_OUTPUT_IMAGE_CHARS);
			expect(mediaChars).toBeGreaterThan(MAX_OUTPUT_IMAGE_CHARS - (5 << 20));
		});

		it("rejects execute after close", async () => {
			const sandbox = createSandbox();
			await sandbox.close();
			await expect(sandbox.execute("return 1")).rejects.toThrow(/closed/);
		});

		it("runs executions in parallel without sharing state", async () => {
			const sandbox = createSandbox();
			const results = await Promise.all([
				sandbox.execute("globalThis.shared = 'a'; await null; return globalThis.shared"),
				sandbox.execute("globalThis.shared = 'b'; await null; return globalThis.shared"),
				sandbox.execute("return typeof globalThis.shared"),
			]);
			expect(results.map((result) => (result.ok ? result.value : result.error))).toEqual(["a", "b", "undefined"]);
		});

		it("turns deep recursion into a catchable RangeError", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(`
				let depth = 0;
				function dive() { depth++; dive(); }
				try { dive(); } catch (error) { return [error.name, depth > 1000]; }
			`);
			expect(result).toMatchObject({ ok: true, value: ["RangeError", true] });
		});
	});

	describe("escape hatches", () => {
		it("has no host globals", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(`
				return [
					typeof process, typeof require, typeof module, typeof setTimeout, typeof fetch,
					typeof WebAssembly, typeof std, typeof os, typeof globalThis.constructor,
				]
			`);
			expect(result).toMatchObject({
				ok: true,
				value: [
					"undefined",
					"undefined",
					"undefined",
					"undefined",
					"undefined",
					"undefined",
					"undefined",
					"undefined",
					"function",
				],
			});
		});

		it("keeps eval and Function inside the VM", async () => {
			// Code generation is allowed: it can only produce more code in the same wasm instance.
			const sandbox = createSandbox([echo]);
			const result = await sandbox.execute(`
				return [
					eval("typeof process"),
					new Function("return typeof process")(),
					tools.echo.constructor("return typeof require")(),
					(async () => {}).constructor("return typeof setTimeout")() instanceof Promise,
				];
			`);
			expect(result).toMatchObject({ ok: true, value: ["undefined", "undefined", "undefined", true] });
		});

		it("rejects dynamic import", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(`
				try { await import("node:fs"); return "imported"; } catch (error) { return error.constructor.name; }
			`);
			expect(result.ok).toBe(true);
			if (!result.ok) {
				return;
			}
			expect(result.value).not.toBe("imported");
		});

		// #10444: the prelude shares the built-ins with the script, so patching them could corrupt what
		// the prelude sends to the host.
		it("ignores patches to built-ins and built-in globals", async () => {
			const sandbox = createSandbox([echo]);
			const result = await sandbox.execute(`
				Array.prototype.toJSON = () => null;
				Object.prototype.toJSON = () => 5;
				Promise.prototype.then = () => {};
				Map.prototype.get = () => undefined;
				globalThis.JSON = { stringify: () => "x", parse: () => "x" };
				store("k", [1]);
				return [await tools.echo([2]), JSON.stringify({ a: 1 })];
			`);
			expect(result).toMatchObject({ ok: true, value: [[2], '{"a":1}'], storeWrites: { set: { k: [1] } } });
		});

		it("freezes intrinsics that are only reachable from instances", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(`
				return [
					Object.getPrototypeOf(function* () {}).prototype,
					Object.getPrototypeOf(async function () {}),
					Object.getPrototypeOf(Int8Array).prototype,
					Object.getPrototypeOf([][Symbol.iterator]()),
					Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())),
					Object.getPrototypeOf(new Map()[Symbol.iterator]()),
					Object.getPrototypeOf(/a/[Symbol.matchAll]("")),
				].every((object) => Object.isFrozen(object));
			`);
			expect(result).toMatchObject({ ok: true, value: true });
		});

		it("still lets instances override properties of frozen prototypes", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(`
				const object = {};
				object.toString = () => "custom";
				function Legacy() {}
				Legacy.prototype = Object.create(Error.prototype);
				Legacy.prototype.constructor = Legacy;
				const bare = new Error();
				bare.message = "set later";
				class MyError extends Error {
					constructor(message) {
						super(message);
						this.name = "MyError";
					}
				}
				let patched = "silent";
				try { Error.prototype.name = "Patched"; } catch (error) { patched = error.constructor.name; }
				return [String(object), new Legacy().constructor === Legacy, bare.message, new MyError("x").name, Error.prototype.name, patched];
			`);
			expect(result).toMatchObject({
				ok: true,
				value: ["custom", true, "set later", "MyError", "Error", "TypeError"],
			});
		});

		it("reports errors whose name or message is not a string", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute("const error = new Error('x'); error.message = 42; throw error;");
			expect(result).toMatchObject({ ok: false, error: { kind: "script", name: "Error", message: "42" } });
		});

		it("keeps tools and console frozen", async () => {
			const sandbox = createSandbox([echo]);
			const result = await sandbox.execute(`
				try { tools.echo = () => 'nope'; } catch {}
				try { tools.extra = () => 'nope'; } catch {}
				try { globalThis.tools = null; } catch {}
				return ["extra" in tools, await tools.echo('still')];
			`);
			expect(result).toMatchObject({ ok: true, value: [false, "still"] });
		});
	});
});

describe("worker host", () => {
	it.each(["while (true) {}", "while (true) await null"])("stops %s at the host deadline", async (script) => {
		const sandbox = new CodemodeSandbox();
		onTestFinished(() => sandbox.close());
		expect(await sandbox.execute(script, { timeoutMs: 200 })).toMatchObject({
			ok: false,
			error: { kind: "timeout" },
		});
	});

	it("accepts a worker path string", async () => {
		const workerPath = fileURLToPath(new URL("../src/runtime/worker.ts", import.meta.url));
		const sandbox = new CodemodeSandbox({ workerUrl: workerPath });
		onTestFinished(() => sandbox.close());
		expect(await sandbox.execute("return 1")).toMatchObject({ ok: true, value: 1 });
	});

	it("reports a missing worker file as a sandbox error", async () => {
		const sandbox = new CodemodeSandbox({ workerUrl: new URL("./does-not-exist.js", import.meta.url) });
		onTestFinished(() => sandbox.close());
		expect(await sandbox.execute("return 1")).toMatchObject({ ok: false, error: { kind: "sandbox" } });
	});

	it("reports a failing wasm module as a sandbox error", async () => {
		const sandbox = new CodemodeSandbox({ wasm: Promise.reject(new Error("no wasm")) });
		onTestFinished(() => sandbox.close());
		expect(await sandbox.execute("return 1")).toMatchObject({
			ok: false,
			error: { kind: "sandbox", message: "Failed to load QuickJS: no wasm" },
		});
	});

	// #10725: Node 24/26 `--watch` posts dependency reports on the worker channel.
	it("ignores Node --watch notifications from the worker", async () => {
		const sandbox = new CodemodeSandbox({ workerUrl: new URL("./fixtures/raw-worker.ts", import.meta.url) });
		onTestFinished(() => sandbox.close());
		const result = await sandbox.execute(
			JSON.stringify([
				{ "watch:require": ["/worker.js"] },
				{ "watch:import": ["file:///worker.js"] },
				{ type: "done", ok: true, value: "42", writes: "[]" },
			]),
		);
		expect(result).toMatchObject({ ok: true, value: 42 });
	});

	// #10444: a malformed payload from the worker must fail the run as a sandbox error instead of
	// throwing in the host's message listener and never settling.
	it.each([
		[{ type: "done", ok: true, value: "1", writes: "null" }, "store writes are not an array"],
		[{ type: "done", ok: true, value: "1", writes: "[1]" }, "store writes contain a malformed entry"],
		[{ type: "done", ok: true, value: "1", writes: '[["k", "{"]]' }, 'store value for "k" is not valid JSON'],
		[{ type: "done", ok: true, value: "{", writes: "[]" }, "return value is not valid JSON"],
		[{ type: "done", ok: false, error: "5" }, "script error is not an object"],
		[{ type: "done", ok: false, error: "{}" }, "script error is malformed"],
		[{ type: "call", id: 1, target: "tool", name: "echo", args: "{" }, "call arguments is not valid JSON"],
		[{ type: "nonsense" }, "unknown message from the worker"],
	])("reports a broken bridge as a sandbox error: %j", async (message, reason) => {
		const sandbox = new CodemodeSandbox({
			tools: [{ name: "echo", execute: (args) => args }],
			workerUrl: new URL("./fixtures/raw-worker.ts", import.meta.url),
		});
		onTestFinished(() => sandbox.close());
		const result = await sandbox.execute(JSON.stringify(message));
		expect(result).toMatchObject({ ok: false, error: { kind: "sandbox" }, calls: [] });
		expect(result.ok ? undefined : result.error.message).toContain(`Sandbox bridge broken: ${reason}`);
	});

	// PIF-493: the real worker message boundary independently rejects an invalid write batch.
	it.each([
		["per-value limit", () => [["k", JSON.stringify("x".repeat(MAX_STORE_VALUE_CHARS - 1))]]],
		[
			"script's write budget",
			() =>
				Array.from({ length: MAX_STORE_TOTAL_CHARS / MAX_STORE_VALUE_CHARS }, (_, index) => [
					String(index),
					JSON.stringify("x".repeat(MAX_STORE_VALUE_CHARS - 2)),
				]),
		],
		["duplicate key", () => [["k", "1"], ["k"]]],
	])("rejects writes that violate the %s at the native bridge", async (reason, entries) => {
		const sandbox = new CodemodeSandbox({ workerUrl: new URL("./fixtures/raw-worker.ts", import.meta.url) });
		onTestFinished(() => sandbox.close());
		const result = await sandbox.execute(
			JSON.stringify({ type: "done", ok: true, writes: JSON.stringify(entries()) }),
		);
		const message: unknown = expect.stringContaining(reason);
		expect(result).toMatchObject({ ok: false, error: { kind: "sandbox", message } });
		expect(result).not.toHaveProperty("storeWrites");
	});
});
