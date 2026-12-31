import assert from "node:assert/strict";
import { ChildProcess, execFileSync, spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AudioContent,
	fauxAssistantMessage,
	fauxToolCall,
	type JsonObject,
	type Message,
	normalizeContext,
	type StreamOptions,
	type ToolCall,
	type TranscriptContext,
	type VideoContent,
} from "@earendil-works/pi-ai";
import { stream as streamResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { Guard } from "typebox/guard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientVideoRuntime } from "../src/core/video/client.ts";
import { VideoRuntime } from "../src/core/video/runtime.ts";
import { mediaFileSource } from "../src/utils/media-file.ts";
import * as outputFiles from "../src/utils/output-files.ts";

const model = getBuiltinModel("openai", "gpt-6.3-astra");
let client: ClientVideoRuntime;
let runtime: VideoRuntime;
beforeEach(() => {
	runtime = new VideoRuntime();
	client = runtime.client;
});
afterEach(async () => {
	await runtime.dispose();
	vi.restoreAllMocks();
});

function prompt(...videos: VideoContent[]) {
	return normalizeContext({ messages: [{ role: "user", content: videos, timestamp: 1 }] });
}

function ids(messages: Message[]): string[] {
	return messages.flatMap((message) => {
		if (message.role !== "user" || typeof message.content === "string") {
			return [];
		}
		return message.content.map((part) => {
			assert(part.type === "video" && part.source?.kind === "client");
			return part.source.videoId;
		});
	});
}

function native(
	video_id: string,
	type: "video_read_call" | "video_metadata_call",
	modalities: ("frames" | "audio")[] = ["frames"],
) {
	const args: JsonObject =
		type === "video_metadata_call" ? { video_id } : { video_id, start_seconds: 0, end_seconds: 1, modalities };
	const item = {
		type,
		call_id: "call_1",
		id: "item_1",
		execution: "client",
		status: "completed",
		...args,
	};
	const call: ToolCall = {
		type: "toolCall",
		name: type,
		id: `${item.call_id}|${item.id}`,
		arguments: args,
		thoughtSignature: JSON.stringify(item),
	};
	return {
		item,
		call,
		async execute(messages: Message[], signal?: AbortSignal) {
			const tool = client.toolForCall(call, messages);
			assert(tool);
			const result = await tool.execute(call.id, args, signal);
			const [part] = result.content;
			assert(part.type === "text");
			return part.text;
		},
	};
}

it("omits incompatible attachments by role and only handles recorded native tool calls", async () => {
	const video: VideoContent = {
		type: "video",
		mimeType: "video/mp4",
		source: { kind: "uri", uri: "https://example.com/v" },
	};
	const context = prompt(video);
	context.messages.push({
		role: "toolResult",
		toolName: "read",
		toolCallId: "tool",
		isError: false,
		timestamp: 2,
		content: [{ ...video, options: { processing: "agentic", fps: 2 } }],
	});
	const prepared = await client.prepare(model, context);
	expect(prepared.messages).toHaveLength(2);
	const [firstMsg, secondMsg] = prepared.messages;
	assert(Array.isArray(firstMsg.content) && Array.isArray(secondMsg.content));
	expect(firstMsg.content).toHaveLength(1);
	expect(secondMsg.content).toHaveLength(1);
	const firstPart = firstMsg.content[0];
	const secondPart = secondMsg.content[0];
	if (firstPart.type !== "text" || secondPart.type !== "text") {
		throw new Error("Expected omitted video text parts");
	}
	expect(firstPart.text).toMatch(/video omitted:.*local/i);
	expect(secondPart.text).toMatch(/tool video omitted:.*fps/i);
	const metadata = native("video_unknown", "video_metadata_call");
	expect(client.toolForCall({ ...metadata.call, thoughtSignature: undefined }, [])).toBeUndefined();
	await expect(metadata.execute(context.messages)).rejects.toThrow(/attach/i);
});

const installed = ["ffmpeg", "ffprobe"].every((program) => spawnSync(program, ["-version"]).status === 0);
describe.runIf(installed)("Astra client media", () => {
	let folder: string;
	let path: string;
	let video: VideoContent;
	beforeEach(async () => {
		folder = mkdtempSync(join(tmpdir(), "pi-client-video-"));
		path = join(folder, "private clip.mkv");
		execFileSync("ffmpeg", [
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=s=320x180:r=1:d=1,noise=alls=40:allf=u",
			"-c:v",
			"ffv1",
			path,
		]);
		video = { type: "video", mimeType: "video/x-matroska", source: await mediaFileSource(path) };
	});
	afterEach(() => rmSync(folder, { recursive: true, force: true }));

	it("keeps opaque IDs stable across replays, scopes reads to the originating transcript and rechecks file identity", async () => {
		const original = prompt(video, { ...video, options: { fps: 3 } });
		const prepared = await client.prepare(model, original);
		const [first, second] = ids(prepared.messages);
		expect(first).not.toBe(second);
		expect(ids((await client.prepare(model, original)).messages)).toEqual([first, second]);
		expect(JSON.stringify(prepared)).not.toContain("private clip");
		expect(JSON.stringify(original)).toContain("private clip");
		const metadata = native(first, "video_metadata_call");
		const other = prompt({ ...video, options: { fps: 3 } });
		await client.prepare(model, other);
		await expect(metadata.execute(other.messages)).rejects.toThrow(/attach/i);
		const clipped = prompt({ ...video, options: { startSec: 0.5 } });
		await client.prepare(model, clipped);
		await expect(metadata.execute(clipped.messages)).rejects.toThrow(/attach/i);
		expect(JSON.parse(await metadata.execute(original.messages))).toMatchObject({
			width: 320,
			height: 180,
			has_audio: false,
		});
		writeFileSync(path, "changed");
		await expect(metadata.execute(original.messages)).rejects.toThrow(/changed/);
		const stale = await client.prepare(model, original);
		expect(JSON.stringify(stale)).toContain("changed");
		expect(JSON.stringify(stale)).not.toContain("private clip");
	});

	it("reuses private inline media, deletes it on dispose, and restores the same ID on a fresh runtime", async () => {
		const originalWrite = outputFiles.writeOutputFile;
		const writtenPaths: string[] = [];
		const writes = vi.spyOn(outputFiles, "writeOutputFile").mockImplementation(async (...args) => {
			const written = await originalWrite(...args);
			writtenPaths.push(written);
			return written;
		});
		const original = prompt({ type: "video", mimeType: video.mimeType, data: readFileSync(path).toString("base64") });
		const prepared = await client.prepare(model, original);
		const [id] = ids(prepared.messages);
		expect(JSON.stringify(prepared)).not.toContain('"data"');
		expect(ids((await client.prepare(model, original)).messages)).toEqual([id]);
		expect(writes).toHaveBeenCalledTimes(1);
		const temporary = writtenPaths[0];
		expect(temporary).toBeDefined();
		expect(existsSync(temporary)).toBe(true);
		await client.dispose();
		expect(existsSync(temporary)).toBe(false);
		const restored = new VideoRuntime();
		try {
			expect(ids((await restored.prepare(model, original, {})).messages)).toEqual([id]);
		} finally {
			await restored.dispose();
		}
	});

	it.each([1, 2])("reports %i temporary unlink failures after all sibling deletions finish", async (count) => {
		const temp = mkdtempSync(join(folder, "tmp-"));
		vi.stubEnv("TMPDIR", temp);
		const inline = { type: "video", mimeType: video.mimeType, data: readFileSync(path).toString("base64") } as const;
		await client.prepare(model, prompt(inline, { ...inline, options: { fps: 2 } }));
		const paths = readdirSync(temp).map((name) => join(temp, name));
		expect(paths).toHaveLength(2);
		const failures = paths.slice(0, count);
		// A directory blocks a file unlink even when the test runner can bypass permission bits.
		for (const file of failures) {
			rmSync(file);
			mkdirSync(file);
		}
		await assert.rejects(client.dispose(), (error) => {
			assert(error instanceof AggregateError);
			expect(error.errors).toHaveLength(count);
			for (const failedPath of failures) {
				expect(error.errors).toContainEqual(expect.objectContaining({ path: failedPath }));
			}
			return true;
		});
		expect(paths.filter(existsSync)).toEqual(failures);
	});

	it("does not cancel another stream's probe of the same inline attachment", async () => {
		const context = prompt({ type: "video", mimeType: video.mimeType, data: readFileSync(path).toString("base64") });
		const cancel = new AbortController();
		const first = client.prepare(model, context, cancel.signal);
		const second = client.prepare(model, context);
		cancel.abort();
		await expect(first).rejects.toThrow(/abort/i);
		expect(ids((await second).messages)).toHaveLength(1);
	});

	async function scheduledRead(signal?: AbortSignal) {
		const original = prompt(video);
		const [video_id] = ids((await runtime.prepare(model, original, {})).messages);
		const read = native(video_id, "video_read_call");
		const input = [
			{ role: "user", content: [{ type: "input_video_reference", execution: "client", video_id }] },
			read.item,
			{
				type: "video_read_call_output",
				execution: "client",
				call_id: read.item.call_id,
				status: "completed",
				output: await read.execute(original.messages, signal),
			},
		];
		return async (applySignal?: AbortSignal) => {
			const options: StreamOptions = { signal: applySignal };
			await runtime.prepare(model, original, options);
			const { onPayload } = options;
			assert(onPayload);
			return () => onPayload({ input }, model);
		};
	}

	function getPayloadInput(payload: unknown): unknown[] {
		assert(payload !== null && typeof payload === "object" && "input" in payload && Array.isArray(payload.input));
		return payload.input;
	}

	function extractPngFrame(payload: unknown, expectedInputLength = 3): { input: unknown[]; imageUrl: string } {
		const input = getPayloadInput(payload);
		expect(input).toHaveLength(expectedInputLength);
		expect(input[0]).toBeDefined();
		expect(input[0]).not.toBeNull();
		expect(input[1]).toBeDefined();
		expect(input[1]).not.toBeNull();
		const entry = input[2];
		assert(
			entry !== null &&
				typeof entry === "object" &&
				"output" in entry &&
				entry.output !== null &&
				typeof entry.output === "object" &&
				"frames" in entry.output &&
				Array.isArray(entry.output.frames),
		);
		expect(entry.output.frames).toHaveLength(1);
		const frame: unknown = entry.output.frames[0];
		assert(
			frame !== null && typeof frame === "object" && "image_url" in frame && typeof frame.image_url === "string",
		);
		return { input, imageUrl: frame.image_url };
	}

	it("decodes on the next prompt even if the tool's turn was cancelled before fitting", async () => {
		const cancel = new AbortController();
		const prepare = await scheduledRead(cancel.signal);
		cancel.abort();
		const apply = await prepare(new AbortController().signal);
		expect(extractPngFrame(await apply()).imageUrl).toContain("data:image/png;base64,");
	});

	it("revalidates the file between preparation and fitting", async () => {
		const prepare = await scheduledRead();
		const apply = await prepare();
		writeFileSync(path, "changed");
		const result = await apply();
		const input = getPayloadInput(result);
		expect(input).toHaveLength(3);
		expect(input[0]).toBeDefined();
		expect(input[0]).not.toBeNull();
		expect(input[1]).toBeDefined();
		expect(input[1]).not.toBeNull();
		const entry = input[2];
		assert(entry !== null && typeof entry === "object" && "output" in entry && typeof entry.output === "string");
		expect(entry.output).toMatch(/changed/i);
		expect(JSON.stringify(result)).not.toContain("private clip");
	});

	// Abort only after the real ffmpeg process has started, without depending on the clip's decode time.
	function nextDecoder() {
		const children = channel("child_process");
		const started = Promise.withResolvers<ChildProcess>();
		const observe = (message: unknown) => {
			if (
				message === null ||
				typeof message !== "object" ||
				!("process" in message) ||
				!(message.process instanceof ChildProcess)
			) {
				return;
			}
			const child = message.process;
			child.once("spawn", () => {
				if (child.spawnfile === "ffmpeg") {
					started.resolve(child);
				}
			});
		};
		children.subscribe(observe);
		return started.promise.finally(() => children.unsubscribe(observe));
	}

	it("stops the active decoder on abort and never caches cancellation", async () => {
		const prepare = await scheduledRead();
		const cancel = new AbortController();
		const apply = await prepare(cancel.signal);
		const started = nextDecoder();
		const pending = Promise.resolve(apply());
		pending.catch(() => undefined);
		const child = await started;
		cancel.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(child.killed).toBe(true);
		const replay = await prepare();
		expect(extractPngFrame(await replay()).imageUrl).toContain("data:image/png;base64,");
	});

	it("stops the active decoder on dispose", async () => {
		const prepare = await scheduledRead();
		const cancel = new AbortController();
		const apply = await prepare(cancel.signal);
		const started = nextDecoder();
		const pending = Promise.resolve(apply());
		pending.catch(() => undefined);
		const child = await started;
		await runtime.dispose();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(child.killed).toBe(true);
	});

	it("keeps a shared decode alive for the other request", async () => {
		const prepare = await scheduledRead();
		const cancel = new AbortController();
		const first = await prepare(cancel.signal);
		const second = await prepare();
		const started = nextDecoder();
		const pending = Promise.resolve(first());
		pending.catch(() => undefined);
		const other = second();
		const child = await started;
		cancel.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(extractPngFrame(await other).imageUrl).toContain("data:image/png;base64,");
		expect(child.killed).toBe(false);
	});

	it("fits a partial tile to the final payload and replays only that exact call without decoding history", async () => {
		const original = prompt(video);
		const [video_id] = ids((await client.prepare(model, original)).messages);
		const read = native(video_id, "video_read_call");
		const output = await read.execute(original.messages);
		expect(output).not.toContain("base64");
		const source = { role: "user", content: [{ type: "input_video_reference", execution: "client", video_id }] };
		const receipt = {
			type: "video_read_call_output",
			execution: "client",
			call_id: read.item.call_id,
			status: "completed",
			output,
		};
		const payload = { instructions: "压".repeat(3000), input: [source, read.item, receipt] };
		const target = { ...model, inputLimits: { maxRequestBytes: 24_000 } };
		for (const input of [
			[read.item, receipt, source],
			[source, { ...read.item, id: "other" }, receipt],
		]) {
			expect(await client.apply({ input }, target)).toEqual({ input });
		}
		const applied = await client.apply(payload, target);
		const appliedInput = getPayloadInput(applied);
		expect(appliedInput).toHaveLength(4);
		expect(appliedInput[0]).toEqual(source);
		expect(appliedInput[1]).toEqual(read.item);
		expect(extractPngFrame(applied, 4).imageUrl).toContain("data:image/png;base64,");
		const noteEntry = appliedInput[3];
		assert(
			noteEntry !== null &&
				typeof noteEntry === "object" &&
				"role" in noteEntry &&
				"content" in noteEntry &&
				typeof noteEntry.content === "string",
		);
		expect(noteEntry.role).toBe("user");
		expect(noteEntry.content).toContain("Partial video read");
		expect(Buffer.byteLength(JSON.stringify(applied))).toBeLessThanOrEqual(target.inputLimits.maxRequestBytes);
		expect(payload.input).toHaveLength(3);
		rmSync(path);
		expect(await client.apply(payload, target)).toEqual(applied);
		expect(await client.apply(payload, { ...model, inputLimits: { maxRequestBytes: 10_000 } })).toEqual(payload);
	});

	it.each([
		{
			name: "recordings first, with audio added by a tool hook",
			durations: [699, 699],
			omits: 0,
			keepsSoundtrack: true,
			patchRead: true,
		},
		{ name: "soundtrack first", durations: [699, 699], keepsSoundtrack: false },
		{ name: "both fit", durations: [698, 699], keepsSoundtrack: true },
		{
			name: "older tool recording fits after skipping a newer one",
			durations: [200, 699, 699],
			omits: 1,
			keepsSoundtrack: true,
			tool: true,
		},
	])("shares the decoded audio budget on the Responses wire: $name", async (test) => {
		const withAudio = join(folder, "clip with soundtrack.mkv");
		execFileSync("ffmpeg", [
			"-v",
			"error",
			"-i",
			path,
			"-f",
			"lavfi",
			"-i",
			"anullsrc=r=24000:cl=mono",
			"-c:v",
			"copy",
			"-c:a",
			"pcm_s16le",
			"-t",
			"1",
			withAudio,
		]);
		const original = prompt({ type: "video", mimeType: video.mimeType, source: await mediaFileSource(withAudio) });
		const [videoId] = ids((await runtime.prepare(model, original, {})).messages);
		const read = native(videoId, "video_read_call", test.patchRead === true ? ["frames"] : ["frames", "audio"]);
		// A tool_call hook can patch the executed args without rewriting the signed call.
		const videoTool = client.toolForCall(read.call, original.messages);
		assert(videoTool);
		const videoResult = await videoTool.execute(read.call.id, {
			...read.call.arguments,
			modalities: ["frames", "audio"],
		});
		const assistant: Message = {
			...fauxAssistantMessage(read.call, { stopReason: "toolUse", timestamp: 3 }),
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		const receipt: Message = {
			role: "toolResult",
			toolName: read.item.type,
			toolCallId: read.call.id,
			isError: false,
			content: videoResult.content,
			timestamp: 4,
		};
		// Silent AAC keeps these long recordings small. Reuse identical bytes when durations match.
		const recordings = test.durations.map((durationSec): AudioContent => {
			const clip = join(folder, `recording-${durationSec}.m4a`);
			if (!existsSync(clip)) {
				execFileSync("ffmpeg", [
					"-v",
					"error",
					"-f",
					"lavfi",
					"-i",
					"anullsrc=r=24000:cl=mono",
					"-t",
					String(durationSec),
					"-c:a",
					"aac",
					clip,
				]);
			}
			return { type: "audio", mimeType: "audio/mp4", data: readFileSync(clip).toString("base64"), durationSec };
		});
		const caption = "Recordings to compare";
		const content = [{ type: "text", text: caption } as const, ...recordings];
		const recordingsFirst = test.keepsSoundtrack;
		const toolResult = test.tool === true;
		const tool = fauxToolCall("read", {}, { id: "call_recordings" });
		const recordingTurn: Message[] = toolResult
			? [
					fauxAssistantMessage(tool, { stopReason: "toolUse", timestamp: 1 }),
					{
						role: "toolResult",
						toolCallId: tool.id,
						toolName: tool.name,
						isError: false,
						content,
						timestamp: 2,
					},
				]
			: [{ role: "user", content, timestamp: recordingsFirst ? 2 : 5 }];
		const readTurn = [assistant, receipt];
		const context = normalizeContext({
			messages: [
				...original.messages,
				...(recordingsFirst ? recordingTurn : readTurn),
				...(recordingsFirst ? readTurn : recordingTurn),
			],
		});
		const unchanged = structuredClone(context.messages);
		async function send(transcript: TranscriptContext) {
			const hook = vi.fn<NonNullable<StreamOptions["onPayload"]>>((payload) => structuredClone(payload));
			let request: unknown;
			const fetch = vi.fn<NonNullable<StreamOptions["fetch"]>>(async (_url, init) => {
				assert(typeof init?.body === "string");
				request = JSON.parse(init.body);
				return new Response(
					'data: {"type":"response.completed","response":{"id":"r","status":"completed","output":[]}}\n\n',
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			});
			const options: StreamOptions = {
				apiKey: "sk-test",
				maxRetries: 0,
				transport: "sse",
				onPayload: hook,
				fetch,
			};
			const prepared = await runtime.prepare(model, transcript, options);
			const result = await streamResponses(model, prepared, options).result();
			expect(result.stopReason, result.errorMessage).toBe("stop");
			expect(hook).toHaveBeenCalledTimes(1);
			expect(fetch).toHaveBeenCalledTimes(1);
			const input = getPayloadInput(request);
			const replay = input.find((item) => Guard.IsObjectNotArray(item) && item.type === "video_read_call_output");
			assert(Guard.IsObjectNotArray(replay) && Guard.IsObjectNotArray(replay.output));
			const frames: unknown = replay.output.frames;
			const audio: unknown = replay.output.audio;
			if (audio === undefined) {
				return { input, frames, soundtrack: undefined };
			}
			const prefix = "data:audio/wav;base64,";
			assert(
				Guard.IsObjectNotArray(audio) && typeof audio.audio_url === "string" && audio.audio_url.startsWith(prefix),
			);
			const wav = Buffer.from(audio.audio_url.slice(prefix.length), "base64");
			// Count PCM samples per channel, as Responses does.
			const soundtrack = { rate: wav.readUInt32LE(24), samples: wav.readUInt32LE(40) / wav.readUInt16LE(32) };
			return { input, frames, soundtrack };
		}

		const { input, frames, soundtrack } = await send(context);
		const pngDataUrl: unknown = expect.stringMatching(/^data:image\/png;base64,/);
		expect(frames).toEqual([{ timestamp_seconds: 0, image_url: pngDataUrl }]);
		const recordingItem = recordingsFirst ? input[toolResult ? 2 : 1] : input.at(-1);
		assert(Guard.IsObjectNotArray(recordingItem));
		const wireContent: unknown = toolResult ? recordingItem.output : recordingItem.content;
		assert(Array.isArray(wireContent));
		const wireParts: unknown[] = wireContent;
		const inlineSeconds = test.durations.reduce((seconds, duration, index) => {
			const part = wireParts[index + 1];
			return seconds + (Guard.IsObjectNotArray(part) && part.type === "input_audio" ? duration : 0);
		}, 0);
		expect((inlineSeconds * 24_000 + (soundtrack?.samples ?? 0)) * 2).toBeLessThanOrEqual(64 * 1024 * 1024);
		expect(wireParts).toEqual([
			{ type: "input_text", text: caption },
			...recordings.map(({ mimeType, data }, index) =>
				index === test.omits
					? {
							type: "input_text",
							text: `(${toolResult ? "tool " : ""}audio omitted: exceeds the combined audio input limit of 64 MiB decoded audio)`,
						}
					: { type: "input_audio", audio_url: `data:${mimeType};base64,${data}` },
			),
		]);
		const fullSoundtrack = { rate: 24_000, samples: 24_000 };
		expect(soundtrack).toEqual(test.keepsSoundtrack ? fullSoundtrack : undefined);
		expect(context.messages).toEqual(unchanged);
		const replay = await send(normalizeContext({ messages: [...original.messages, ...readTurn] }));
		expect(replay.frames).toEqual(frames);
		expect(replay.soundtrack).toEqual(fullSoundtrack);
	});
});
