import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	cleanupSessionResources,
	type DocumentAttachment,
	type FetchFunction,
	type Message,
	normalizeContext,
	type UserMessage,
	type VideoContent,
	type VideoOptions,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { DOCUMENT_MIME_TYPES } from "@earendil-works/pi-ai/utils/document";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { clearConfigValueCacheEntry } from "../src/core/resolve-config-value.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import * as mediaFile from "../src/utils/media-file.ts";

const neon = getModel("google", "gemini-4-neon");
const bytes = Buffer.from("local video test bytes");

function fileVideo(path: string, options: VideoOptions = { processing: "static" }): VideoContent {
	writeFileSync(path, bytes);
	const { size, mtimeMs } = statSync(path);
	return { type: "video", mimeType: "video/mp4", source: { kind: "file", path, size, mtimeMs }, options };
}

function user(video: VideoContent): UserMessage {
	return { role: "user", content: [{ type: "text", text: "Describe" }, video], timestamp: 1 };
}

function interaction(id: string): Response {
	const events = [
		{ event_type: "step.start", index: 0, step: { type: "model_output" } },
		{ event_type: "step.delta", index: 0, delta: { type: "text", text: "ok" } },
		{ event_type: "step.stop", index: 0 },
		{ event_type: "interaction.completed", interaction: { id, status: "completed" } },
	];
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

describe("video lifetime", () => {
	let dir: string;
	const clip: VideoContent = { type: "video", mimeType: "video/mp4", data: bytes.toString("base64") };
	const uri = "https://generativelanguage.googleapis.com/v1beta/files/clip";
	let operations: string[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-video-owner-"));
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ google: { type: "api_key", key: "test-key" } }));
		operations = [];
		const fetch: FetchFunction = async (input, init) => {
			const request = new Request(input, init);
			if (request.method === "DELETE" && request.url === uri) {
				await setImmediate();
				operations.push("deleted");
				return Response.json({});
			}
			switch (request.headers.get("x-goog-upload-command")) {
				case "start":
					return new Response(null, {
						headers: { "x-goog-upload-url": "https://generativelanguage.googleapis.com/upload/test" },
					});
				case "upload, finalize":
					operations.push(await request.text());
					return Response.json({ file: { name: "files/clip", state: "ACTIVE", uri } });
				default:
					if ((await request.text()).includes(uri)) operations.push("used");
					return interaction("video-lifetime");
			}
		};
		vi.stubGlobal("fetch", fetch);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(dir, { recursive: true, force: true });
	});

	function createHost(modelRuntime?: ModelRuntime) {
		return createAgentSessionRuntime(
			async ({ cwd, agentDir, sessionManager }) => {
				const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime });
				const created = await createAgentSessionFromServices({ services, sessionManager, model: neon });
				return { ...created, services };
			},
			{ cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(dir) },
		);
	}

	it("waits for uploaded clips to be deleted on normal print-mode exit", async () => {
		const runtime = await createHost();
		expect(
			await runPrintMode(runtime, { mode: "text", initialMessage: "Describe", initialAttachments: [clip] }),
		).toBe(0);
		expect(operations).toEqual([bytes.toString(), "used", "deleted"]);
	});

	it.each(["active", "retired"])("finishes Gemini cleanup before reporting %s unlink errors", async (state) => {
		const host = await createHost();
		const failure = new AggregateError([new Error("unlink failed")], "Temporary video cleanup failed");
		vi.spyOn(host.session.modelRuntime.video.client, "dispose").mockRejectedValueOnce(failure);
		if (state === "retired") {
			await host.newSession();
			// Retirement has already finished before the active runtime starts its own cleanup.
			await setImmediate();
		}
		await host.session.prompt("Describe", { attachments: [clip] });
		await expect(host.dispose()).rejects.toBe(failure);
		expect(operations).toEqual([bytes.toString(), "used", "deleted"]);
	});

	it("reports both runtime failures when a replacement and its predecessor cannot clean up", async () => {
		const host = await createHost();
		const previous = new AggregateError([new Error("first clip")], "First cleanup failed");
		const active = new AggregateError([new Error("second clip")], "Second cleanup failed");
		vi.spyOn(host.session.modelRuntime.video.client, "dispose").mockRejectedValueOnce(previous);
		await host.newSession();
		vi.spyOn(host.session.modelRuntime.video.client, "dispose").mockRejectedValueOnce(active);
		await expect(host.dispose()).rejects.toMatchObject({ errors: [active, previous] });
	});

	it("cleans up a standalone SDK session's own uploads", async () => {
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			sessionManager: SessionManager.inMemory(dir),
			model: neon,
		});
		try {
			await session.prompt("Describe", { attachments: [clip] });
		} finally {
			const first = session.dispose();
			await session.dispose();
			await first;
		}
		expect(operations).toEqual([bytes.toString(), "used", "deleted"]);
	});

	it("keeps an injected runtime and its uploads usable across replacements and host disposal", async () => {
		const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
		try {
			const host = await createHost(modelRuntime);
			await host.session.prompt("Describe", { attachments: [clip] });
			await host.newSession();
			await host.dispose();
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				sessionManager: SessionManager.inMemory(dir),
				model: neon,
				modelRuntime,
			});
			await session.prompt("Describe again", { attachments: [clip] });
			await session.dispose();
			expect(operations).toEqual([bytes.toString(), "used", "used"]);
		} finally {
			await modelRuntime.dispose();
		}
		expect(operations.at(-1)).toBe("deleted");
	});
});

