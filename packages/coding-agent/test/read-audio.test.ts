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
		// PIF-470: CLI attachments must also carry the duration for the request budget.
		const attachment = (await processFileArguments([path])).attachments?.[0];
		expect(attachment?.type === "audio" && attachment.durationSec).toBe(audio.durationSec);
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
		const isoBox = (type: string, ...parts: Buffer[]): Buffer => {
			const body = Buffer.concat(parts);
			const header = Buffer.alloc(8);
			header.writeUInt32BE(8 + body.length, 0);
			header.write(type, 4, 4, "latin1");
			return Buffer.concat([header, body]);
		};
		const mp4Track = (handler: "soun" | "vide"): Buffer => {
			const hdlr = Buffer.alloc(12);
			hdlr.write(handler, 8, 4, "latin1");
			return isoBox("trak", isoBox("mdia", isoBox("hdlr", hdlr)));
		};
		const ebmlVintSize = (size: number): Buffer => {
			if (size < 0x7f) {
				return Buffer.from([0x80 | size]);
			}
			if (size < 0x3fff) {
				return Buffer.from([0x40 | (size >> 8), size & 0xff]);
			}
			return Buffer.from([0x20 | (size >> 16), (size >> 8) & 0xff, size & 0xff]);
		};
		const ebmlElement = (idHex: string, body: Buffer): Buffer =>
			Buffer.concat([Buffer.from(idHex, "hex"), ebmlVintSize(body.length), body]);
		const buildWebm = (paddingBytes: number, trackTypes: number[], headerVoidBytes = 0): Buffer => {
			const headerVoid = headerVoidBytes > 0 ? ebmlElement("ec", Buffer.alloc(headerVoidBytes)) : Buffer.alloc(0);
			const ebmlHeader = ebmlElement("1a45dfa3", Buffer.concat([headerVoid, Buffer.from("4282847765626d", "hex")]));
			const voidEl = paddingBytes > 0 ? ebmlElement("ec", Buffer.alloc(paddingBytes)) : Buffer.alloc(0);
			const entries = Buffer.concat(
				trackTypes.map((trackType) => ebmlElement("ae", Buffer.from([0x83, 0x81, trackType]))),
			);
			const tracks = ebmlElement("1654ae6b", entries);
			return Buffer.concat([ebmlHeader, Buffer.from("18538067ff", "hex"), voidEl, tracks]);
		};

		const mp4 = isoBox("ftyp", Buffer.from("mp42\0\0\0\0mp42isom", "latin1"));
		const mp4Isom = isoBox("ftyp", Buffer.from("isom\0\0\0\0mp42isom", "latin1"));
		const mp4M4a = isoBox("ftyp", Buffer.from("M4A \0\0\0\0M4A isom", "latin1"));
		const mp4M4v = isoBox("ftyp", Buffer.from("M4V \0\0\0\0M4V isom", "latin1"));
		const mp4Msnv = isoBox("ftyp", Buffer.from("MSNV\0\0\0\0MSNVmp42", "latin1"));
		const largeMdat = isoBox("mdat", Buffer.alloc(128 * 1024));
		const largeUuid = isoBox("uuid", Buffer.alloc(128 * 1024));
		const audioMoov = isoBox("moov", mp4Track("soun"));
		const videoMoov = isoBox("moov", mp4Track("soun"), mp4Track("vide"));

		const cases: [string, Buffer, string][] = [
			["memo.m4a", mp4, "audio/mp4"],
			["memo.M4A", mp4Isom, "audio/mp4"],
			["clip.mp4", mp4, "video/mp4"],
			["clip.m4a", Buffer.concat([mp4, videoMoov]), "video/mp4"],
			// Non-faststart MP4s with mdat before moov (>64 KiB) must inspect moov tracks, not extension/brand alone.
			["mdat-video.m4a", Buffer.concat([mp4, largeMdat, videoMoov]), "video/mp4"],
			["mdat-brand-m4a-video.m4a", Buffer.concat([mp4M4a, largeMdat, videoMoov]), "video/mp4"],
			["mdat-brand-m4v-audio.m4v", Buffer.concat([mp4M4v, largeMdat, audioMoov]), "audio/mp4"],
			["mdat-brand-msnv-video.mp4", Buffer.concat([mp4Msnv, largeMdat, videoMoov]), "video/mp4"],
			["mdat-brand-msnv-audio.mp4", Buffer.concat([mp4Msnv, largeMdat, audioMoov]), "audio/mp4"],
			["mdat-audio.m4a", Buffer.concat([mp4M4a, largeMdat, audioMoov]), "audio/mp4"],
			["mdat-audio-isom.m4a", Buffer.concat([mp4Isom, largeMdat, audioMoov]), "audio/mp4"],
			["extensionless-uuid-mp4", Buffer.concat([mp4Isom, largeUuid, audioMoov]), "audio/mp4"],
			// WebM with Tracks past 512 bytes (within 64 KiB) and past 64 KiB.
			["memo.webm", buildWebm(6400, [2]), "audio/webm"],
			["clip.webm", buildWebm(6400, [2, 1]), "video/webm"],
			["late-memo.webm", buildWebm(70_000, [2]), "audio/webm"],
			["late-clip.webm", buildWebm(70_000, [2, 1]), "video/webm"],
			// EBML Header with Void element pushing DocType past 512 bytes and past 64 KiB.
			["late-doctype-audio.webm", buildWebm(0, [2], 70_000), "audio/webm"],
			["late-doctype-video.webm", buildWebm(0, [2, 1], 70_000), "video/webm"],
		];
		for (const [name, bytes, expected] of cases) {
			const path = join(cwd, name);
			writeFileSync(path, bytes);
			expect(await detectSupportedMediaMimeTypeFromFile(path)).toBe(expected);
			const cli = await processFileArguments([path]);
			expect(cli.attachments?.[0]).toMatchObject({ type: expected.split("/")[0], mimeType: expected });
			const remoteOps: ReadOperations[] = [
				{ access: async () => undefined, readFile: async () => bytes },
				{
					access: async () => undefined,
					readFile: async () => {
						throw new Error("unexpected readFile");
					},
					async *createReadStream() {
						for (let offset = 0; offset < bytes.length; offset += 16 * 1024) {
							yield bytes.subarray(offset, offset + 16 * 1024);
						}
					},
				},
			];
			for (const operations of [undefined, ...remoteOps]) {
				const { content } = await createReadTool(cwd, { operations }).execute("read", { path });
				expect(content[1]).toMatchObject({ type: expected.split("/")[0], mimeType: expected });
			}
		}

		// Caller-supplied container hints (audio/mp4, audio/webm, audio/ogg) must never skip track inspection or EOF refinement.
		const hintedVideoMp4 = Buffer.concat([mp4M4a, largeMdat, videoMoov]);
		const hintedVideoWebm = buildWebm(70_000, [2, 1]);
		const hintedAudioWebm = buildWebm(70_000, [2]);
		const oggBos = Buffer.from(`OggS\x00\x02${"\0".repeat(20)}\x01\x13`, "latin1");
		const oggOpus = Buffer.concat([oggBos, Buffer.from(`OpusHead${"\0".repeat(11)}`, "latin1")]);
		const oggTheora = Buffer.concat([oggOpus, oggBos, Buffer.from(`\x80theora${"\0".repeat(12)}`, "latin1")]);

		const hintedCases: [string, string, Buffer, "audio" | "video" | null, string | null][] = [
			["hinted-video.m4a", "audio/mp4", hintedVideoMp4, "video", "video/mp4"],
			["hinted-video.webm", "audio/webm", hintedVideoWebm, "video", "video/webm"],
			["hinted-audio.webm", "video/webm", hintedAudioWebm, "audio", "audio/webm"],
			["hinted-audio.ogg", "audio/ogg", oggOpus, "audio", "audio/ogg"],
			["hinted-theora.ogg", "audio/ogg", oggTheora, null, null],
		];
		for (const [name, hint, bytes, expectedType, expectedMime] of hintedCases) {
			const hintedOps: ReadOperations[] = [
				{
					access: async () => undefined,
					detectImageMimeType: async () => hint,
					readFile: async () => bytes,
				},
				{
					access: async () => undefined,
					detectImageMimeType: async () => hint,
					readFile: async () => {
						throw new Error("unexpected readFile");
					},
					async *createReadStream() {
						for (let offset = 0; offset < bytes.length; offset += 16 * 1024) {
							yield bytes.subarray(offset, offset + 16 * 1024);
						}
					},
				},
			];
			for (const operations of hintedOps) {
				const { content } = await createReadTool(cwd, { operations }).execute("read", { path: name });
				const block = content.at(1);
				const actual =
					block?.type === "audio" || block?.type === "video"
						? { type: block.type, mimeType: block.mimeType }
						: null;
				const expectedBlock = expectedType === null ? null : { type: expectedType, mimeType: expectedMime };
				expect(actual).toEqual(expectedBlock);
			}
		}
		// JSON selection error must also reflect actual video track evidence rather than the stale audio/mp4 hint.
		await expect(
			createReadTool(cwd, {
				operations: {
					access: async () => undefined,
					detectImageMimeType: async () => "audio/mp4",
					readFile: async () => hintedVideoMp4,
				},
			}).execute("json", { path: "hinted-video.m4a", json: {} }),
		).rejects.toThrow(/JSON selection.*video/);

		// Streamed mdat-before-moov video .m4a must not trip the smaller audio cap before moov arrives;
		// audio-only .m4a must still enforce the audio cap after EOF track refinement.
		const audioCappedCtx = await createToolContext(cwd, {
			...getBuiltinModel("openai", "gpt-6.3-astra"),
			api: "custom",
			input: ["text", "audio"],
			inputLimits: { maxRequestBytes: 100_000 },
		});
		const streamBytes = (bytes: Buffer): ReadOperations => ({
			access: async () => undefined,
			readFile: async () => {
				throw new Error("unexpected readFile");
			},
			async *createReadStream() {
				for (let offset = 0; offset < bytes.length; offset += 16 * 1024) {
					yield bytes.subarray(offset, offset + 16 * 1024);
				}
			},
		});
		const streamedVideoM4a = Buffer.concat([mp4M4a, largeMdat, videoMoov]);
		const streamedAudioM4a = Buffer.concat([mp4M4a, largeMdat, audioMoov]);
		const videoResult = await createReadToolDefinition(cwd, {
			operations: streamBytes(streamedVideoM4a),
		}).execute("read", { path: "mdat-video.m4a" }, undefined, undefined, audioCappedCtx);
		expect(videoResult.content[1]).toMatchObject({ type: "video", mimeType: "video/mp4" });
		await expect(
			createReadToolDefinition(cwd, {
				operations: streamBytes(streamedAudioM4a),
			}).execute("read", { path: "mdat-audio.m4a" }, undefined, undefined, audioCappedCtx),
		).rejects.toThrow(/Trim the recording.*75000 bytes/);

		// Likewise, a video-only model with a smaller video cap must let an unresolved mdat-before-moov .mp4
		// reach moov so an audio-only .mp4 succeeds while a video .mp4 is rejected at EOF.
		const videoCappedCtx = await createToolContext(cwd, {
			...getBuiltinModel("google", "gemini-4-carbon"),
			api: "openai-completions",
			input: ["video"],
			inputLimits: { maxRequestBytes: 87384 },
		});
		const streamedAudioMp4 = Buffer.concat([mp4, largeMdat, audioMoov]);
		const streamedVideoMp4 = Buffer.concat([mp4, largeMdat, videoMoov]);
		const audioOnVideoOnly = await createReadToolDefinition(cwd, {
			operations: streamBytes(streamedAudioMp4),
		}).execute("read", { path: "mdat-audio.mp4" }, undefined, undefined, videoCappedCtx);
		expect(audioOnVideoOnly.content[1]).toMatchObject({ type: "audio", mimeType: "audio/mp4" });
		const exactBoundaryMdat = isoBox("mdat", Buffer.alloc(64 * 1024 - mp4.length - 8));
		const boundaryAudioMp4 = Buffer.concat([mp4, exactBoundaryMdat, audioMoov]);
		const boundaryAudioResult = await createReadToolDefinition(cwd, {
			operations: streamBytes(boundaryAudioMp4),
		}).execute("read", { path: "boundary-audio.mp4" }, undefined, undefined, videoCappedCtx);
		expect(boundaryAudioResult.content[1]).toMatchObject({ type: "audio", mimeType: "audio/mp4" });
		await expect(
			createReadToolDefinition(cwd, {
				operations: streamBytes(streamedVideoMp4),
			}).execute("read", { path: "mdat-video.mp4" }, undefined, undefined, videoCappedCtx),
		).rejects.toThrow(/inline size limit/);

		// Late-Tracks audio-only WebM (>64 KiB) must also reach Tracks on a video-only capped model,
		// while a late-Tracks video WebM is rejected at EOF.
		const lateAudioWebmOnVideoOnly = await createReadToolDefinition(cwd, {
			operations: streamBytes(hintedAudioWebm),
		}).execute("read", { path: "late-audio.webm" }, undefined, undefined, videoCappedCtx);
		expect(lateAudioWebmOnVideoOnly.content[1]).toMatchObject({ type: "audio", mimeType: "audio/webm" });
		await expect(
			createReadToolDefinition(cwd, {
				operations: streamBytes(hintedVideoWebm),
			}).execute("read", { path: "late-video.webm" }, undefined, undefined, videoCappedCtx),
		).rejects.toThrow(/inline size limit/);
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
		const mp3Frame = `\xff\xfb\x90\x64${"\0".repeat(413)}`;
		const adtsFrame = "\xff\xf1\x50\x80\x01\x7f\xfc\0\0\0\0";
		const cases: [string, string | null][] = [
			[`ID3\x04\x00\x00\x00\x00\x00\x00${mp3Frame}`, "audio/mpeg"],
			[mp3Frame, "audio/mpeg"],
			// Single-frame MP3 with footer-only APEv2 tag (item bytes immediately after frame, APETAGEX at EOF).
			[`${mp3Frame}\x04\x00\x00\x00\x00\x00\x00\x00Title\0SongAPETAGEX${"\0".repeat(24)}`, "audio/mpeg"],
			["\xff\xfb\x00\x64", "audio/mpeg"],
			[adtsFrame, "audio/aac"],
			[`${adtsFrame}ID3\x04\x00\x00\x00\x00\x00\x00`, "audio/aac"],
			["\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00M4A isom", "audio/mp4"],
			[`${ogg}OpusHead${"\0".repeat(11)}`, "audio/ogg"],
			[`${ogg}\x01vorbis${"\0".repeat(12)}`, "audio/ogg"],
			[`${webm}\x85\xae\x83\x83\x81\x02`, "audio/webm"],
			["fLaC\x00\x00\x00\x22", "audio/flac"],
			["FORM\x00\x00\x01\x00AIFF", "audio/aiff"],
			["FORM\x00\x00\x01\x00AIFC", "audio/aiff"],
			["ID3 tags are metadata", null],
			["fLaC is lossless", null],
			["\x00\x00\x00\x18ftypisom\x00\x00\x00\x00mp41isom", null],
			[`${ogg}\x80theora${"\0".repeat(12)}`, null],
			[`${ogg}OpusHead${"\0".repeat(11)}${ogg}\x80theora${"\0".repeat(12)}`, null],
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

		// Reject false-positive ADTS and MP3 sync bytes inside UTF-8/emoji text via frame length validation.
		const falsePositives = [
			Buffer.concat([Buffer.from([0xff, 0xf0, 0x9f, 0x98, 0x80]), Buffer.from("😀".repeat(4), "utf8")]),
			Buffer.concat([Buffer.from([0xff, 0xe2, 0x82, 0xac]), Buffer.from("a".repeat(66), "utf8")]),
		];
		for (const bytes of falsePositives) {
			writeFileSync(path, bytes);
			expect(await detectSupportedMediaMimeTypeFromFile(path)).toBeNull();
		}

		// ID3v2 tags exceeding 512 bytes and 64 KiB must inspect the post-ID3 frame (ADTS vs MP3 vs non-audio).
		const buildId3v2 = (tagBodySize: number, payload: Buffer): Buffer => {
			const header = Buffer.from([
				0x49,
				0x44,
				0x33,
				0x03,
				0x00,
				0x00,
				(tagBodySize >> 21) & 0x7f,
				(tagBodySize >> 14) & 0x7f,
				(tagBodySize >> 7) & 0x7f,
				tagBodySize & 0x7f,
			]);
			return Buffer.concat([header, Buffer.alloc(tagBodySize), payload]);
		};
		const validMp3 = Buffer.from(mp3Frame, "latin1");
		const validAdts = Buffer.from(adtsFrame, "latin1");
		const lateId3Cases: [string, Buffer, string | null][] = [
			["id3-2k-aac.aac", buildId3v2(2048, validAdts), "audio/aac"],
			// ID3 tag leaving only 5 bytes (< 7-byte ADTS header) in the initial 64 KiB stream window.
			["id3-straddle-aac.aac", buildId3v2(64 * 1024 - 15, validAdts), "audio/aac"],
			// ID3 tag leaving a valid header (>= 7 B) whose declared ADTS/MP3 frame length extends past 64 KiB.
			["id3-frame-straddle-aac.aac", buildId3v2(64 * 1024 - 20, validAdts), "audio/aac"],
			["id3-frame-straddle-mp3.mp3", buildId3v2(64 * 1024 - 20, validMp3), "audio/mpeg"],
			["id3-80k-aac.aac", buildId3v2(80 * 1024, validAdts), "audio/aac"],
			["id3-80k-mp3.mp3", buildId3v2(80 * 1024, validMp3), "audio/mpeg"],
			// 80 KiB ID3 tag followed by a 4-byte free-format MP3 frame (4–6 bytes past offset >= 64 KiB).
			["id3-80k-free-mp3.mp3", buildId3v2(80 * 1024, Buffer.from("\xff\xfb\x00\x64", "latin1")), "audio/mpeg"],
			["id3-80k-text.txt", buildId3v2(80 * 1024, Buffer.from("plain text after id3")), null],
		];
		for (const [name, bytes, expected] of lateId3Cases) {
			const filePath = join(cwd, name);
			writeFileSync(filePath, bytes);
			expect(await detectSupportedMediaMimeTypeFromFile(filePath)).toBe(expected);
			const opsList: (ReadOperations | undefined)[] = [
				undefined,
				{ access: async () => undefined, readFile: async () => bytes },
				{
					access: async () => undefined,
					readFile: async () => {
						throw new Error("unexpected readFile");
					},
					async *createReadStream() {
						for (let offset = 0; offset < bytes.length; offset += 16 * 1024) {
							yield bytes.subarray(offset, offset + 16 * 1024);
						}
					},
				},
			];
			for (const operations of opsList) {
				const { content } = await createReadTool(cwd, { operations }).execute("read", { path: filePath });
				const block = content.at(1);
				const actualMime = block?.type === "audio" ? block.mimeType : null;
				expect(actualMime).toBe(expected);
			}
		}
	});
});
