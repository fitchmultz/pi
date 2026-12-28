import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stream } from "../src/api/google-interactions.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, AudioContent, Message, Model, UserMessage, VideoContent } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"google-interactions"> = {
	...getBuiltinModel("google", "gemini-helium"),
	api: "google-interactions",
	input: ["text", "image", "audio", "video", "document"],
};
const next: UserMessage = { role: "user", content: "Continue", timestamp: 1 };
const apiKey = "offline";

interface RequestBody {
	input: unknown[];
	system_instruction?: unknown;
	tools?: unknown;
	previous_interaction_id?: string;
}

function parseRequestBody(raw: unknown): RequestBody {
	if (typeof raw !== "object" || raw === null || !("input" in raw) || !Array.isArray(raw.input)) {
		throw new Error("Expected request body with input array");
	}
	return {
		input: raw.input,
		system_instruction: "system_instruction" in raw ? raw.system_instruction : undefined,
		tools: "tools" in raw ? raw.tools : undefined,
		previous_interaction_id:
			"previous_interaction_id" in raw && typeof raw.previous_interaction_id === "string"
				? raw.previous_interaction_id
				: undefined,
	};
}

// Reproduce the persisted anchor written before inline media compaction, independently of the adapter.
function originalHash(request: RequestBody, first: AssistantMessage): string {
	const replay = first.googleInteractionsReplay;
	if (!replay) {
		throw new Error("Expected googleInteractionsReplay");
	}
	const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
	const owner = JSON.stringify([model.provider, model.baseUrl, sha([apiKey, null, null, null]), model.id]);
	const steps = [...request.input, ...replay.steps];
	return sha([owner, model.id, request.system_instruction, request.tools, steps]);
}

function conversation() {
	const requests: RequestBody[] = [];
	async function send(messages: Message[]) {
		const reply = await stream(model, normalizeContext({ messages }), {
			apiKey,
			sessionId: "media",
			fetch: async (input, init) => {
				requests.push(parseRequestBody(await new Request(input, init).json()));
				const events = [
					{ event_type: "step.start", index: 0, step: { type: "model_output" } },
					{ event_type: "step.delta", index: 0, delta: { type: "text", text: "Done" } },
					{ event_type: "step.stop", index: 0 },
					{
						event_type: "interaction.completed",
						interaction: { id: `reply-${requests.length}`, status: "completed" },
					},
				];
				return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
					headers: { "content-type": "text/event-stream" },
				});
			},
		}).result();
		expect(reply.stopReason, reply.errorMessage).toBe("stop");
		return reply;
	}
	return { requests, send };
}

afterEach(() => {
	vi.restoreAllMocks();
	cleanupSessionResources();
});

describe("Google Interactions inline media prefixes", () => {
	it("keeps the exact stored digest for text-only sessions", async () => {
		const { requests, send } = conversation();
		const first = await send([next]);
		expect(first.googleInteractionsReplay?.thread?.prefixHash).toBe(originalHash(requests[0], first));
	});

	it("sends audio once and neither serializes nor hashes its bytes again on a text follow-up", async () => {
		const { requests, send } = conversation();
		const data = Buffer.from("recording".repeat(5000)).toString("base64");
		const user: UserMessage = {
			role: "user",
			content: [{ type: "audio", mimeType: "audio/wav", data }],
			timestamp: 0,
		};
		const first = await send([user]);
		expect(requests[0].input).toEqual([
			{ type: "user_input", content: [{ type: "audio", mime_type: "audio/wav", data }] },
		]);
		const serialize = vi.spyOn(JSON, "stringify");
		const digest = vi.spyOn(crypto.subtle, "digest");
		await send([user, first, next]);
		expect(requests[1]).toMatchObject({
			previous_interaction_id: "reply-1",
			input: [{ type: "user_input", content: [{ type: "text", text: next.content }] }],
		});
		expect(serialize.mock.results.some((result) => result.type === "return" && result.value.includes(data))).toBe(
			false,
		);
		expect(digest.mock.calls.some(([, bytes]) => bytes.byteLength >= data.length)).toBe(false);
	});

	it("matches an old persisted digest, then replays after a same-length edit on the same block", async () => {
		const { requests, send } = conversation();
		const audio: AudioContent = { type: "audio", mimeType: "audio/wav", data: "YWJj" };
		const user: UserMessage = { role: "user", content: [audio], timestamp: 0 };
		const first = await send([user]);
		const thread = first.googleInteractionsReplay?.thread;
		if (!thread) {
			throw new Error("Expected replay thread");
		}
		const old = originalHash(requests[0], first);
		expect(thread.prefixHash).not.toBe(old);
		thread.prefixHash = old;
		cleanupSessionResources();
		const second = await send([user, structuredClone(first), next]);
		expect(requests[1].previous_interaction_id).toBe("reply-1");
		audio.data = "YWJk";
		await send([user, first, next, second, next]);
		expect(requests[2].previous_interaction_id).toBeUndefined();
		expect(requests[2].input[0]).toEqual({
			type: "user_input",
			content: [{ type: "audio", mime_type: "audio/wav", data: "YWJk" }],
		});
	});

	it("resumes unchanged inline video across a restart but replays when only its processing changes", async () => {
		const { requests, send } = conversation();
		const video: VideoContent = { type: "video", mimeType: "video/mp4", data: "YWJj", options: { fps: 1 } };
		const user: UserMessage = { role: "user", content: [video], timestamp: 0 };
		const first = await send([user]);
		cleanupSessionResources();
		const second = await send(structuredClone([user, first, next]));
		expect(requests[1].previous_interaction_id).toBe("reply-1");
		video.options = { fps: 2 };
		await send([user, first, next, second, next]);
		expect(requests[2].previous_interaction_id).toBeUndefined();
		expect(requests[2].input[0]).toMatchObject({
			content: [{ type: "video", data: "YWJj", processing: { fps: 2 } }],
		});
	});
});
