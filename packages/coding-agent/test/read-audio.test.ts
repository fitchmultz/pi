import { constants } from "node:buffer";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { TuiMainScreen } from "@earendil-works/pi-tui";
import { afterAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { processFileArguments } from "../src/cli/file-processor.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { createReadTool, createReadToolDefinition, type ReadOperations } from "../src/core/tools/read.ts";
import { getTextOutput } from "../src/core/tools/render-utils.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { detectSupportedImageMimeTypeFromFile, detectSupportedMediaMimeTypeFromFile } from "../src/utils/mime.ts";
import { normalizeToolResultImages } from "../src/utils/tool-result-images.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	return { ...actual, readFile: vi.fn<typeof actual.readFile>(actual.readFile) };
});

async function createToolContext(cwd: string, model: Model<Api>): Promise<ExtensionToolContext> {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const runner = new ExtensionRunner(
		[],
		createExtensionRuntime(),
		cwd,
		SessionManager.inMemory(cwd),
		new ModelRegistry(runtime),
	);
	const ctx = runner.createToolContext("read", undefined);
	Object.defineProperty(ctx, "model", { value: model, enumerable: true, configurable: true });
	return ctx;
}

function wav(samples: number): Buffer {
	const bytes = Buffer.alloc(44 + samples * 2);
	bytes.write("RIFF");
	bytes.writeUInt32LE(bytes.length - 8, 4);
	bytes.write("WAVEfmt ", 8);
	bytes.writeUInt32LE(16, 16);
	bytes.writeUInt16LE(1, 20);
	bytes.writeUInt16LE(1, 22);
	bytes.writeUInt32LE(16000, 24);
	bytes.writeUInt32LE(32000, 28);
	bytes.writeUInt16LE(2, 32);
	bytes.writeUInt16LE(16, 34);
	bytes.write("data", 36);
	bytes.writeUInt32LE(samples * 2, 40);
	return bytes;
}