describe("ModelRuntime file request projection", () => {
	let dir: string;
	let runtime: ModelRuntime;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-video-"));
	});

	async function setup(key = "test-key") {
		runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({ google: { type: "api_key", key } }),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const requests: { input: unknown[]; previous_interaction_id?: string }[] = [];
		const fetch: FetchFunction = async (input, init) => {
			const request = new Request(input, init);
			requests.push((await request.json()) as (typeof requests)[number]);
			return interaction(`turn-${requests.length}`);
		};
		return { requests, options: { fetch, maxRetries: 0 } };
	}

	async function document(name: string, format: "pdf" | "docx", content: string): Promise<DocumentAttachment> {
		const filename = `${name}.${format}`;
		const path = join(dir, filename);
		writeFileSync(path, content);
		return {
			type: "document",
			filename,
			mimeType: DOCUMENT_MIME_TYPES[format],
			source: await mediaFile.mediaFileSource(path),
		};
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		await runtime.dispose();
		rmSync(dir, { recursive: true, force: true });
		cleanupSessionResources();
	});

	it("chains mixed files without reopening them and replays an edited page selection", async () => {
		const { requests, options } = await setup();
		const opts = { ...options, sessionId: "mixed-files" };
		const pdf = await document("pages", "pdf", "%PDF-pages");
		const word = await document("report", "docx", "office");
		const clip = fileVideo(join(dir, "movie.mp4"));
		const prompt = (startPage: number): UserMessage => ({
			role: "user",
			content: [{ ...pdf, options: { startPage } }, { type: "text", text: "Compare" }, clip, word],
			timestamp: 1,
		});
		const open = vi.spyOn(mediaFile, "openMediaFile");
		const first = prompt(1);
		const reply = await runtime.completeSimple(neon, { messages: [first] }, opts);
		expect(reply.responseId).toBe("turn-1");
		expect(requests[0].input[0]).toMatchObject({
			content: [
				{
					type: "document",
					mime_type: DOCUMENT_MIME_TYPES.pdf,
					data: Buffer.from("%PDF-pages").toString("base64"),
				},
				{ type: "text", text: "Compare" },
				{ type: "video", data: bytes.toString("base64") },
				{ type: "document", mime_type: DOCUMENT_MIME_TYPES.docx, data: Buffer.from("office").toString("base64") },
			],
		});
		expect(open).toHaveBeenCalledTimes(3);
		const next: UserMessage = { role: "user", content: "and then?", timestamp: 2 };
		await runtime.completeSimple(neon, { messages: [first, reply, next] }, opts);
		expect(requests[1]).toMatchObject({ previous_interaction_id: "turn-1", input: [{ type: "user_input" }] });
		expect(open).toHaveBeenCalledTimes(3);
		await runtime.completeSimple(neon, { messages: [prompt(2), reply, next] }, opts);
		expect(requests[2]).not.toHaveProperty("previous_interaction_id");
		expect(requests[2].input[0]).toHaveProperty("content.0.processing.page_options.start_page", 2);
		expect(open).toHaveBeenCalledTimes(6);
		expect(JSON.stringify(requests)).not.toContain(dir);
		expect(first.content).toEqual(prompt(1).content);
	});

	it("checks tool document support and wire fit before reads and reports stale files in place", async () => {
		await setup();
		const old = await document("old", "pdf", "a".repeat(400));
		const current = await document("new", "pdf", "b".repeat(400));
		const missing = await document("missing", "docx", "docx");
		rmSync(join(dir, missing.filename));
		const changed = await document("changed", "pdf", "%PDF-old");
		writeFileSync(join(dir, changed.filename), "%PDF-updated");
		const open = vi.spyOn(mediaFile, "openMediaFile");
		const model = { ...getModel("openai", "gpt-6.3-astra"), inputLimits: { maxRequestBytes: 1200 } };
		const context = normalizeContext({
			messages: [
				{
					role: "toolResult",
					toolName: "read",
					toolCallId: "read",
					isError: false,
					timestamp: 1,
					content: [old, { ...missing, options: { startPage: 2 } }, missing, changed, current],
				},
			],
		});
		const prepared = await runtime.video.prepare(model, context, {});
		expect(prepared.messages.at(-1)?.content).toMatchObject([
			{ type: "text", text: expect.stringMatching(/document omitted.*request size/i) },
			{ type: "text", text: expect.stringMatching(/tool document omitted: .*page ranges/i) },
			{ type: "text", text: expect.stringMatching(/tool document omitted: .*missing/i) },
			{ type: "text", text: expect.stringMatching(/tool document omitted: .*changed/i) },
			{ type: "document", filename: current.filename, data: Buffer.from("b".repeat(400)).toString("base64") },
		]);
		expect(open).toHaveBeenCalledTimes(3);
		expect(open).not.toHaveBeenCalledWith(old.source);
		expect(JSON.stringify(prepared)).not.toContain(dir);
	});

	it("shares Google Files across videos and documents, uploading only what the gateway needs", async () => {
		await setup();
		const large = await document("large", "pdf", "a".repeat(1100));
		const small = await document("small", "docx", "b".repeat(500));
		const clip = fileVideo(join(dir, "movie.mp4"), { processing: "auto" });
		const model = {
			...neon,
			baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta",
			inputLimits: { maxRequestBytes: 2100 },
		};
		const uploads: string[] = [];
		const deleted: string[] = [];
		const google = "https://generativelanguage.googleapis.com";
		const fetch: FetchFunction = async (input, init) => {
			const request = new Request(input, init);
			if (request.method === "DELETE") {
				deleted.push(request.url);
				return Response.json({});
			}
			if (request.headers.get("x-goog-upload-command") === "start") {
				return new Response(null, { headers: { "x-goog-upload-url": `${google}/upload/test` } });
			}
			uploads.push(await request.text());
			const name = `files/${uploads.length}`;
			return Response.json({ file: { name, state: "ACTIVE", uri: `${google}/v1beta/${name}` } });
		};
		const prepare = async (content: UserMessage["content"]) => {
			const context = normalizeContext({ messages: [{ role: "user", content, timestamp: 1 }] });
			const request = await runtime.video.prepare(model, context, { fetch, apiKey: "test-key" });
			return request.messages.at(-1)?.content;
		};
		const projected = await prepare([clip, large, small]);
		expect(projected).toMatchObject([
			{ type: "video", source: { uri: `${google}/v1beta/files/1` } },
			{ type: "document", source: { uri: `${google}/v1beta/files/2` } },
			{ type: "document", data: Buffer.from("b".repeat(500)).toString("base64") },
		]);
		expect(await prepare([clip, large, small])).toEqual(projected);
		expect(await prepare([clip, large])).toHaveProperty("1.data", Buffer.from("a".repeat(1100)).toString("base64"));
		expect(large.source?.kind).toBe("file");
		writeFileSync(join(dir, large.filename), "new contents");
		expect(await prepare([clip, large, small])).toHaveProperty("1.text", expect.stringContaining("changed"));
		const pages = await document("pages", "pdf", "p".repeat(700));
		const other = await document("other", "pdf", "q".repeat(1000));
		const first = { ...pages, options: { endPage: 1 } };
		const second = { ...pages, options: { startPage: 2 } };
		const uri = `${google}/v1beta/files/3`;
		expect(await prepare([first, other, second])).toMatchObject([
			{ source: { uri }, options: first.options },
			{ data: Buffer.from("q".repeat(1000)).toString("base64") },
			{ source: { uri }, options: second.options },
		]);
		expect(uploads).toEqual([bytes.toString(), "a".repeat(1100), "p".repeat(700)]);
		await runtime.dispose();
		expect(deleted.sort()).toEqual([1, 2, 3].map((id) => `${model.baseUrl}/files/${id}`));
	});

	it("projects local bytes only for a capable request and keeps the saved reference usable on a switch", async () => {
		const { requests, options } = await setup();
		const video = fileVideo(join(dir, "private.mp4"));
		const context = { messages: [user(video)] };
		const unsupported = { ...neon, input: ["text" as const], inputLimits: undefined };
		expect((await runtime.completeSimple(unsupported, context, options)).errorMessage).toBeUndefined();
		expect(JSON.stringify(requests[0])).toContain("video omitted: model does not support video");
		expect((await runtime.complete(neon, context, options)).errorMessage).toBeUndefined();
		expect(requests[1].input).toMatchObject([
			{ content: [{ text: "Describe" }, { type: "video", data: bytes.toString("base64") }] },
		]);
		expect(JSON.stringify(requests)).not.toContain(dir);
		expect(context.messages[0].content).toContainEqual(video);
		expect(video).not.toHaveProperty("data");
	});

	it("omits changed and missing files without exposing paths or raw errors", async () => {
		const { requests, options } = await setup();
		const path = join(dir, "changed.mp4");
		const changed = fileVideo(path);
		writeFileSync(path, "replacement");
		const missing = fileVideo(join(dir, "deleted.mp4"));
		rmSync(join(dir, "deleted.mp4"));
		const message: UserMessage = { role: "user", content: [changed, missing], timestamp: 1 };
		expect((await runtime.completeSimple(neon, { messages: [message] }, options)).errorMessage).toBeUndefined();
		const wire = JSON.stringify(requests[0]);
		expect(wire).toMatch(/video omitted:[^"]*changed/i);
		expect(wire).toMatch(/video omitted:[^"]*missing/i);
		expect(wire).not.toContain(dir);
		expect(wire).not.toContain("ENOENT");
	});

	it("checks options before I/O and preserves tool-result order when only the newest clip fits inline", async () => {
		await setup();
		const path = join(dir, "removed.mp4");
		const invalid = fileVideo(path, { fps: 99 });
		rmSync(path);
		const old = fileVideo(join(dir, "old.mp4"));
		const current = fileVideo(join(dir, "current.mp4"));
		const model = {
			...neon,
			baseUrl: "https://proxy.example.com",
			inputLimits: { maxRequestBytes: bytes.toString("base64").length },
		};
		const context = normalizeContext({
			messages: [
				{
					role: "toolResult",
					toolName: "read",
					toolCallId: "read1",
					content: [invalid, old, current],
					isError: false,
					timestamp: 1,
				},
			],
		});
		const result = await runtime.video.prepare(model, context, {});
		expect(result.messages.at(-1)?.content).toMatchObject([
			{ type: "text", text: expect.stringMatching(/tool video omitted: .*fps/) },
			{ type: "text", text: expect.stringMatching(/tool video omitted: .*size limit/) },
			{ type: "video", data: bytes.toString("base64") },
		]);
	});

	it("honors the resolved Sign in with ChatGPT route even with a raw API-key catalog model", async () => {
		await setup();
		const video = fileVideo(join(dir, "private.mp4"), { fps: 3 });
		const context = normalizeContext({ messages: [user(video)] });
		const astra = getModel("openai", "gpt-6.3-astra");
		const prepared = await runtime.video.prepare(astra, context, { apiKey: "sign-in-token" });
		expect(prepared.messages.at(-1)?.content).toMatchObject([
			{ text: "Describe" },
			{ type: "text", text: expect.stringContaining("Sign in with ChatGPT does not support video") },
		]);
		expect(JSON.stringify(prepared)).not.toContain(dir);
	});

	it("continues from the canonical file identity but fully replays a replacement clip", async () => {
		const { requests, options } = await setup();
		const opts = { ...options, sessionId: "video-thread" };
		const first = user(fileVideo(join(dir, "first.mp4")));
		const reply = await runtime.completeSimple(neon, { messages: [first] }, opts);
		expect(reply.responseId).toBe("turn-1");
		const next: UserMessage = { role: "user", content: "and then?", timestamp: 2 };
		const continued = await runtime.completeSimple(neon, { messages: [first, reply, next] }, opts);
		expect(continued.responseId).toBe("turn-2");
		expect(requests[1]).toMatchObject({ previous_interaction_id: "turn-1", input: [{ type: "user_input" }] });
		const edited = user(fileVideo(join(dir, "second.mp4")));
		const replay = await runtime.completeSimple(neon, { messages: [edited, reply, next] }, opts);
		expect(replay.errorMessage).toBeUndefined();
		expect(requests[2]).not.toHaveProperty("previous_interaction_id");
		expect(requests[2].input[0]).toMatchObject({
			content: [{ text: "Describe" }, { data: bytes.toString("base64") }],
		});
		expect(JSON.stringify(requests)).not.toContain(dir);
	});

	it.each(["upload", "poll", "inference"])(
		"refreshes command credentials on %s rejection and skips uploads on resume",
		async (failure) => {
			const keyFile = join(dir, "key");
			writeFileSync(keyFile, "stale");
			const command = `!head -n 1 "${keyFile.replaceAll("\\", "/")}"`;
			const { requests, options } = await setup(command);
			await runtime.getAuth(neon);
			writeFileSync(keyFile, "rotated");
			const started: string[] = [];
			const deleted: string[] = [];
			const sent: string[] = [];
			const base = "https://generativelanguage.googleapis.com";
			const fetch: FetchFunction = async (input, init) => {
				const request = new Request(input, init);
				const key = request.headers.get("x-goog-api-key")!;
				const operation = request.headers.get("x-goog-upload-command");
				if (request.method === "DELETE") {
					deleted.push(request.url);
					return Response.json({});
				}
				if (operation === "start") {
					started.push(key);
					if (failure === "upload" && key === "stale") return new Response(null, { status: 401 });
					return new Response(null, { headers: { "x-goog-upload-url": `${base}/upload/${key}` } });
				}
				if (operation === "upload, finalize") {
					const name = `files/${request.url.split("/").at(-1)}`;
					sent.push(await request.text());
					const state = failure === "poll" && name === "files/stale" ? "PROCESSING" : "ACTIVE";
					return Response.json({ file: { name, state, uri: `${base}/v1beta/${name}` } });
				}
				if (request.method === "GET") return new Response(null, { status: 403 });
				if (failure === "inference" && key === "stale") return new Response(null, { status: 403 });
				return options.fetch(request);
			};
			const opts = { fetch, maxRetries: 0, sessionId: "resumed-video" };
			const first = user(fileVideo(join(dir, "attachment.mp4"), { processing: "auto" }));
			const messages: Message[] = [first];
			if (failure === "poll") {
				// Editing an anchored prefix defers the upload until Interactions requests a full replay.
				const previous = await runtime.completeSimple(
					neon,
					{ messages: [{ role: "user", content: "before edit", timestamp: 1 }] },
					{ ...opts, fetch: async () => interaction("previous") },
				);
				expect(previous.googleInteractionsReplay?.thread).toBeDefined();
				messages.push(previous, { role: "user", content: "after edit", timestamp: 2 });
			}
			const reply = await runtime.completeSimple(neon, { messages }, opts);
			clearConfigValueCacheEntry(command);
			expect(reply.errorMessage).toBeUndefined();
			expect(started).toEqual(["stale", "rotated"]);
			expect(requests[0].input[0]).toMatchObject({
				content: [{ text: "Describe" }, { type: "video", uri: `${base}/v1beta/files/rotated` }],
			});
			expect(JSON.stringify(requests)).not.toContain(dir);
			await runtime.dispose();
			expect(deleted).toContain(`${base}/v1beta/files/rotated`);
			expect(deleted).toHaveLength(failure === "upload" ? 1 : 2);
			cleanupSessionResources();
			await setup("rotated");
			const next: UserMessage = { role: "user", content: "continue", timestamp: 2 };
			const resumed = await runtime.completeSimple(neon, { messages: [...messages, reply, next] }, opts);
			expect(resumed.errorMessage).toBeUndefined();
			expect(requests[1].previous_interaction_id).toBe("turn-1");
			expect(sent).toEqual(deleted.map(() => bytes.toString()));
		},
	);
});
