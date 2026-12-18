import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type JsonObject,
	type Message,
	normalizeContext,
	type StreamOptions,
	type ToolCall,
	type VideoContent,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientVideoRuntime } from "../src/core/video/client.ts";
import { VideoRuntime } from "../src/core/video/runtime.ts";
import { mediaFileSource } from "../src/utils/media-file.ts";
import * as outputFiles from "../src/utils/output-files.ts";

const model = getModel("openai", "gpt-6.3-astra")!;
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
		if (message.role !== "user" || typeof message.content === "string") return [];
		return message.content.map((part) => {
			assert(part.type === "video" && part.source?.kind === "client");
			return part.source.videoId;
		});
	});
}

function native(video_id: string, type: "video_read_call" | "video_metadata_call") {
	const args: JsonObject =
		type === "video_metadata_call"
			? { video_id }
			: { video_id, start_seconds: 0, end_seconds: 1, modalities: ["frames"] };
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
	expect(prepared.messages).toMatchObject([
		{ content: [{ type: "text", text: expect.stringMatching(/video omitted:.*local/i) }] },
		{ content: [{ type: "text", text: expect.stringMatching(/tool video omitted:.*fps/i) }] },
	]);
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
		const writes = vi.spyOn(outputFiles, "writeOutputFile");
		const original = prompt({ type: "video", mimeType: video.mimeType, data: readFileSync(path).toString("base64") });
		const prepared = await client.prepare(model, original);
		const [id] = ids(prepared.messages);
		expect(JSON.stringify(prepared)).not.toContain('"data"');
		expect(ids((await client.prepare(model, original)).messages)).toEqual([id]);
		expect(writes).toHaveBeenCalledTimes(1);
		const temporary = await writes.mock.results[0].value;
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
			for (const path of failures) expect(error.errors).toContainEqual(expect.objectContaining({ path }));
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
		return async (signal?: AbortSignal) => {
			const options: StreamOptions = { signal };
			await runtime.prepare(model, original, options);
			const { onPayload } = options;
			assert(onPayload);
			return () => onPayload({ input }, model);
		};
	}

	const withFrames = {
		input: [
			expect.anything(),
			expect.anything(),
			{
				output: {
					frames: [expect.objectContaining({ image_url: expect.stringContaining("data:image/png;base64,") })],
				},
			},
		],
	};

	it("decodes on the next prompt even if the tool's turn was cancelled before fitting", async () => {
		const cancel = new AbortController();
		const prepare = await scheduledRead(cancel.signal);
		cancel.abort();
		const apply = await prepare(new AbortController().signal);
		expect(await apply()).toMatchObject(withFrames);
	});

	it("revalidates the file between preparation and fitting", async () => {
		const prepare = await scheduledRead();
		const apply = await prepare();
		writeFileSync(path, "changed");
		const result = await apply();
		expect(result).toMatchObject({
			input: [expect.anything(), expect.anything(), { output: expect.stringMatching(/changed/i) }],
		});
		expect(JSON.stringify(result)).not.toContain("private clip");
	});

	// Abort only after the real ffmpeg process has started, without depending on the clip's decode time.
	function nextDecoder() {
		const children = channel("child_process");
		const started = Promise.withResolvers<ChildProcess>();
		const observe = (message: unknown) => {
			const { process } = message as { process: ChildProcess };
			process.once("spawn", () => {
				if (process.spawnfile === "ffmpeg") started.resolve(process);
			});
		};
		children.subscribe(observe);
		return started.promise.finally(() => children.unsubscribe(observe));
	}

	it.each(["abort", "dispose"] as const)(
		"stops the active decoder on %s and never caches cancellation",
		async (action) => {
			const prepare = await scheduledRead();
			const cancel = new AbortController();
			const apply = await prepare(cancel.signal);
			const started = nextDecoder();
			const pending = expect(apply()).rejects.toMatchObject({ name: "AbortError" });
			const child = await started;
			if (action === "abort") cancel.abort();
			else await runtime.dispose();
			await pending;
			expect(child.killed).toBe(true);
			if (action === "abort") {
				const replay = await prepare();
				expect(await replay()).toMatchObject(withFrames);
			}
		},
	);

	it("keeps a shared decode alive for the other request", async () => {
		const prepare = await scheduledRead();
		const cancel = new AbortController();
		const first = await prepare(cancel.signal);
		const second = await prepare();
		const started = nextDecoder();
		const pending = expect(first()).rejects.toMatchObject({ name: "AbortError" });
		const other = second();
		const child = await started;
		cancel.abort();
		await pending;
		expect(await other).toMatchObject(withFrames);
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
		expect(applied).toMatchObject({
			input: [
				source,
				read.item,
				{ output: { frames: [{ image_url: expect.stringContaining("data:image/png;base64,") }] } },
				{ role: "user", content: expect.stringContaining("Partial video read") },
			],
		});
		expect(Buffer.byteLength(JSON.stringify(applied))).toBeLessThanOrEqual(target.inputLimits.maxRequestBytes);
		expect(payload.input).toHaveLength(3);
		rmSync(path);
		expect(await client.apply(payload, target)).toEqual(applied);
		expect(await client.apply(payload, { ...model, inputLimits: { maxRequestBytes: 10_000 } })).toEqual(payload);
	});
});
