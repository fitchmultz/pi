import { describe, expect, it } from "vitest";
import { MAX_STORE_VALUE_CHARS } from "../src/store-limits.ts";
import { echo, JPEG, PNG, sandboxBackends, sandboxFactory } from "./sandbox-fixture.ts";

const GIF = "R0lGODlh";
const WEBP = "UklGRgAAAABXRUJQ";

describe.each(sandboxBackends)("%s backend", (backend) => {
	const { createSandbox } = sandboxFactory(backend);

	describe("script execution", () => {
		it("returns the script's return value after a JSON round trip", async () => {
			const sandbox = createSandbox();
			expect(await sandbox.execute("return { a: 1, b: [true, 'x'] }")).toMatchObject({
				ok: true,
				value: { a: 1, b: [true, "x"] },
				output: [],
				calls: [],
			});
			expect(await sandbox.execute("return 'plain'")).toMatchObject({ ok: true, value: "plain" });
			expect(await sandbox.execute("")).toMatchObject({ ok: true, value: undefined });
		});

		it.each([
			["const", "tools"],
			["let", "tools"],
			["const", "console"],
			["let", "console"],
		])("allows a local %s %s declaration", async (declaration, name) => {
			const sandbox = createSandbox([echo]);
			const result = await sandbox.execute(`
				${declaration} ${name} = await globalThis.tools.echo("local");
				text(${name});
				globalThis.console.log("global");
				return await globalThis.tools.echo("global");
			`);
			expect(result).toMatchObject({
				ok: true,
				value: "global",
				output: [
					{ type: "text", text: "local" },
					{ type: "text", text: "global", console: true },
				],
				calls: [
					{ name: "echo", status: "ok" },
					{ name: "echo", status: "ok" },
				],
			});
		});

		it("collects text(), image(), and console output in order", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(`
				console.log("hello", 1, { a: 1 });
				text({ json: true });
				text(undefined);
				text(7);
				image("data:image/png;base64,${PNG}");
				image({ image_url: "data:image/jpeg;base64,${JPEG}" });
				image({ type: "image", data: "${GIF}", mimeType: "image/gif" });
				image("data:image/png;base64,${WEBP}");
				image({ type: "image", data: "${PNG}" });
				console.error(new Error("bad"));
				return null;
			`);
			expect(result.ok).toBe(true);
			expect(result.output.slice(0, -1)).toEqual([
				{ type: "text", text: 'hello 1 {"a":1}', console: true },
				{ type: "text", text: '{"json":true}' },
				{ type: "text", text: "undefined" },
				{ type: "text", text: "7" },
				{ type: "image", data: PNG, mimeType: "image/png" },
				{ type: "image", data: JPEG, mimeType: "image/jpeg" },
				{ type: "image", data: GIF, mimeType: "image/gif" },
				// The MIME type comes from the data, not from the declared type.
				{ type: "image", data: WEBP, mimeType: "image/webp" },
				{ type: "image", data: PNG, mimeType: "image/png" },
			]);
			expect(result.output.at(-1)).toMatchObject({
				type: "text",
				text: expect.stringMatching(/^Error: bad/),
				console: true,
			});
		});

		// #11901
		it("prints non-finite numbers in console output like text()", async () => {
			const sandbox = createSandbox();
			const logged = await sandbox.execute('console.log("avg", 0 / 0, 1 / 0, -1 / 0, { a: 1 }); text(0 / 0);');
			expect(logged.output).toEqual([
				{ type: "text", text: 'avg NaN Infinity -Infinity {"a":1}', console: true },
				{ type: "text", text: "NaN" },
			]);
		});

		it("rejects invalid text() and image() arguments", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(`
				const errors = [];
				const circular = {};
				circular.self = circular;
				for (const run of [
					() => text(circular),
					() => image(""),
					() => image("https://example.com/a.png"),
					() => image("data:image/png,raw"),
					() => image({ type: "text", text: "x" }),
					() => image({ type: "image", data: "" }),
					() => image(42),
					() => image("data:image/png;base64,AAAA!"),
					() => image("data:image/png;base64,AAAAA"),
					() => image("data:image/png;base64,AA=A"),
					() => image("data:image/png;base64,"),
					() => image("data:image/png;base64,AAAA\\n[Output truncated]"),
					() => image({ type: "image", data: "AAAA!", mimeType: "image/png" }),
					() => image("data:image/png;base64,AAAA"),
					() => image("data:image/png;base64,QUJD"),
					() => image("data:image/jpeg;base64,/9j/9w=="),
				]) {
					try { run(); errors.push("no error"); } catch (error) { errors.push(error.name + ": " + error.message); }
				}
				return errors;
			`);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.output).toEqual([]);
			const errors = result.value as string[];
			expect(errors[0]).toMatch(/^TypeError: .*circular/);
			expect(errors.slice(1)).toEqual([
				'TypeError: image expects a non-empty image URL string, an object with image_url, or an image block { type: "image", data, mimeType }',
				"TypeError: remote image URLs are not supported in tool outputs. Pass a base64 data URI instead",
				"TypeError: invalid image output. Pass a base64 data URI instead",
				'TypeError: image only accepts image blocks, got "text"',
				"TypeError: image expected image block data",
				'TypeError: image expects a non-empty image URL string, an object with image_url, or an image block { type: "image", data, mimeType }',
				...Array(6).fill(
					"TypeError: invalid image output. The image data is not valid base64 (truncated or corrupted?)",
				),
				...Array(3).fill("TypeError: invalid image output. The image data is not a PNG, JPEG, GIF, or WebP image"),
			]);
		});

		// https://github.com/earendil-works/pi/issues/10215
		it("accepts wrapped and large base64 image data", async () => {
			const sandbox = createSandbox();
			const large = `iVBORw0KGgoA${"QUJD".repeat(256 * 1024)}`;
			const result = await sandbox.execute(`
				image("data:image/png;base64,iVBORw0K\\r\\nGgo=\\n");
				image("data:image/png;base64,${large}");
			`);
			expect(result.ok).toBe(true);
			expect(result.output).toEqual([
				{ type: "image", data: PNG, mimeType: "image/png" },
				{ type: "image", data: large, mimeType: "image/png" },
			]);
		});

		it("ends the script successfully on exit(), keeping output and store writes", async () => {
			const sandbox = createSandbox([echo]);
			const result = await sandbox.execute(`
				text("before");
				store("k", 1);
				await tools.echo(1);
				try { exit(); } catch {}
				text("after");
				return "unreachable";
			`);
			expect(result).toMatchObject({
				ok: true,
				value: undefined,
				output: [{ type: "text", text: "before" }],
				storeWrites: { set: { k: 1 }, delete: [] },
			});
		});

		it("keeps output produced before a failure", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute('text("partial");\nthrow new Error("boom")');
			expect(result).toMatchObject({ ok: false, output: [{ type: "text", text: "partial" }] });
		});

		it("reports syntax errors with the script's line number", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute("const a = 1;\nconst b = ;\nreturn a");
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.kind).toBe("script");
			expect(result.error.name).toBe("SyntaxError");
			expect(result.error.stack).toMatch(/codemode\.js:2/);
		});

		it("reports thrown errors with the script's line number", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute("const a = 1;\nthrow new TypeError('boom ' + a)");
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error).toMatchObject({ kind: "script", name: "TypeError", message: "boom 1" });
			expect(result.error.stack).toMatch(/codemode\.js:2/);
		});

		it("formats stacks like V8 without prelude frames", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute("console.log(new Error('inner'));\nthrow new RangeError('outer')");
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.stack).toMatch(/^RangeError: outer\n {4}at .*codemode\.js:2/);
			expect(result.error.stack).not.toContain("codemode-prelude.js");
			expect(result.output[0]).toMatchObject({
				type: "text",
				text: expect.stringMatching(/^Error: inner\n {4}at .*codemode\.js:1/),
			});
			expect(JSON.stringify(result.output)).not.toContain("codemode-prelude.js");
		});

		it.each([
			["NaN", "NaN"],
			["{ code: 7 }", '{"code":7}'],
		])("reports %s thrown without an Error", async (value, message) => {
			const result = await createSandbox().execute(`throw ${value}`);
			expect(result).toMatchObject({ ok: false, error: { kind: "script", message } });
		});

		it("reports a non-serializable return value as a script error", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute("return 10n");
			expect(result).toMatchObject({ ok: false, error: { kind: "script", name: "TypeError" } });
		});
	});

	describe("store and load", () => {
		it("reads the snapshot and reports writes", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(
				`
				const seen = load("counter");
				store("counter", seen + 1);
				store("list", [1, { a: null }]);
				store("old", undefined);
				return [seen, load("counter"), load("missing"), load("old")];
			`,
				{ store: { counter: 41, old: "x" } },
			);
			expect(result).toMatchObject({
				ok: true,
				// undefined array elements become null in the JSON round trip of the return value.
				value: [41, 42, null, null],
				storeWrites: { set: { counter: 42, list: [1, { a: null }] }, delete: ["old"] },
			});
		});

		// https://github.com/earendil-works/pi/issues/10510
		it("keeps a __proto__ store key as an own data property", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(
				'const previous = load("__proto__"); store("__proto__", { value: 2 }); return previous;',
				{ store: Object.fromEntries([["__proto__", { value: 1 }]]) },
			);
			expect(result).toMatchObject({ ok: true, value: { value: 1 } });
			if (!result.ok) return;
			expect(Object.getPrototypeOf(result.storeWrites.set)).toBe(Object.prototype);
			expect(Object.entries(result.storeWrites.set)).toEqual([["__proto__", { value: 2 }]]);
			expect(Object.getOwnPropertyDescriptor(result.storeWrites.set, "__proto__")).toEqual({
				value: { value: 2 },
				writable: true,
				enumerable: true,
				configurable: true,
			});
		});

		it("returns copies, so mutating a loaded value does not change the store", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(
				`const value = load("obj"); value.a = 2; const kept = { b: 1 }; store("kept", kept); kept.b = 2;
				return [load("obj").a, load("kept").b];`,
				{ store: { obj: { a: 1 } } },
			);
			expect(result).toMatchObject({ ok: true, value: [1, 1], storeWrites: { set: { kept: { b: 1 } } } });
		});

		// PIF-493
		it("writes after a tool call even when the launch snapshot exceeds the script's whole budget", async () => {
			const sandbox = createSandbox([echo]);
			const fill = "x".repeat(MAX_STORE_VALUE_CHARS - 2);
			const store = { a: fill, b: fill, c: fill, d: fill, ref: 1 };
			const result = await sandbox.execute(
				`const fromTool = await tools.echo(load("ref"));
				store("new", fromTool + 3);
				store("a", fromTool + 1);
				store("b", undefined);
				store("ref", fromTool + 2);
				return [load("a"), typeof load("b"), load("c").length, load("ref")];`,
				{ store },
			);
			expect(result).toMatchObject({
				ok: true,
				value: [2, "undefined", fill.length, 3],
				storeWrites: { set: { new: 4, a: 2, ref: 3 }, delete: ["b"] },
			});
		});

		it("looks up embedded NULs and unpaired surrogates exactly", async () => {
			const sandbox = createSandbox();
			const store = { a: 1, "a\u0000b": 2, "\ufffd": 3, "\ud800": 4 };
			const result = await sandbox.execute(
				String.raw`const key = "a\u0000b", lone = "\ud800";
				const seen = [load("a"), load(key), load("\ufffd"), load(lone), load("constructor")];
				store(key, undefined);
				store(lone, { [key]: lone });
				return [seen, typeof load(key), load(lone)[key]];`,
				{ store },
			);
			expect(result).toMatchObject({
				ok: true,
				value: [[1, 2, 3, 4, null], "undefined", "\ud800"],
				storeWrites: { set: { "\ud800": { "a\u0000b": "\ud800" } }, delete: ["a\u0000b"] },
			});
		});

		it("rejects invalid keys, values, and oversized writes inside the script", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(`
				const attempt = (fn) => { try { fn(); return "ok"; } catch (error) { return error.name; } };
				return [
					attempt(() => store(1, "x")),
					attempt(() => load({})),
					attempt(() => store("fn", () => 1)),
					attempt(() => store("big", "x".repeat(300 * 1024))),
					attempt(() => { for (let i = 0; i < 8; i++) store("k" + i, "x".repeat(200 * 1024)); }),
				];
			`);
			expect(result).toMatchObject({
				ok: true,
				value: ["TypeError", "TypeError", "TypeError", "RangeError", "RangeError"],
			});
		});

		it("explains oversized writes", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(`store("img", "𐐀".repeat(131072));`);
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.message).toContain('store("img") value has 262146 UTF-16 code units of JSON');
			expect(result.error.message).toContain("Show images with image()");
		});

		it("counts keys and serialized values in UTF-16 code units when the store fills", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(`
				for (let i = 0; i < 4; i++) store("𐐀" + i, "é".repeat(262139));
				store("k", 1);
			`);
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.message).toContain("1048576/1048576 UTF-16 code units used; write: 2; would use: 1048578");
			expect(result.error.message).toContain('Largest keys (key + JSON): "𐐀0": 262144');
		});

		// PIF-493
		it("charges the latest outstanding SET, including writes made by a toJSON hook", async () => {
			const sandbox = createSandbox();
			const result = await sandbox.execute(`
				const fill = "x".repeat(${MAX_STORE_VALUE_CHARS} - 3);
				for (const key of ["a", "b", "c", "d"]) store(key, fill);
				let rejected;
				try {
					store("a", { toJSON() { store("a", undefined); store("x", 1); return fill; } });
				} catch (error) { rejected = error.name; }
				const afterRejection = [typeof load("a"), load("x")];
				store("x", undefined);
				store("a", fill);
				store("a", 1);
				store("y", fill.slice(2));
				store("a", undefined);
				return [rejected, afterRejection, typeof load("a"), load("y").length];
			`);
			expect(result).toMatchObject({
				ok: true,
				value: ["RangeError", ["undefined", 1], "undefined", MAX_STORE_VALUE_CHARS - 5],
			});
			if (!result.ok) return;
			expect(Object.keys(result.storeWrites.set)).toEqual(["b", "c", "d", "y"]);
			expect(result.storeWrites.delete).toEqual(["a", "x"]);
		});
	});
});
