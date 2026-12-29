// Exercise the tool's selected-message call through the Google adapter with an offline transport.
import { withAbortSignal } from "@earendil-works/chord/context";
import {
	createModels,
	fauxAssistantMessage,
	fauxToolCall,
	InMemoryCredentialStore,
	lazyStream,
	type Model,
	type Provider,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { isRecord } from "@earendil-works/pi-ai/api/json-request";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
	bindMediaProvider,
	completeWithMedia,
	defineTool,
	Harness,
	isStoredMedia,
	MemoryStorage,
	prepareBoundMedia,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleFilesLedgerDoc } from "../src/harness/google-files.ts";
import { fileUri } from "../src/media/google-files.ts";
import type { ImageProcessor } from "../src/tools/image-processor.ts";
import { chatSetup, openChat, textOf } from "./chat-support.ts";
import { addTool } from "./harness-support.ts";
import { context } from "./session-support.ts";

const origin = "https://generativelanguage.googleapis.com";
const baseUrl = `${origin}/v1beta`;
const signedUrl = `${origin}/upload?upload_id=fixture`;
const apiKey = "offline-key";
const mimeType = "video/mp4";
const question = "What is spoken while the background is blue?";
const privateText = "Unrelated conversation content";
const answer = "The speaker says blue is visible.";

function recording(): Buffer {
	const bytes = Buffer.alloc(2048, 0x42);
	bytes.set(Buffer.from("\0\0\0\x14ftypisom\0\0\0\0isom"));
	return bytes;
}

function videoModel(base: Model<string>, binding: "direct" | "held"): Model<"google-interactions"> {
	return {
		...base,
		id: "gemini-4-neon",
		provider: "google",
		api: "google-interactions",
		baseUrl: "https://unbound.example.invalid",
		input: binding === "direct" ? ["text", "video"] : ["text"],
		inputLimits: { maxRequestBytes: 1000 },
	};
}

function googleTransport() {
	const uploads: Buffer[] = [];
	const requests: unknown[] = [];
	const starts: Headers[] = [];
	const success = [
		{ event_type: "step.start", index: 0, step: { type: "model_output", content: [] } },
		{ event_type: "step.delta", index: 0, delta: { type: "text", text: answer } },
		{ event_type: "step.stop", index: 0 },
		{ event_type: "interaction.completed", interaction: { id: "fixture", status: "completed" } },
	];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		switch (request.url) {
			case `${origin}/upload/v1beta/files`:
				starts.push(request.headers);
				return new Response(null, { headers: { "x-goog-upload-url": signedUrl } });
			case signedUrl: {
				uploads.push(Buffer.from(await request.arrayBuffer()));
				const name = `files/clip-${uploads.length}`;
				return Response.json({ file: { name, state: "ACTIVE", uri: fileUri(name) } });
			}
			case `${baseUrl}/interactions`:
				requests.push(await request.json());
				if (requests.length > 2) {
					const message = `You do not have permission to access the File clip-${uploads.length} or it may not exist.`;
					return Response.json({ error: { code: 403, status: "PERMISSION_DENIED", message } }, { status: 403 });
				}
				return new Response(success.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
					headers: { "content-type": "text/event-stream" },
				});
			default:
				throw new Error(`Unexpected offline URL: ${request.url}`);
		}
	};
	return { fetch, uploads, requests, starts };
}

function modelProvider(model: Model<"google-interactions">, binding: "direct" | "held"): Provider {
	const google = googleProvider();
	const direct: Provider = {
		...google,
		getModels: () => [model],
		auth: {
			apiKey: {
				name: "Fixture",
				resolve: async () => ({ auth: binding === "direct" ? { apiKey, baseUrl } : {} }),
			},
		},
	};
	if (binding === "direct") {
		return direct;
	}
	return bindMediaProvider({
		...direct,
		streamSimple(_sent, transcript, options) {
			const authorized = { ...model, baseUrl, input: model.input.concat("video") };
			const dispatch = { ...options, apiKey };
			const pending = prepareBoundMedia(authorized, dispatch);
			return lazyStream(
				authorized,
				async () => google.streamSimple(authorized, (await pending) ?? transcript, dispatch),
				undefined,
				dispatch.signal,
			);
		},
	});
}