describe("native audio reads", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-read-audio-"));
	afterAll(() => rmSync(cwd, { recursive: true, force: true }));

	it("checks the selected route's base64 limit before reading attachments, even with a line limit", async () => {
		const path = join(cwd, "budget.wav");
		const bytes = wav(320000);
		writeFileSync(path, bytes);
		const model: Model<Api> = {
			...getBuiltinModel("openai", "gpt-6.3-astra"),
			api: "custom",
			input: ["text", "audio"],
			inputLimits: { maxRequestBytes: 1024 },
		};
		const ctx = await createToolContext(cwd, model);
		const tool = createReadToolDefinition(cwd);
		const error = /Trim the recording.*768 bytes/;
		await expect(tool.execute("read", { path, limit: 1 }, undefined, undefined, ctx)).rejects.toThrow(error);
		vi.mocked(fs.readFile).mockClear();
		await expect(processFileArguments([path], { model })).rejects.toThrow(error);
		expect(fs.readFile).not.toHaveBeenCalled();
		// On a text-only route the recording stays available for a later model switch.
		model.input = ["text"];
		const result = await tool.execute("read", { path }, undefined, undefined, ctx);
		expect(result.content[1].type).toBe("audio");
	});

	it("reserves the Responses URL prefix but allows larger custom routes up to Node's string limit", async () => {
		const path = join(cwd, "large.wav");
		writeFileSync(path, wav(1));
		const model: Model<Api> = {
			...getBuiltinModel("openai", "gpt-6.3-astra"),
			api: "openai-responses",
			input: ["text", "audio"],
		};
		const max = Math.floor((50 * 1024 * 1024 - "data:audio/wav;base64,".length) / 4) * 3;
		const read = vi.mocked(fs.readFile);
		read.mockClear();
		// Probe the preflight boundary without allocating hundreds of MB if it regresses.
		read.mockRejectedValue(new Error("reached whole-file read"));
		try {
			truncateSync(path, max + 1);
			await expect(processFileArguments([path], { model })).rejects.toThrow(`Trim the recording to ${max} bytes`);
			truncateSync(path, max);
			await expect(processFileArguments([path], { model })).rejects.toThrow("reached whole-file read");
			model.api = "custom";
			truncateSync(path, 100 * 1024 * 1024);
			await expect(processFileArguments([path], { model })).rejects.toThrow("reached whole-file read");
			const nodeMax = Math.floor(constants.MAX_STRING_LENGTH / 4) * 3;
			truncateSync(path, nodeMax + 1);
			await expect(processFileArguments([path], { model })).rejects.toThrow(
				`Trim the recording to ${nodeMax} bytes`,
			);
			await expect(processFileArguments([path])).rejects.toThrow(`Trim the recording to ${nodeMax} bytes`);
			expect(read).toHaveBeenCalledTimes(2);
		} finally {
			read.mockReset();
		}
	});

	it("stops consuming an unknown-length audio stream on overflow, without waiting for EOF", async () => {
		const ctx = await createToolContext(cwd, {
			...getBuiltinModel("openai", "gpt-6.3-astra"),
			api: "custom",
			input: ["audio"],
			inputLimits: { maxRequestBytes: 100000 },
		});
		const operations: ReadOperations = {
			access: async () => undefined,
			readFile: async () => {
				throw new Error("must not reopen a stream");
			},
			async *createReadStream() {
				const recording = wav(40000);
				yield recording.subarray(0, 65536);
				yield recording.subarray(65536, 75001);
				throw new Error("must not read past the limit");
			},
		};
		const tool = createReadToolDefinition(cwd, { operations });
		await expect(tool.execute("read", { path: "stream" }, undefined, undefined, ctx)).rejects.toThrow(
			/Trim the recording.*75000 bytes/,
		);
	});

	it("skips an ID3v2.4 footer between the tag and the first MPEG frame", async () => {
		const path = join(cwd, "tagged.mp3");
		const title = Buffer.from("TIT2\0\0\0\x05\0\0\x03Tone", "latin1");
		const descriptor = Buffer.from([4, 0, 0x10, 0, 0, 0, title.length]);
		const frame = Buffer.alloc(417);
		frame.writeUInt32BE(0xfffb9064);
		const bytes = Buffer.concat([Buffer.from("ID3"), descriptor, title, Buffer.from("3DI"), descriptor, frame]);
		writeFileSync(path, bytes);
		expect(await detectSupportedMediaMimeTypeFromFile(path)).toBe("audio/mpeg");
		const result = await createReadTool(cwd).execute("read", { path });
		expect(result.content[1]).toEqual({ type: "audio", mimeType: "audio/mpeg", data: bytes.toString("base64") });
	});

	it("attaches a recording larger than the scan buffer without paging or printing its bytes", async () => {
		const path = join(cwd, "recording.txt");
		const bytes = wav(320000);
		writeFileSync(path, bytes);
		const result = await createReadTool(cwd).execute("read", { path, limit: 1 });
		const note = "Read audio file [audio/wav]";
		const audio = { type: "audio", mimeType: "audio/wav", data: bytes.toString("base64"), durationSec: 20 };
		expect(result.content.map((part) => part.type)).toEqual(["text", "audio"]);
		expect(result.content).toEqual([{ type: "text", text: note }, audio]);
		expect(result.structuredContent).toEqual({ ...audio, note });
		expect(await normalizeToolResultImages(result.content)).toBe(result.content);
		expect(await detectSupportedMediaMimeTypeFromFile(path)).toBe("audio/wav");
		expect(await detectSupportedImageMimeTypeFromFile(path)).toBeNull();
		await expect(createReadTool(cwd).execute("json", { path, json: {} })).rejects.toThrow(/JSON selection.*audio/);
	});

	it("sniffs remote readFile and chunked streams without reopening them", async () => {
		const bytes = wav(65536);
		const ops: ReadOperations = { access: async () => undefined, readFile: async () => bytes };
		const stream: ReadOperations = {
			...ops,
			readFile: async () => {
				throw new Error("unexpected second read");
			},
			async *createReadStream() {
				yield bytes.subarray(0, 3);
				yield bytes.subarray(3);
			},
		};
		for (const operations of [ops, stream]) {
			const result = await createReadTool(cwd, { operations }).execute("read", { path: "audio" });
			expect(result.content[1]).toEqual({
				type: "audio",
				mimeType: "audio/wav",
				data: bytes.toString("base64"),
				durationSec: 65536 / 16000,
			});
		}
	});

	it("distinguishes recorder M4A and late WebM audio tracks from video", async () => {
		const mp4 = "\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom";
		const handler = "hdlr\0\0\0\0\0\0\0\0";
		const webm = `\x1a\x45\xdf\xa3\x87\x42\x82\x84webm\x18\x53\x80\x67\xff${"x".repeat(6400)}\x16\x54\xae\x6b`;
		const cases: [string, string, string | null][] = [
			["memo.m4a", mp4, "audio/mp4"],
			["memo.M4A", mp4.replace("mp42", "isom"), "audio/mp4"],
			["clip.mp4", mp4, "video/mp4"],
			["clip.m4a", `${mp4}${handler}soun${handler}vide`, "video/mp4"],
			["memo.webm", `${webm}\x85\xae\x83\x83\x81\x02`, "audio/webm"],
			["clip.webm", `${webm}\x8a\xae\x83\x83\x81\x02\xae\x83\x83\x81\x01`, "video/webm"],
		];
		for (const [name, header, expected] of cases) {
			const path = join(cwd, name);
			const bytes = Buffer.from(header, "latin1");
			writeFileSync(path, bytes);
			expect(await detectSupportedMediaMimeTypeFromFile(path)).toBe(expected);
			for (const operations of [undefined, { access: async () => undefined, readFile: async () => bytes }]) {
				const { content } = await createReadTool(cwd, { operations }).execute("read", { path });
				expect(content[1]?.type).toBe(expected?.split("/")[0]);
			}
		}
	});

	it("keeps model warnings out of history and shows an audio indicator independently of image settings", async () => {
		const path = join(cwd, "voice.wav");
		writeFileSync(path, wav(12));
		const tool = createReadToolDefinition(cwd);
		const ctx = await createToolContext(cwd, {
			...getBuiltinModel("openai", "gpt-6.3-astra"),
			id: "vision",
			input: ["text", "image"],
		});
		const result = await tool.execute("read", { path }, undefined, undefined, ctx);
		const block = result.content[1];
		expect(block.type).toBe("audio");
		expect(result.content[0]).toEqual({ type: "text", text: "Read audio file [audio/wav]" });
		for (const showImages of [false, true]) {
			expect(getTextOutput({ content: [block] }, showImages)).toBe("[Audio: audio/wav]");
		}
		initTheme("dark");
		const component = new ToolExecutionComponent(
			"read",
			"read",
			{ path },
			{},
			tool,
			new TuiMainScreen(new VirtualTerminal(120, 24)),
			cwd,
		);
		component.updateResult({ ...result, isError: false });
		for (const expanded of [false, true]) {
			component.setExpanded(expanded);
			const text = stripVTControlCharacters(component.render(120).join("\n"));
			expect(text).toContain("[vision does not support audio; it saw a placeholder instead]");
			expect(text).not.toContain(wav(12).toString("base64"));
		}
	});

	it("recognizes recording headers, not filename extensions or generic containers", async () => {
		const path = join(cwd, "audio.mp3");
		const ogg = `OggS\x00\x02${"\0".repeat(20)}\x01\x13`;
		const webm = "\x1a\x45\xdf\xa3\x87\x42\x82\x84webm\x18\x53\x80\x67\xff\x16\x54\xae\x6b";
		const cases: [string, string | null][] = [
			["ID3\x04\x00\x00\x00\x00\x00\x00\xff\xfb\x90\x64", "audio/mpeg"],
			["\xff\xfb\x90\x64", "audio/mpeg"],
			["\xff\xf1\x50\x80\x01\x7f\xfc", "audio/aac"],
			["\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00M4A isom", "audio/mp4"],
			[`${ogg}OpusHead`, "audio/ogg"],
			[`${ogg}\x01vorbis`, "audio/ogg"],
			[`${webm}\x85\xae\x83\x83\x81\x02`, "audio/webm"],
			["fLaC\x00\x00\x00\x22", "audio/flac"],
			["FORM\x00\x00\x01\x00AIFF", "audio/aiff"],
			["FORM\x00\x00\x01\x00AIFC", "audio/aiff"],
			["ID3 tags are metadata", null],
			["fLaC is lossless", null],
			["\x00\x00\x00\x18ftypisom\x00\x00\x00\x00mp41isom", null],
			[`${ogg}\x80theora`, null],
			[`${ogg}OpusHead${"\0".repeat(11)}${ogg}\x80theora`, null],
			[`${webm}\x8a\xae\x83\x83\x81\x02\xae\x83\x83\x81\x01`, "video/webm"],
			["RIFF\x00\x00\x01\x00AVI ", "video/x-msvideo"],
			["\x00\x00\x00\x00\x00\x00\x00\x00", null],
		];
		for (const [header, expected] of cases) {
			writeFileSync(path, Buffer.from(header, "latin1"));
			expect(await detectSupportedMediaMimeTypeFromFile(path)).toBe(expected);
		}
		writeFileSync(path, "ID3 tags are metadata");
		expect((await createReadTool(cwd).execute("read", { path })).structuredContent).toBe("ID3 tags are metadata");
	});
});
