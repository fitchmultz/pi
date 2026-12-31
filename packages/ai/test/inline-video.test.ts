import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Api, Context, Model, VideoContent } from "../src/types.ts";
import { inlineVideoUnsupportedReason, videoByteLength } from "../src/utils/video.ts";

const nova = getBuiltinModel("amazon-bedrock", "amazon.nova-lite-v1:0");
const kimi = getBuiltinModel("moonshotai", "kimi-k3");
const minimax = getBuiltinModel("minimax", "MiniMax-M3");
const clip: VideoContent = { type: "video", mimeType: "video/mp4", data: "YWJj" };

async function capture(model: Model<Api>, userVideo: VideoContent, toolVideo: VideoContent) {
	const context: Context = {
		messages: [
			{ role: "user", content: [{ type: "text", text: "Compare" }, userVideo], timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "clip", name: "read", arguments: {} },
					{ type: "toolCall", id: "notes", name: "read", arguments: {} },
				],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolName: "read",
				toolCallId: "clip",
				content: [toolVideo],
				isError: false,
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolName: "read",
				toolCallId: "notes",
				content: [{ type: "text", text: "Notes" }],
				isError: false,
				timestamp: 4,
			},
		],
	};
	const original = structuredClone(context);
	let payload: unknown;
	const result = await streamSimple(model, context, {
		apiKey: "test",
		cacheRetention: "none",
		onPayload(body) {
			payload = body;
			throw new Error("captured");
		},
	}).result();
	expect(payload, result.errorMessage).toBeDefined();
	expect(context).toEqual(original);
	return payload;
}

describe("inline video on user turns and tool results", () => {
	it.each([nova, kimi, minimax])(
		"replaces videos with role-specific notices on a text-only $api model",
		async (model) => {
			const wire = JSON.stringify(await capture({ ...model, input: ["text"] }, clip, clip));
			expect(wire).toContain("(video omitted: model does not support video)");
			expect(wire).toContain("(tool video omitted: model does not support video)");
			expect(wire).not.toContain(clip.data);
		},
	);

	it.each([
		{ model: minimax, size: 50_000_000 },
		{ model: getBuiltinModel("zai-coding-cn", "glm-5.4"), size: 200_000_000 },
	])("checks the $model.id per-video limit before opening a local file", ({ model, size }) => {
		const source = { kind: "file" as const, path: "/clips/movie.mp4", size, mtimeMs: 0 };
		const video = { type: "video" as const, mimeType: "video/mp4", source };
		expect(inlineVideoUnsupportedReason(video, model)).toBeUndefined();
		const oversized: VideoContent = { ...video, source: { ...source, size: size + 1 } };
		expect(inlineVideoUnsupportedReason(oversized, model)).toContain("trim or compress");
		expect(inlineVideoUnsupportedReason(oversized, kimi)).toBeUndefined();
	});

	it("counts file bytes rather than encoded characters without guessing a remote video's size", () => {
		expect(videoByteLength(clip)).toBe(3);
		expect(videoByteLength({ ...clip, data: "AA==" })).toBe(1);
		expect(videoByteLength({ ...clip, data: "AAA=" })).toBe(2);
		expect(
			videoByteLength({
				type: "video",
				mimeType: "video/mp4",
				source: { kind: "uri", uri: "https://example.com/clip" },
			}),
		).toBeUndefined();
	});

	it("passes raw bytes and SDK formats to Converse, including inside the matching tool result", async () => {
		const body = await capture(nova, clip, { type: "video", mimeType: "video/3gpp", data: "AP8=" });
		expect(body).toHaveProperty("messages.0.content.1", {
			video: { format: "mp4", source: { bytes: Uint8Array.of(97, 98, 99) } },
		});
		expect(body).toHaveProperty("messages.2.content.0.toolResult", {
			toolUseId: "clip",
			status: "success",
			content: [{ video: { format: "three_gp", source: { bytes: Uint8Array.of(0, 255) } } }],
		});
	});

	it("puts Chat Completions tool videos in a user turn after all tool replies", async () => {
		const body = await capture(kimi, clip, { ...clip, data: "AP8=" });
		expect(body).toHaveProperty("messages.0.content.1", {
			type: "video_url",
			video_url: { url: "data:video/mp4;base64,YWJj" },
		});
		expect(body).toHaveProperty("messages.2.content", "(see attached video)");
		expect(body).toHaveProperty("messages.3.tool_call_id", "notes");
		expect(body).toHaveProperty("messages.4", {
			role: "user",
			content: [
				{ type: "text", text: "Attached media from tool result:" },
				{ type: "video_url", video_url: { url: "data:video/mp4;base64,AP8=" } },
			],
		});
	});

	it("puts MiniMax video blocks alongside rather than inside tool results", async () => {
		const body = await capture(
			minimax,
			{ ...clip, mimeType: "video/quicktime" },
			{
				type: "video",
				mimeType: "video/x-msvideo",
				data: "AP8=",
			},
		);
		expect(body).toHaveProperty("messages.0.content.1", {
			type: "video",
			source: { type: "base64", media_type: "video/mov", data: "YWJj" },
		});
		expect(body).toHaveProperty("messages.2.content", [
			{ type: "tool_result", tool_use_id: "clip", content: "(see attached video)", is_error: false },
			{ type: "tool_result", tool_use_id: "notes", content: "Notes", is_error: false },
			{ type: "video", source: { type: "base64", media_type: "video/avi", data: "AP8=" } },
		]);
	});

	it.each([nova, kimi, minimax])("never exposes a local path or sends an untrimmed clip to $id", async (model) => {
		const body = await capture(
			model,
			{
				type: "video",
				mimeType: "video/mp4",
				source: { kind: "file", path: "/private/clip.mp4", size: 3, mtimeMs: 0 },
			},
			{ ...clip, options: { startSec: 2 } },
		);
		const wire = JSON.stringify(body);
		expect(wire).toContain("(video omitted: ");
		expect(wire).toContain("(tool video omitted: ");
		expect(wire).not.toMatch(/\/private|YWJj|undefined|video_url/);
	});
});
