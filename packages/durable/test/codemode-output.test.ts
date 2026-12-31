import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { createCodemodeExtension } from "../src/codemode/codemode.ts";
import { openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { createEditTool } from "../src/tools/edit.ts";
import { createReadTool } from "../src/tools/read.ts";
import { createWriteTool } from "../src/tools/write.ts";
import { chatSetup, openChat } from "./chat-support.ts";
import {
	callRows,
	codemodeChat,
	DONE,
	restart,
	resultMessage,
	resultObject,
	resultString,
	resultText,
	runScript,
	script,
	sqlitePath,
	TemporaryOutputEnv,
	tool,
} from "./codemode-support.ts";
import { addTool } from "./harness-support.ts";
import { context } from "./session-support.ts";
import { aborted, deferred, required } from "./task-support.ts";
import { temporaryDirectory } from "./temp-support.ts";

describe("durable code mode output", () => {
	it("lists the script's tool calls in its result's details", async () => {
		const chat = codemodeChat();
		addTool(
			chat.setup.registry,
			tool("fails", async () => ({ output: [{ type: "text", text: "permission denied" }], isError: true })),
		);
		chat.setup.faux.setResponses([
			script(
				`await tools.echo({ text: "a" }); try { await tools.fails({}); } catch {} tools.hold({ id: 9 }); return 1;`,
			),
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), chat.setup);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		const calls = callRows(await resultMessage(root));
		// A call still running, or not yet launched, when the script ended shows as cancelled.
		expect(calls).toMatchObject([
			{ id: 1, name: "echo", args: '{"text":"a"}', status: "ok" },
			{ id: 2, name: "fails", args: "{}", status: "error", error: "permission denied" },
			{ id: 3, name: "hold", args: '{"id":9}', status: "cancelled" },
		]);
		expect(calls[0]?.durationMs).toBeGreaterThanOrEqual(0);
		await harness.close(context);
	});

	it("keeps each listed call's subject whole where its arguments are cut, also for a failed call", async () => {
		const chat = codemodeChat();
		const Filed = obj({ path: opt(str()), content: opt(str()) });
		const filed = (name: string, isError: boolean) =>
			defineTool({
				name,
				description: name,
				parameters: Filed,
				execute: async ({ path }) => ({ output: [{ type: "text", text: `${name} ${path ?? ""}` }], isError }),
				subject: ({ path }) => ({ path: path ?? "" }),
			});
		addTool(chat.setup.registry, filed("write", false));
		addTool(chat.setup.registry, filed("refused", true));
		const long = "x".repeat(400);
		chat.setup.faux.setResponses([
			script(
				`await tools.write({ content: "${long}", path: "notes.md" }); try { await tools.refused({ path: "ro.md" }); } catch {} await tools.echo({ text: "a" }); return 1;`,
			),
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), chat.setup);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		const calls = callRows(await resultMessage(root));
		expect(calls).toMatchObject([
			{ id: 1, name: "write", status: "ok", subject: { path: "notes.md" } },
			{ id: 2, name: "refused", status: "error", subject: { path: "ro.md" } },
			{ id: 3, name: "echo", status: "ok" },
		]);
		expect(resultString(calls[0].args)).toHaveLength(200);
		expect(resultString(calls[0].args).endsWith("...")).toBe(true);
		expect(calls[2]).not.toHaveProperty("subject");
		await harness.close(context);
	});

	it("keeps the subject of every one of a script's many calls, in call order", async () => {
		const chat = codemodeChat();
		addTool(
			chat.setup.registry,
			defineTool({
				name: "write",
				description: "write",
				parameters: obj({ path: str(), content: opt(str()) }),
				execute: async ({ path }) => ({ output: [{ type: "text", text: `wrote ${path}` }] }),
				subject: ({ path }) => ({ path }),
			}),
		);
		chat.setup.faux.setResponses([
			script(
				`for (let i = 0; i < 300; i++) await tools.write({ content: "y".repeat(300), path: "f" + i + ".txt" }); return 1;`,
			),
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), chat.setup);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		const calls = callRows(await resultMessage(root));
		expect(calls.map((each) => [each.id, resultObject(each.subject).path])).toEqual(
			Array.from({ length: 300 }, (_, at) => [at + 1, `f${at}.txt`]),
		);
		await harness.close(context);
	});

	it("resolves a schema-less tool with its text, as its declaration says, also when it returned images", async () => {
		const chat = codemodeChat();
		const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
		addTool(
			chat.setup.registry,
			defineTool({
				name: "picture",
				description: "picture",
				parameters: obj({ caption: bool() }),
				execute: async (args) => ({
					output: [
						...(args.caption ? [{ type: "text" as const, text: "a cat" }] : []),
						{ type: "image" as const, data: PNG, mimeType: "image/png" },
					],
				}),
			}),
		);
		chat.holds.block = false;
		chat.setup.faux.setResponses([
			script(`return [await tools.picture({ caption: true }), await tools.picture({ caption: false })];`),
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), chat.setup);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(await resultText(root)).toEqual({ text: '["a cat",""]', isError: false });
		await harness.close(context);
	});

	it("lists a script's write and edit with the files they acted on, their contents cut from the arguments", async () => {
		const chat = codemodeChat();
		addTool(chat.setup.registry, createWriteTool());
		addTool(chat.setup.registry, createEditTool());
		const { message } = await runScript(
			`await tools.write({ content: "a".repeat(500), path: "from-script.txt" });
			await tools.edit({ edits: [{ oldText: "a".repeat(400), newText: "b" }], path: "from-script.txt" });
			return 1;`,
			chat,
		);
		const rows = callRows(message);
		expect(rows).toMatchObject([
			{ name: "write", status: "ok", subject: { path: "from-script.txt" } },
			{ name: "edit", status: "ok", subject: { path: "from-script.txt" } },
		]);
		expect(rows.map((each) => resultString(each.args).endsWith("..."))).toEqual([true, true]);
	});

	// Regression for #12594: the VM gets only the retained text; the model gets the warning separately.
	it("reports schema-less truncation and a supplied spill path outside the script value, also after replay", async () => {
		const chat = codemodeChat();
		addTool(chat.setup.registry, {
			...tool("big", async () => ({
				output: [{ type: "text", text: "one\ntwo" }],
				diagnostics: [{ severity: "info", code: "full_output", message: "Full output: /tmp/big.txt" }],
			})),
			outputLimits: { maxLines: 1 },
		});
		const { harness, result } = await restart(
			chat,
			`const value = await tools.big({}); await tools.hold({}); return value.length;`,
		);
		expect(result).toEqual({
			text: "4<harness>\n[warn] tools.big: Output truncated to its beginning: 1 lines, 3 bytes dropped\nFull output: /tmp/big.txt\n</harness>",
			isError: false,
		});
		await harness.close(context);
	});

	it("does not warn when only a structured tool's model preview was cut", async () => {
		const chat = codemodeChat();
		addTool(chat.setup.registry, {
			...tool("big", async () => ({
				output: [{ type: "text", text: "one\ntwo" }],
				structuredOutput: "whole value",
			})),
			structuredOutputSchema: str(),
			outputLimits: { maxLines: 1 },
		});
		const { text } = await runScript(`return await tools.big({});`, chat);
		expect(text).toMatch(/Output:\nwhole value$/);
	});

	it("bounds truncation warnings for fan-out calls even when the script emits nothing", async () => {
		const chat = codemodeChat();
		addTool(chat.setup.registry, {
			...tool("big", async () => ({ output: [{ type: "text", text: "one\ntwo" }] })),
			outputLimits: { maxLines: 1 },
		});
		const { text } = await runScript(`await Promise.all(Array.from({length: 12}, () => tools.big({})));`, chat);
		expect(text.match(/\[warn\] tools\.big:/g)).toHaveLength(5);
		expect(text).toContain("[warn] Additional nested calls with truncated output: 7.");
		expect(text).not.toContain("Full output:");
	});

	it("lays out text items, console lines, and the returned value under a header", async () => {
		const { text } = await runScript(`text("one"); console.log("log", 1); text({ two: 2 }); return "three";`);
		expect(text).toMatch(/^Script completed\nWall time [\d.]+ seconds\nOutput:\n/);
		expect(text).toContain('==> text 1/3 <==\none\n==> text 2/3 <==\n{"two":2}\n==> text 3/3 <==\nthree');
		expect(text).toContain("<console_output>\nlog 1\n</console_output>");
	});

	it("cuts text past the default token budget and saves both the omitted middle and the full text", async () => {
		const { text, message } = await runScript(`return "L".repeat(12000) + "missing\\nmiddle" + "R".repeat(12000);`);
		expect(text).toContain("Warning: truncated output");
		expect(text).toContain(`${"L".repeat(12000)}…4 tokens truncated…${"R".repeat(12000)}`);
		const details = resultObject(message.details);
		const fullOutputPath = resultString(details.fullOutputPath);
		const omittedOutputPath = resultString(details.omittedOutputPath);
		expect(text).toContain(
			`[Omitted output: ${omittedOutputPath} (read this to recover only the missing middle; use offset/limit to page)]\n\n[Full output: ${fullOutputPath} (read with offset/limit)]`,
		);
		expect(await readFile(omittedOutputPath, "utf8")).toBe("missing\nmiddle");
		expect(await readFile(fullOutputPath, "utf8")).toBe(`${"L".repeat(12000)}missing\nmiddle${"R".repeat(12000)}`);
	});

	it("takes the tool's own default token budget for a script that sets none, a script's own winning", async () => {
		const cut = await runScript(`text("BEGIN" + "x".repeat(1000) + "END");`, codemodeChat([], 20));
		expect(cut.text).toContain("Warning: truncated output");
		expect(resultObject(cut.message.details).fullOutputPath).toBeDefined();
		const own = await runScript(
			`// @options: {"max_output_tokens": 2000}
			text("BEGIN" + "x".repeat(1000) + "END");`,
			codemodeChat([], 20),
		);
		expect(own.text).not.toContain("Warning: truncated output");
		expect(own.text).toContain(`BEGIN${"x".repeat(1000)}END`);
	});

	it("keeps a result inside the tool's output limits whatever max_output_tokens says, spilling the rest", async () => {
		// 6 MiB of text: over the Harness's 4 MiB limit, which would cut it without a spill file.
		const big = await runScript(
			`// @options: {"max_output_tokens": 2000000}
			return "x".repeat(6 * 1024 * 1024);`,
		);
		expect(big.text).toContain("Warning: truncated output");
		expect(big.text.length).toBeLessThanOrEqual(1024 * 1024 + 1000);
		expect((await readFile(resultString(resultObject(big.message.details).fullOutputPath), "utf8")).length).toBe(
			6 * 1024 * 1024,
		);
		// 200,000 short lines: within the byte limit, over the 100,000 lines one.
		const long = await runScript(
			`// @options: {"max_output_tokens": 2000000}
			return Array.from({ length: 200000 }, () => "a").join("\\n");`,
		);
		expect(long.text).toContain("Warning: truncated output");
		expect(long.text.split("\n").length).toBeLessThan(100_000);
		expect(resultObject(long.message.details).fullOutputPath).toBeDefined();
	});

	it("writes the result's files to the same paths when it reruns after a crash", async () => {
		const chat = codemodeChat();
		chat.holds.block = false;
		const cwd = await temporaryDirectory("pi-codemode-env-");
		const paths: string[] = [];
		const written = deferred();
		// The process dies after both files were written and before the result was committed.
		class CrashAfterWrite extends TemporaryOutputEnv {
			override async writeFile(path: string, content: string | Uint8Array, callContext: Context) {
				const result = await super.writeFile(path, content, callContext);
				paths.push(path);
				if (paths.length === 2) {
					written.resolve();
				}
				await aborted(required(callContext.abortSignal));
				return result;
			}
		}
		const storage = await sqlitePath();
		chat.setup.faux.setResponses([script(`// @options: {"max_output_tokens": 20}\nreturn "x".repeat(1000);`), DONE]);
		let opened = await openChat(await openNodeSqliteStorage(storage), chat.setup, {
			env: new CrashAfterWrite({ cwd }),
		});
		const id = (await opened.root.submit({ type: "input", content: "go" }, context)).id;
		await written.promise;
		await opened.harness.close(context);
		opened = await openChat(await openNodeSqliteStorage(storage), chat.setup, {
			env: new TemporaryOutputEnv({ cwd }),
		});
		opened.harness.resume();
		expect((await required(await opened.harness.submission(id, context)).wait(context)).status).toBe("done");
		const details = resultObject((await resultMessage(opened.root)).details);
		expect(paths.toSorted()).toEqual([details.omittedOutputPath, details.fullOutputPath]);
		const directory = dirname(resultString(details.fullOutputPath));
		expect((await readdir(directory)).sort()).toEqual(["omitted.txt", "output.txt"]);
		await opened.harness.close(context);
	});

	it("saves images to files and names them next to the image", async () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
		const { text, message } = await runScript(`image("data:image/png;base64,${png}");`);
		const saved = /\[Image saved to (\S+) \(image\/png, \d+ bytes\)\]/.exec(text);
		expect(saved).not.toBeNull();
		expect((await readFile(required(saved)[1])).toString("base64")).toBe(png);
		expect(message.content.some((item) => item.type === "image")).toBe(true);
	});

	// #11015
	it("resolves the built-in read with an image's block, which image() shows, and with a text file's text", async () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
		const files = await temporaryDirectory("pi-codemode-read-");
		await writeFile(join(files, "pixel.png"), Buffer.from(png, "base64"));
		await writeFile(join(files, "note.txt"), "hello");
		const chat = codemodeChat();
		addTool(chat.setup.registry, createReadTool());
		const { text, message } = await runScript(
			`const picture = await tools.read({ path: ${JSON.stringify(join(files, "pixel.png"))} });
			text([picture.type, picture.mimeType, picture.data.length].join(" "));
			image(picture);
			text(await tools.read({ path: ${JSON.stringify(join(files, "note.txt"))} }));`,
			chat,
		);
		expect(message.isError).toBe(false);
		expect(text).toContain(`image image/png ${png.length}`);
		expect(text).toMatch(/\[Image saved to \S+ \(image\/png, \d+ bytes\)\]/);
		expect(text).toContain("hello");
		expect(message.content.some((item) => item.type === "image")).toBe(true);
	});

	it("shows the read continuation notice while awaiting an unpaged read returns the full file text", async () => {
		const files = await temporaryDirectory("pi-codemode-read-");
		const path = join(files, "lines.txt");
		const fullContent = `${"x\n".repeat(2000)}last`;
		await writeFile(path, fullContent);
		const chat = codemodeChat();
		addTool(chat.setup.registry, createReadTool());
		const { text, message } = await runScript(
			`const page = tools.read({ path: ${JSON.stringify(path)} });
			await show(page);
			const paged = await tools.read({ path: ${JSON.stringify(path)}, limit: 2000 });
			return { full: (await page) === ${JSON.stringify(fullContent)}, paged: paged === Array(2000).fill("x").join("\\n") };`,
			chat,
		);
		expect(message.isError).toBe(false);
		expect(text).toContain("x\n\n[Showing lines 1-2000 of 2001. Use offset=2001 to continue.]");
		expect(text).toContain('{"full":true,"paged":true}');
	});

	it("reports a failed script with its error and the calls already made", async () => {
		const { text, message } = await runScript(`await tools.echo({ text: "a" }); throw new Error("boom");`);
		expect(message.isError).toBe(true);
		expect(text).toMatch(/^Script failed\n/);
		expect(text).toContain("Error: boom");
		expect(text).toContain("Tool calls made before the failure (they are not undone): echo (ok)");
	});

	it("renders structured string returns with omitted output in show(), and verifies image fields via prepareImageField", async () => {
		const validPng =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
		const setup = chatSetup();
		const sandbox = new CodemodeSandbox();
		const validBytes = Buffer.from(validPng, "base64");
		setup.registry.install(
			createCodemodeExtension({
				sandbox,
				models: false,
				images: {
					prepare: async (bytes, mimeType) =>
						Buffer.compare(bytes, validBytes) === 0
							? { data: validPng, mimeType, width: 1, height: 1, originalWidth: 1, originalHeight: 1 }
							: undefined,
				},
			}),
		);
		addTool(
			setup.registry,
			defineTool({
				name: "plain_structured",
				description: "Returns structuredOutput string without output",
				parameters: obj({}),
				structuredOutputSchema: str(),
				execute: async () => ({ structuredOutput: "structured-only-text" }),
			}),
		);
		addTool(
			setup.registry,
			defineTool({
				name: "picture",
				description: "Returns a valid or invalid image field inside an object",
				parameters: obj({ valid: bool() }),
				structuredOutputSchema: obj({
					label: str(),
					image: obj({ type: str(), data: str(), mimeType: str() }),
				}),
				execute: async ({ valid }) => ({
					structuredOutput: {
						label: valid ? "good" : "bad",
						image: {
							type: "image",
							data: valid ? validPng : "bm90LWEtcG5n",
							mimeType: "image/png",
						},
					},
				}),
			}),
		);
		setup.faux.setResponses([
			script(
				"await show(tools.plain_structured({}), tools.picture({ valid: true }), tools.picture({ valid: false }));",
			),
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		try {
			await (await root.submit({ type: "input", content: "show" }, context)).wait(context);
			const message = await resultMessage(root);
			const text = message.content.map((item) => (item.type === "text" ? item.text : "")).join("");
			expect(message.isError).toBe(false);
			expect(text).toContain("structured-only-text");
			expect(message.content.some((item) => item.type === "image" && item.mimeType === "image/png")).toBe(true);
			expect(text).toContain("[Image omitted: could not decode image.data");
		} finally {
			await harness.close(context);
		}
	});

	it("leaves structured image fields as JSON in show() when no ImageProcessor is configured", async () => {
		const truncatedPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
		const setup = chatSetup();
		const sandbox = new CodemodeSandbox();
		setup.registry.install(createCodemodeExtension({ sandbox, models: false }));
		addTool(
			setup.registry,
			defineTool({
				name: "png_cases",
				description: "Return an image field",
				parameters: obj({}),
				structuredOutputSchema: obj({
					kind: str(),
					image: obj({ type: str(), data: str(), mimeType: str() }),
				}),
				execute: async () => ({
					structuredOutput: {
						kind: "truncated",
						image: { type: "image", data: truncatedPng, mimeType: "image/png" },
					},
				}),
			}),
		);
		setup.faux.setResponses([script("await show(tools.png_cases({}));"), DONE]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		try {
			await (await root.submit({ type: "input", content: "check without processor" }, context)).wait(context);
			const message = await resultMessage(root);
			// Without an ImageProcessor, show() keeps the structured result as JSON and emits no unvalidated image block.
			expect(message.content.some((item) => item.type === "image")).toBe(false);
			const text = message.content.map((item) => (item.type === "text" ? item.text : "")).join("");
			expect(text).toContain(truncatedPng);
		} finally {
			await harness.close(context);
		}
	});
});
