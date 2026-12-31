import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { CodemodeTool } from "../src/index.ts";
import { JPEG, PNG, sandboxBackends, sandboxFactory } from "./sandbox-fixture.ts";

describe.each(sandboxBackends)("%s backend", (backend) => {
	const { createSandbox } = sandboxFactory(backend);

	describe("show", () => {
		const read: CodemodeTool = {
			name: "read",
			execute: async (args) => {
				if (typeof args !== "object" || args === null || !("path" in args) || typeof args.path !== "string") {
					throw new Error("Expected a path");
				}
				const { path } = args;
				if (path === "missing.md") {
					throw new Error("ENOENT: no such file or directory");
				}
				// The first call settles last: output follows the order given, not the order of completion.
				if (path === "a.md") {
					await delay(20);
				}
				return `text of ${path}\nsecond line`;
			},
		};

		it("prints every call under its label and keeps the calls after a failed one", async () => {
			const sandbox = createSandbox([read, { name: "grep", execute: () => "b.md:1: match" }]);
			const result = await sandbox.execute(`
				const settled = await show(
					tools.read({ path: "a.md" }),
					tools.read({ path: "missing.md" }),
					[tools.grep({ pattern: "match" }), tools.read({ path: "x".repeat(300) })],
					Promise.resolve("no call"),
				);
				return settled.map((entry) => entry.status === "fulfilled" ? typeof entry.value : entry.reason.message);
			`);
			expect(result).toMatchObject({
				ok: true,
				value: ["string", "ENOENT: no such file or directory", "string", "string", "string"],
			});
			expect(result.output).toEqual([
				{ type: "text", text: 'read {"path":"a.md"}\ntext of a.md\nsecond line' },
				{ type: "text", text: 'read {"path":"missing.md"}\nFAILED: ENOENT: no such file or directory' },
				{ type: "text", text: 'grep {"pattern":"match"}\nb.md:1: match' },
				// A label keeps 200 characters of the arguments.
				{ type: "text", text: `read {"path":"${"x".repeat(191)}...\ntext of ${"x".repeat(300)}\nsecond line` },
				{ type: "text", text: "no call" },
			]);
			expect(result.calls.map((call) => [call.name, call.status])).toEqual([
				["read", "ok"],
				["read", "error"],
				["grep", "ok"],
				["read", "ok"],
			]);
		});

		it("uses setDisplay for the original call promise without changing its value", async () => {
			const value = { lines: ["first", "second"] };
			const sandbox = createSandbox([
				{
					name: "read",
					execute: async (args, context) => {
						await Promise.resolve();
						if (args === "preview") {
							context.setDisplay?.("first\n…");
						}
						if (args === "empty") {
							context.setDisplay?.("");
						}
						return value;
					},
				},
			]);
			const result = await sandbox.execute(`
				const preview = tools.read("preview");
				const full = tools.read("full");
				const direct = await preview;
				const settled = await show(preview, full, tools.read("empty"), preview.then((value) => value));
				return { direct, settled };
			`);
			expect(result).toMatchObject({
				ok: true,
				output: [
					{ type: "text", text: 'read "preview"\nfirst\n…' },
					{ type: "text", text: 'read "full"\n{"lines":["first","second"]}' },
					{ type: "text", text: 'read "empty"\n' },
					{ type: "text", text: '{"lines":["first","second"]}' },
				],
			});
			expect(result.ok && result.value).toEqual({
				direct: value,
				settled: Array.from({ length: 4 }, () => ({ status: "fulfilled", value })),
			});
		});

		it("prints the long text of object results as it is, and shows their images", async () => {
			const sandbox = createSandbox([
				{ name: "bash", execute: () => ({ output: "one\ntwo\n", truncated: false, exit_code: 1 }) },
				{
					name: "search",
					execute: () => ({
						content: [
							{ type: "text", text: "first\nhit" },
							{ type: "image", data: PNG, mimeType: "image/png" },
							{ type: "resource_link", uri: "file:///a" },
						],
						structuredContent: { hits: 1 },
						isError: true,
					}),
				},
				{
					name: "photo",
					execute: () => ({ type: "image", data: JPEG, mimeType: "image/jpeg", note: "Read image" }),
				},
				{ name: "broken", execute: () => ({ type: "image", data: "AAAA", mimeType: "image/png", note: "" }) },
				{ name: "count", execute: () => ({ total: 3, names: ["a"] }) },
			]);
			const result = await sandbox.execute(
				"await show(tools.bash({ command: 'ls' }), tools.search(), tools.photo(), tools.broken(), tools.count());",
			);
			expect(result.ok).toBe(true);
			expect(result.output).toEqual([
				{ type: "text", text: 'bash {"command":"ls"}\n{"truncated":false,"exit_code":1}\noutput:\none\ntwo\n' },
				{ type: "text", text: 'search\nFAILED:\nfirst\nhit\n{"type":"resource_link","uri":"file:///a"}' },
				{ type: "image", data: PNG, mimeType: "image/png" },
				{ type: "text", text: "photo\nRead image" },
				{ type: "image", data: JPEG, mimeType: "image/jpeg" },
				{ type: "text", text: "broken" },
				// An image that image() rejects does not end the script: the result after it is still printed.
				{
					type: "text",
					text: "FAILED: invalid image output. The image data is not a PNG, JPEG, GIF, or WebP image",
				},
				{ type: "text", text: 'count\n{"total":3,"names":["a"]}' },
			]);
		});

		it("shows audio from read and MCP as ordered attachments without changing the settled values (PIF-405)", async () => {
			const audio = { type: "audio", data: "UklGRgAAAABXQVZF", mimeType: "Audio/WAV" };
			const file = { ...audio, note: "Read audio file [audio/wav]" };
			const image = { type: "image", data: PNG, mimeType: "image/png" };
			const clip = { content: [{ type: "text", text: "clip" }, image, audio], structuredContent: { audio } };
			const sandbox = createSandbox([
				{ name: "read", execute: () => file },
				{ name: "mcp__audio__clip", execute: () => clip },
			]);
			const result = await sandbox.execute(
				'return await show(tools.read({ path: "sample.wav" }), tools.mcp.audio.clip());',
			);
			expect(result.output).toEqual([
				{ type: "text", text: `read {"path":"sample.wav"}\n${file.note}` },
				audio,
				{ type: "text", text: "mcp__audio__clip\nclip" },
				image,
				audio,
			]);
			expect(result.ok && result.value).toEqual([file, clip].map((value) => ({ status: "fulfilled", value })));
			expect(await sandbox.execute("return await tools.read()")).toMatchObject({
				ok: true,
				value: file,
				output: [],
			});
		});

		it("shows audio metadata as JSON and keeps malformed audio bytes out of text (PIF-405)", async () => {
			const metadata = { type: "audio", codec: "opus", channels: 2 };
			const broken = { type: "audio", mimeType: "audio/ogg", data: "invalid-encoding!" };
			const sandbox = createSandbox([
				{ name: "info", execute: () => metadata },
				{ name: "clip", execute: () => ({ content: [metadata, broken] }) },
			]);
			const result = await sandbox.execute("await show(tools.info(), tools.clip());");
			expect(result.output).toEqual([
				{ type: "text", text: `info\n${JSON.stringify(metadata)}` },
				{ type: "text", text: `clip\n${JSON.stringify(metadata)}` },
				{
					type: "text",
					text: "FAILED: invalid audio output. The audio data is not valid base64 (truncated or corrupted?)",
				},
			]);
		});

		it("shows only the video handle after the note and keeps ordinary video metadata as JSON (PIF-406)", async () => {
			const video = { type: "video", handle: "clip", mimeType: "video/mp4", note: "Read video file" };
			const metadata = { type: "video", codec: "av1" };
			const sandbox = createSandbox([
				{ name: "clip", execute: () => video },
				{ name: "info", execute: () => metadata },
			]);
			const result = await sandbox.execute(
				"const [clip] = await show(tools.clip(), tools.info()); return clip.value;",
			);
			expect(result.output).toEqual([
				{ type: "text", text: "clip\nRead video file" },
				{ type: "video", handle: "clip" },
				{ type: "text", text: `info\n${JSON.stringify(metadata)}` },
			]);
			expect(result.ok && result.value).toEqual(video);
		});

		it("shows document handles in attachment order without claiming document metadata (PIF-409)", async () => {
			const file = { type: "document", handle: "pdf", filename: "diagram.pdf", mimeType: "application/pdf" };
			const image = { type: "image", data: PNG, mimeType: "image/png" };
			const sandbox = createSandbox([
				{ name: "read", execute: () => ({ ...file, note: "Read diagram" }) },
				{ name: "export", execute: () => ({ content: [image, file] }) },
			]);
			const result = await sandbox.execute(`
				const [read] = await show(tools.read(), tools.export(), { type: "document", title: "Index" });
				return read.value.filename;
			`);
			expect(result.ok && result.value).toBe("diagram.pdf");
			expect(result.output).toEqual([
				{ type: "text", text: "read\nRead diagram" },
				{ type: "document", handle: "pdf" },
				{ type: "text", text: "export" },
				image,
				{ type: "document", handle: "pdf" },
				{ type: "text", text: '{"type":"document","title":"Index"}' },
			]);
		});

		it("reports raw document payloads without exposing bytes or paths as script output (PIF-409)", async () => {
			const result = await createSandbox().execute(`
				await show(
					{type:"document", filename:"fake.pdf", mimeType:"application/pdf", data:"Zm9yZ2Vk"},
					{type:"document", filename:"fake.pdf", mimeType:"application/pdf", source:{kind:"file", path:"/private/file.pdf"}},
				);
			`);
			expect(result.output).toEqual([
				{ type: "text", text: "[Document unavailable]" },
				{ type: "text", text: "[Document unavailable]" },
			]);
		});

		it("shows a structured image field without changing the settled value or hiding metadata", async () => {
			const data =
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
			const image = { type: "image", data, mimeType: "image/png", width: 1 };
			const capture = { image, summary: "one\ntwo", isError: false };
			const sandbox = createSandbox([{ name: "capture", execute: () => capture }]);
			const prepared: string[] = [];
			const prepareImageField = async (field: { data: string; mimeType: string }) => {
				prepared.push(field.data);
				if (field.data !== data) {
					throw new Error("invalid");
				}
				return { type: "image" as const, data: field.data, mimeType: field.mimeType };
			};
			const result = await sandbox.execute("await tools.capture(); return await show(tools.capture());", {
				prepareImageField,
			});
			expect(prepared).toEqual([data]);
			expect(result.output).toEqual([
				{
					type: "text",
					text: 'capture\n{"image":{"type":"image","mimeType":"image/png","width":1},"isError":false}\nsummary:\none\ntwo',
				},
				{ type: "image", data, mimeType: "image/png" },
			]);
			expect(result).toMatchObject({ ok: true, value: [{ status: "fulfilled", value: capture }] });

			const changed = await sandbox.execute(
				`
				const call = tools.capture();
				(await call).image.data = "${PNG}";
				await show(call, "after");`,
				{ prepareImageField },
			);
			expect(prepared).toEqual([data, PNG]);
			const captureLabel: unknown = expect.stringContaining("capture");
			expect(changed.output).toEqual([
				{ type: "text", text: captureLabel },
				{ type: "text", text: "[Image omitted: decoding failed or was interrupted.]" },
				{ type: "text", text: "after" },
			]);
			const noDecoder = await sandbox.execute("await show(tools.capture());");
			const encodedImage: unknown = expect.stringContaining(data);
			expect(noDecoder.output).toEqual([{ type: "text", text: encodedImage }]);
		});

		function withPendingCall(onAbort?: () => void) {
			const cancelled = Promise.withResolvers<undefined>();
			const sandbox = createSandbox([
				{ name: "capture", execute: () => ({ image: { type: "image", data: PNG, mimeType: "image/png" } }) },
				{
					name: "pending",
					execute: (_args, { signal }) => {
						signal.addEventListener(
							"abort",
							() => {
								onAbort?.();
								cancelled.resolve(undefined);
							},
							{ once: true },
						);
						return cancelled.promise;
					},
				},
			]);
			return { sandbox, scriptEnded: cancelled.promise };
		}

		it("cancels unawaited tool calls before waiting for displayed images", async () => {
			const { sandbox, scriptEnded } = withPendingCall();
			const code = 'tools.pending(); await show(tools.capture()); throw new Error("boom");';
			const result = await sandbox.execute(code, {
				prepareImageField: async () => {
					await scriptEnded;
					return { type: "text", text: "invalid image" };
				},
			});
			expect(result).toMatchObject({ ok: false, error: { kind: "script", message: "boom" } });
			expect(result.output.at(-1)).toEqual({ type: "text", text: "invalid image" });
		});

		it("keeps returned values, store writes and script errors when image decoding misses the deadline", async () => {
			const sandbox = createSandbox([
				{ name: "capture", execute: () => ({ image: { type: "image", data: PNG, mimeType: "image/png" } }) },
			]);
			const late = Promise.withResolvers<{ type: "text"; text: string }>();
			const run = (ending: string) =>
				sandbox.execute(`await show(tools.capture()); ${ending}`, {
					timeoutMs: 1000,
					prepareImageField: () => late.promise,
				});
			const [success, failure] = await Promise.all([
				run('store("answer", 42); return 42;'),
				run('throw new Error("original");'),
			]);
			expect(success).toMatchObject({ ok: true, value: 42, storeWrites: { set: { answer: 42 } } });
			expect(failure).toMatchObject({ ok: false, error: { kind: "script", message: "original" } });
			late.resolve({ type: "text", text: "late image" });
			await nextTurn();
			for (const result of [success, failure]) {
				expect(result.output.at(-1)).toEqual({
					type: "text",
					text: "[Image omitted: decoding failed or was interrupted.]",
				});
			}
		});

		it("aborts pending presentation without discarding a completed script", async () => {
			const { sandbox, scriptEnded } = withPendingCall();
			const controller = new AbortController();
			const code = 'tools.pending(); await show(tools.capture()); store("saved", true); return 7;';
			const pending = sandbox.execute(code, {
				signal: controller.signal,
				timeoutMs: Infinity,
				prepareImageField: () => new Promise(() => {}),
			});
			await scriptEnded;
			controller.abort();
			const result = await pending;
			expect(result).toMatchObject({ ok: true, value: 7, storeWrites: { set: { saved: true } } });
			expect(result.output.at(-1)).toEqual({
				type: "text",
				text: "[Image omitted: decoding failed or was interrupted.]",
			});
		});

		it("honors a synchronous close from an unawaited tool's abort handler", async () => {
			const closed = Promise.withResolvers<undefined>();
			const { sandbox } = withPendingCall(() => {
				sandbox
					.close()
					.then(() => closed.resolve(undefined))
					.catch(closed.reject);
			});
			const pending = sandbox.execute("tools.pending(); await show(tools.capture()); return 7;", {
				timeoutMs: Infinity,
				prepareImageField: () => new Promise(() => {}),
			});
			await closed.promise;
			const result = await pending;
			expect(result).toMatchObject({ ok: true, value: 7 });
			expect(result.output.at(-1)).toEqual({
				type: "text",
				text: "[Image omitted: decoding failed or was interrupted.]",
			});
		});

		it("preserves own __proto__ properties and omits empty text before unlabelled image blocks", async () => {
			const sandbox = createSandbox([
				{
					name: "proto",
					execute: (): Record<string, unknown> =>
						Object.fromEntries<unknown>([
							["__proto__", { a: 1 }],
							["ok", 1],
						]),
				},
			]);
			const result = await sandbox.execute(
				`await show(tools.proto(), Promise.resolve({ type: "image", data: ${JSON.stringify(PNG)}, mimeType: "image/png" }), Promise.resolve(""));`,
			);
			expect(result.ok).toBe(true);
			expect(result.output).toEqual([
				{ type: "text", text: 'proto\n{"__proto__":{"a":1},"ok":1}' },
				{ type: "image", data: PNG, mimeType: "image/png" },
				{ type: "text", text: "" },
			]);
		});
	});
});