describe("PIF-465: tool media completion", () => {
	beforeEach(() => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("Test requests must use the offline transport");
		});
	});

	it.each([
		["an explicit API key with an OAuth-cached model", "override"],
		["a switched stored API key with an OAuth-cached model", "stored-key"],
		["a ChatGPT sign-in token with an unfiltered model", "sign-in"],
	] as const)("fits recordings for %s", async (_name, auth) => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("openai", async () => ({
			type: "oauth",
			access: "fixture-chatgpt-access-token",
			refresh: "fixture-refresh",
			expires: Date.now() + 10 * 60_000,
		}));
		const models = createModels({ credentials });
		const provider = openaiProvider();
		const dispatch = vi.spyOn(provider, "streamSimple");
		models.setProvider(provider);
		const id = "gpt-6.3-astra";
		const model =
			auth === "sign-in"
				? models.getModel("openai", id)
				: (await models.getAvailable("openai")).find((entry) => entry.id === id);
		if (!model) {
			throw new Error(`Expected openai/${id}`);
		}
		const signIn = auth === "sign-in";
		expect(model.input.includes("audio")).toBe(signIn);
		expect(model.input.includes("video")).toBe(signIn);
		const key = "sk-fixture";
		if (auth === "stored-key") {
			await credentials.modify("openai", async () => ({ type: "api_key", key }));
		}

		const media = new MemoryStorage().media;
		const audioMimeType = "audio/mp4";
		const audio = Buffer.from("\0\0\0\x14ftypM4A \0\0\0\0M4A ");
		const video = recording();
		const audioBlob = await media.put(audio, { mimeType: audioMimeType });
		const videoBlob = await media.put(video, { mimeType });
		const api = {
			models,
			media,
			now: Date.now,
			commit: () => Promise.reject(new Error("OpenAI does not need a Files ledger commit")),
		};
		const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 400 }));
		const text = { type: "text", text: question } as const;
		await completeWithMedia(
			api,
			{
				model,
				messages: [
					{
						role: "user",
						timestamp: 0,
						content: [
							text,
							{
								type: "audio",
								mimeType: audioMimeType,
								blobRef: audioBlob.ref,
								size: audioBlob.size,
								sha256: audioBlob.sha256,
							},
							{
								type: "video",
								mimeType,
								blobRef: videoBlob.ref,
								size: videoBlob.size,
								sha256: videoBlob.sha256,
							},
						],
					},
				],
				options: { ...(auth === "override" ? { apiKey: key } : {}), fetch, maxRetries: 0 },
			},
			context,
		);

		expect(dispatch).toHaveBeenCalledOnce();
		expect(fetch).toHaveBeenCalledOnce();
		// Inspect the Durable projection, before the OpenAI adapter does its own credential-based filtering.
		expect(dispatch.mock.calls[0]?.[1].messages[0]?.content).toEqual(
			signIn
				? [
						text,
						{ type: "text", text: "(audio omitted: model does not support audio)" },
						{ type: "text", text: "(video omitted: model does not support video)" },
					]
				: [
						text,
						{ type: "audio", mimeType: audioMimeType, data: audio.toString("base64") },
						{ type: "video", mimeType, data: video.toString("base64") },
					],
		);
	});

	it.each(["direct", "held"] as const)(
		"uploads exact stored video bytes with %s provider credentials",
		async (binding) => {
			const setup = chatSetup({ models: [{ id: "faux-1", input: ["text"] }] });
			const model = videoModel(setup.faux.getModel(), binding);
			const models = createModels();
			models.setProvider(setup.faux.provider);
			models.setProvider(modelProvider(model, binding));
			setup.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("inspect_recording", {}, { id: "inspect" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("Done"),
			]);
			const storage = new MemoryStorage();
			const read = vi.spyOn(storage.media, "read");
			const readStream = vi.spyOn(storage.media, "readStream");
			const clip = recording();
			const transport = googleTransport();
			const replies: (string | undefined)[] = [];
			const onPayload = vi.fn<NonNullable<SimpleStreamOptions["onPayload"]>>((payload) =>
				isRecord(payload) ? { ...payload, store: false } : undefined,
			);
			const { harness, root } = await openChat(storage, { ...setup, models });
			try {
				addTool(
					setup.registry,
					defineTool({
						name: "inspect_recording",
						description: "Inspect the selected recording",
						parameters: obj({}),
						execute: async (_args, api, ctx) => {
							const { messages } = await root.context(ctx);
							const selected = messages.find((message) => message.role === "user");
							const video =
								selected && typeof selected.content !== "string"
									? selected.content.find(isStoredMedia)
									: undefined;
							if (video?.type !== "video") {
								throw new Error("Expected stored recording");
							}
							const request: Parameters<typeof completeWithMedia>[1] = {
								model,
								messages: [{ role: "user", timestamp: 0, content: [{ type: "text", text: question }, video] }],
								options: { fetch: transport.fetch, onPayload, cacheRetention: "none" },
							};
							for (let i = 0; i < 3; i++) {
								const reply = await completeWithMedia(api, request, ctx);
								replies.push(reply.errorMessage ?? textOf(reply));
							}
							return { output: [{ type: "text", text: replies[0] ?? "" }] };
						},
					}),
				);
				const run = await root.submit(
					{
						type: "input",
						content: [
							{ type: "text", text: privateText },
							{ type: "video", mimeType, data: clip.toString("base64"), options: { processing: "static" } },
						],
					},
					context,
				);
				expect((await run.wait(context)).status).toBe("done");
				expect(replies).toEqual([answer, answer, "403 Google Interactions could not access an uploaded file."]);
				expect(onPayload).toHaveBeenCalledTimes(4);
				expect(
					transport.starts.map((headers) => [
						headers.get("x-goog-api-key"),
						headers.get("x-goog-upload-header-content-type"),
					]),
				).toEqual([
					[apiKey, mimeType],
					[apiKey, mimeType],
				]);
				expect(transport.uploads).toEqual([clip, clip]);
				expect(read).not.toHaveBeenCalled();
				expect(readStream).toHaveBeenCalledTimes(2);
				expect(transport.requests).toHaveLength(4);
				for (const [i, payload] of transport.requests.entries()) {
					expect(payload).toMatchObject({
						cache_control: { mode: "off" },
						store: false,
						input: [
							{
								type: "user_input",
								content: [
									{ type: "text", text: question },
									{ type: "video", mime_type: mimeType, uri: fileUri(`files/clip-${i < 3 ? 1 : 2}`) },
								],
							},
						],
					});
					expect(payload).not.toHaveProperty("input.0.content.1.data");
				}
				expect(Object.values((await harness.snapshot(GoogleFilesLedgerDoc, context))?.entries ?? {})).toMatchObject(
					[{ state: "denied", uri: fileUri("files/clip-2") }],
				);
			} finally {
				await harness.close(context);
			}
		},
	);

	it("fits a stored image with the tool runtime's configured image processor", async () => {
		const maxBase64Bytes = 128;
		const { faux, models, registry } = chatSetup({
			models: [{ id: "faux-1", input: ["text", "image"], inputLimits: { images: { maxBase64Bytes } } }],
		});
		const model = faux.getModel();
		const fitted = {
			type: "image",
			mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
		} as const;
		const original = new Uint8Array(2048);
		original.set(Buffer.from(fitted.data, "base64"));
		const prepare = vi.fn<ImageProcessor["prepare"]>().mockResolvedValue(fitted);
		const sent: TranscriptContext[] = [];
		addTool(
			registry,
			defineTool({
				name: "inspect_image",
				description: "Inspect a stored image",
				parameters: obj({}),
				execute: async (_args, api, ctx) => {
					const { ref, size, sha256 } = await api.media.put(original, { mimeType: fitted.mimeType });
					await completeWithMedia(
						api,
						{
							model,
							messages: [
								{
									role: "user",
									timestamp: 0,
									content: [{ type: "image", mimeType: fitted.mimeType, blobRef: ref, size, sha256 }],
								},
							],
						},
						ctx,
					);
					return {};
				},
			}),
		);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("inspect_image", {}, { id: "image" })], { stopReason: "toolUse" }),
			(request) => {
				sent.push(request);
				return fauxAssistantMessage("Image inspected");
			},
			fauxAssistantMessage("Done"),
		]);
		const harness = await Harness.open(new MemoryStorage(), { models, registry, images: { prepare } }, context);
		try {
			const root = await harness.root(context, {
				agent: { model: { provider: model.provider, modelId: model.id } },
			});
			const run = await root.submit({ type: "input", content: "Inspect the image" }, context);
			expect((await run.wait(context)).status).toBe("done");
			expect(sent.map((transcript) => transcript.messages.map((message) => message.content))).toEqual([[[fitted]]]);
			expect(prepare).toHaveBeenCalledExactlyOnceWith(
				original,
				fitted.mimeType,
				expect.objectContaining({ maxBytes: maxBase64Bytes }),
			);
		} finally {
			await harness.close(context);
		}
	});

	it.each([
		["reply", false],
		["error", false],
		["reply", true],
	] as const)("keeps the original %s when denials cannot commit (already aborted: %s)", async (outcome, abort) => {
		const setup = chatSetup();
		const model = videoModel(setup.faux.getModel(), "direct");
		const models = createModels();
		models.setProvider(modelProvider(model, "direct"));
		const storage = new MemoryStorage();
		const { harness } = await openChat(storage, setup);
		try {
			const controller = new AbortController();
			const clip = recording();
			const { ref, size, sha256 } = await storage.media.put(clip, { mimeType });
			const transport = googleTransport();
			const reply = fauxAssistantMessage(answer);
			const error = new Error("Completion failed");
			let denied = false;
			let refusals = 0;
			vi.spyOn(models, "completeSimple").mockImplementationOnce((_model, _transcript, options) => {
				denied = options?.googleFiles?.invalidate("files/clip-1", false) === true;
				if (abort) {
					controller.abort();
				}
				return outcome === "error" ? Promise.reject(error) : Promise.resolve(reply);
			});
			const api: Parameters<typeof completeWithMedia>[0] = {
				models,
				media: storage.media,
				now: Date.now,
				commit: async (change, ctx) => {
					if (denied) {
						refusals++;
						throw new Error("Harness no longer accepts tool commits");
					}
					return await harness.commit(change, ctx);
				},
			};
			const result = await completeWithMedia(
				api,
				{
					model,
					messages: [
						{ role: "user", timestamp: 0, content: [{ type: "video", mimeType, blobRef: ref, size, sha256 }] },
					],
					options: { fetch: transport.fetch },
				},
				withAbortSignal(controller.signal, context),
			).catch((reason: unknown) => reason);
			expect(denied).toBe(true);
			expect(refusals).toBe(abort ? 0 : 1);
			expect(result).toBe(outcome === "error" ? error : reply);
		} finally {
			await harness.close(context);
		}
	});
});
