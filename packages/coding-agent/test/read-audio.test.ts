import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { TUI } from "@earendil-works/pi-tui";
import { afterAll, describe, expect, it } from "vitest";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { createReadTool, createReadToolDefinition, type ReadOperations } from "../src/core/tools/read.ts";
import { getTextOutput } from "../src/core/tools/render-utils.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { detectSupportedImageMimeTypeFromFile, detectSupportedMediaMimeTypeFromFile } from "../src/utils/mime.ts";
import { normalizeToolResultImages } from "../src/utils/tool-result-images.ts";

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

	it("attaches a recording larger than the scan buffer without paging or printing its bytes", async () => {
		const path = join(cwd, "recording.txt");
		const bytes = wav(320000);
		writeFileSync(path, bytes);
		const result = await createReadTool(cwd).execute("read", { path, limit: 1 });
		const note = "Read audio file [audio/wav]";
		const audio = { type: "audio", mimeType: "audio/wav", data: bytes.toString("base64") };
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
		const ops: ReadOperations = { access: async () => {}, readFile: async () => bytes };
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
			expect(result.content[1]).toEqual({ type: "audio", mimeType: "audio/wav", data: bytes.toString("base64") });
		}
	});

	it("recognizes recorder M4A brands and late WebM tracks without attaching videos", async () => {
		const mp4 = "\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom";
		const handler = "hdlr\0\0\0\0\0\0\0\0";
		const webm = `\x1a\x45\xdf\xa3\x87\x42\x82\x84webm\x18\x53\x80\x67\xff${"x".repeat(6400)}\x16\x54\xae\x6b`;
		const cases: [string, string, string | null][] = [
			["memo.m4a", mp4, "audio/mp4"],
			["memo.M4A", mp4.replace("mp42", "isom"), "audio/mp4"],
			["clip.mp4", mp4, null],
			["clip.m4a", `${mp4}${handler}soun${handler}vide`, null],
			["memo.webm", `${webm}\x85\xae\x83\x83\x81\x02`, "audio/webm"],
			["clip.webm", `${webm}\x8a\xae\x83\x83\x81\x02\xae\x83\x83\x81\x01`, null],
		];
		for (const [name, header, expected] of cases) {
			const path = join(cwd, name);
			const bytes = Buffer.from(header, "latin1");
			writeFileSync(path, bytes);
			expect(await detectSupportedMediaMimeTypeFromFile(path)).toBe(expected);
			for (const operations of [undefined, { access: async () => {}, readFile: async () => bytes }]) {
				const { content } = await createReadTool(cwd, { operations }).execute("read", { path });
				expect(content.some((block) => block.type === "audio")).toBe(expected !== null);
			}
		}
	});

	it("keeps model warnings out of history and shows an audio indicator independently of image settings", async () => {
		const path = join(cwd, "voice.wav");
		writeFileSync(path, wav(12));
		const tool = createReadToolDefinition(cwd);
		const ctx = { cwd, model: { id: "vision", input: ["text", "image"] } } as unknown as ExtensionToolContext;
		const result = await tool.execute("read", { path }, undefined, undefined, ctx);
		const block = result.content[1];
		expect(block?.type).toBe("audio");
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
			{ requestRender() {} } as TUI,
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

	it("recognizes audio headers, not filename extensions, generic containers or video tracks", async () => {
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
			[`${webm}\x8a\xae\x83\x83\x81\x02\xae\x83\x83\x81\x01`, null],
			["RIFF\x00\x00\x01\x00AVI ", null],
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
