import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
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

const neon = getBuiltinModel("google", "gemini-4-neon");
const bytes = Buffer.from("local video test bytes");

function requireSessionFile(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (file === undefined) {
		throw new Error("Expected session file");
	}
	return file;
}

type InteractionBlock = { type: string; uri?: string; text?: string; processing?: string };
type InteractionStep = { type: string; content?: InteractionBlock[]; result?: InteractionBlock[] };
type InteractionPayload = { previous_interaction_id?: string; input: InteractionStep[] };

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
	if (!(key in record) || record[key] === undefined) {
		return undefined;
	}
	const value = record[key];
	if (typeof value !== "string") {
		throw new Error(`Expected optional string field ${key}`);
	}
	return value;
}

function parseInteractionBlocks(raw: unknown): InteractionBlock[] | undefined {
	if (raw === undefined) {
		return undefined;
	}
	if (!isUnknownArray(raw)) {
		throw new Error("Expected interaction blocks array");
	}
	return raw.map((item) => {
		if (!isRecord(item) || typeof item.type !== "string") {
			throw new Error("Expected interaction block object with string type");
		}
		return {
			type: item.type,
			uri: optionalString(item, "uri"),
			text: optionalString(item, "text"),
			processing: optionalString(item, "processing"),
		};
	});
}

function parseInteractionPayload(raw: unknown): InteractionPayload {
	if (!isRecord(raw) || !isUnknownArray(raw.input)) {
		throw new Error("Expected interaction payload");
	}
	const previous = optionalString(raw, "previous_interaction_id");
	const input = raw.input.map((step) => {
		if (!isRecord(step) || typeof step.type !== "string") {
			throw new Error("Expected interaction step object with string type");
		}
		return {
			type: step.type,
			content: parseInteractionBlocks(step.content),
			result: parseInteractionBlocks(step.result),
		};
	});
	return previous === undefined ? { input } : { previous_interaction_id: previous, input };
}

function parseRawRequest(raw: unknown): { input: unknown[]; previous_interaction_id?: string } {
	if (!isRecord(raw) || !isUnknownArray(raw.input)) {
		throw new Error("Expected request payload with input array");
	}
	const previous = optionalString(raw, "previous_interaction_id");
	return previous === undefined ? { input: raw.input } : { previous_interaction_id: previous, input: raw.input };
}

function fileVideo(path: string, options: VideoOptions = { processing: "static" }, data = bytes): VideoContent {
	writeFileSync(path, data);
	const { size, mtimeMs } = statSync(path);
	return { type: "video", mimeType: "video/mp4", source: { kind: "file", path, size, mtimeMs }, options };
}

function user(video: VideoContent): UserMessage {
	return { role: "user", content: [{ type: "text", text: "Describe" }, video], timestamp: 1 };
}

function interaction(id: string, readPath?: string): Response {
	const events =
		readPath !== undefined
			? [
					{
						event_type: "step.start",
						index: 0,
						step: { type: "function_call", name: "read", id: "call-1", arguments: { path: readPath } },
					},
					{ event_type: "step.stop", index: 0 },
					{ event_type: "interaction.completed", interaction: { id, status: "requires_action" } },
				]
			: [
					{ event_type: "step.start", index: 0, step: { type: "model_output" } },
					{ event_type: "step.delta", index: 0, delta: { type: "text", text: "ok" } },
					{ event_type: "step.stop", index: 0 },
					{ event_type: "interaction.completed", interaction: { id, status: "completed" } },
				];
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

const google = "https://generativelanguage.googleapis.com";
const fileUri = (id: string) => `${google}/v1beta/files/${id}`;

function fileDenied(id: string): Response {
	return Response.json(
		{
			error: {
				message: `You do not have permission to access the File ${id} or it may not exist.`,
				code: "permission_denied",
			},
		},
		{ status: 403 },
	);
}

// A stored interaction still needs every File in its ancestry, even on a text-only POST.
function geminiFiles(readPath?: string) {
	const requests: InteractionPayload[] = [];
	const uploads: Buffer[] = [];
	const deleted: string[] = [];
	const active = new Set<string>();
	const threads = new Map<string, string[]>();
	const collectFiles = (body: InteractionPayload): string[] => {
		const previous = body.previous_interaction_id;
		const previousFiles = previous !== undefined ? threads.get(previous) : undefined;
		if (previous !== undefined && previousFiles === undefined) {
			throw new Error(`Unknown previous interaction ${previous}`);
		}
		const files = previousFiles ? [...previousFiles] : [];
		for (const step of body.input) {
			for (const block of step.content ?? step.result ?? []) {
				if (block.uri !== undefined) {
					files.push(block.uri);
				}
			}
		}
		return files;
	};
	const fetch: FetchFunction = async (input, init) => {
		const request = new Request(input, init);
		if (request.method === "DELETE") {
			await setImmediate();
			deleted.push(request.url);
			active.delete(request.url);
			return Response.json({});
		}
		const uploadCommand = request.headers.get("x-goog-upload-command");
		if (uploadCommand === "start") {
			return new Response(null, { headers: { "x-goog-upload-url": `${google}/upload/test?signature=private` } });
		}
		if (uploadCommand === "upload, finalize") {
			uploads.push(Buffer.from(await request.arrayBuffer()));
			const id = `upload-${uploads.length}`;
			const uri = fileUri(id);
			active.add(uri);
			return Response.json({ file: { name: `files/${id}`, uri, state: "ACTIVE" } });
		}
		const body = parseInteractionPayload(await request.json());
		requests.push(body);
		const files = collectFiles(body);
		const missing = files.find((uri) => !active.has(uri));
		if (missing !== undefined) {
			const missingId = missing.split("/").at(-1);
			if (missingId === undefined) {
				throw new Error("Expected file ID");
			}
			return fileDenied(missingId);
		}
		const id = `turn-${requests.length}`;
		threads.set(id, files);
		return interaction(id, requests.length === 1 ? readPath : undefined);
	};
	return { fetch, requests, uploads, deleted, active };
}

describe("video lifetime", () => {
	let dir: string;
	const clip = { type: "video", mimeType: "video/mp4", data: bytes.toString("base64") } satisfies VideoContent;
	let server: ReturnType<typeof geminiFiles>;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-video-owner-"));
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ google: { type: "api_key", key: "test-key" } }));
		server = geminiFiles();
		vi.stubGlobal("fetch", server.fetch);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(dir, { recursive: true, force: true });
	});

	function expectClipCleanedUp() {
		expect(server.uploads).toEqual([bytes]);
		expect(server.requests[0].input[0].content).toContainEqual(expect.objectContaining({ uri: fileUri("upload-1") }));
		expect(server.deleted).toEqual([fileUri("upload-1")]);
	}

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
		expectClipCleanedUp();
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
		expectClipCleanedUp();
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
		expect(server.uploads).toEqual([bytes]);
		expect(server.requests[0].input[0].content).toContainEqual(expect.objectContaining({ uri: fileUri("upload-1") }));
		expect(server.deleted).toEqual([fileUri("upload-1")]);
	});

	it("cleans up a successful upload when the assistant entry cannot be saved", async () => {
		const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
		const file = requireSessionFile(sessionManager);
		const { session } = await createAgentSession({ cwd: dir, agentDir: dir, sessionManager, model: neon });
		try {
			session.subscribe((event) => {
				if (
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.stopReason === "stop"
				) {
					renameSync(file, `${file}.saved`);
					mkdirSync(file);
				}
			});
			await expect(session.prompt("Describe", { attachments: [clip] })).rejects.toThrow(/EISDIR/);
		} finally {
			await session.dispose();
		}
		expectClipCleanedUp();
	});

	it("keeps a read result across disposal and reopens the original only to repair a lost upload", async () => {
		const path = join(dir, "movie.mp4");
		const mp4 = Buffer.from(
			"000000186674797069736f6d0000020069736f6d69736f320000000866726565000000086d646174",
			"hex",
		);
		writeFileSync(path, mp4);
		server = geminiFiles("movie.mp4");
		vi.stubGlobal("fetch", server.fetch);
		const sessions = join(dir, "sessions");
		const manager = SessionManager.create(dir, sessions);
		const file = requireSessionFile(manager);
		async function run(sessionManager: SessionManager, prompt: string) {
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				model: neon,
				sessionManager,
				tools: ["read"],
			});
			try {
				await session.prompt(prompt);
				expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			} finally {
				await session.dispose();
			}
		}
		await run(manager, "Read movie.mp4");
		expect(server.requests[1]).toMatchObject({
			previous_interaction_id: "turn-1",
			input: [{ type: "function_result", result: [{ type: "text" }, { type: "video", uri: fileUri("upload-1") }] }],
		});
		await run(SessionManager.open(file, sessions), "What else?");
		expect(server.requests.map((request) => request.previous_interaction_id)).toEqual([
			undefined,
			"turn-1",
			"turn-2",
		]);
		expect(server.uploads).toEqual([mp4]);
		expect(server.deleted).toEqual([]);

		// An already-deleted upload from an older worker, or an early provider expiry.
		server.active.clear();
		await run(SessionManager.open(file, sessions), "Check again");
		expect(server.requests[3].previous_interaction_id).toBe("turn-3");
		expect(server.requests[4]).not.toHaveProperty("previous_interaction_id");
		const repairStep = server.requests[4].input.find(
			(step) =>
				step.type === "function_result" &&
				(step.result ?? []).some((block) => block.type === "video" && block.uri === fileUri("upload-2")),
		);
		expect(repairStep).toBeDefined();
		await run(SessionManager.open(file, sessions), "And now?");
		expect(server.requests[5].previous_interaction_id).toBe("turn-5");
		expect(server.requests).toHaveLength(6);
		expect(server.uploads).toEqual([mp4, mp4]);
		expect(server.deleted).toEqual([]);
		expect(readFileSync(file, "utf8")).not.toMatch(/upload-[12]|signature=private|test-key/);
	});

	it("adopts a shared upload only when a file-backed conversation uses it", async () => {
		const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
		try {
			const ephemeral = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				sessionManager: SessionManager.inMemory(dir),
				model: neon,
				modelRuntime,
			});
			await ephemeral.session.prompt("Describe", { attachments: [clip] });
			await ephemeral.session.prompt("Other", {
				attachments: [{ ...clip, data: Buffer.from("other").toString("base64") }],
			});
			await ephemeral.session.dispose();
			const saved = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				sessionManager: SessionManager.create(dir, join(dir, "sessions")),
				model: neon,
				modelRuntime,
			});
			await saved.session.prompt("Describe again", { attachments: [clip] });
			await saved.session.dispose();
		} finally {
			await modelRuntime.dispose();
		}
		expect(server.uploads).toEqual([bytes, Buffer.from("other")]);
		expect(server.deleted).toEqual([fileUri("upload-2")]);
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
			expect(server.uploads).toEqual([bytes]);
			expect(server.requests).toHaveLength(2);
			expect(server.deleted).toEqual([]);
		} finally {
			await modelRuntime.dispose();
		}
		expectClipCleanedUp();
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
			requests.push(parseRawRequest(await request.json()));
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
		const model = { ...getBuiltinModel("openai", "gpt-6.3-astra"), inputLimits: { maxRequestBytes: 1200 } };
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
		const preparedContent = prepared.messages.at(-1)?.content;
		if (!Array.isArray(preparedContent)) {
			throw new Error("Expected array content");
		}
		expect(preparedContent).toHaveLength(5);
		const expectedPatterns = [
			/document omitted.*request size/i,
			/tool document omitted: .*page ranges/i,
			/tool document omitted: .*missing/i,
			/tool document omitted: .*changed/i,
		];
		for (let i = 0; i < expectedPatterns.length; i++) {
			const part = preparedContent[i];
			expect(part.type).toBe("text");
			if (part.type !== "text") {
				throw new Error("Expected omitted text block");
			}
			expect(part.text).toMatch(expectedPatterns[i]);
		}
		expect(preparedContent[4]).toMatchObject({
			type: "document",
			filename: current.filename,
			data: Buffer.from("b".repeat(400)).toString("base64"),
		});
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
		const old = fileVideo(join(dir, "old.mp4"), undefined, Buffer.alloc(1024, 1));
		const newest = Buffer.alloc(1024, 2);
		const current = fileVideo(join(dir, "current.mp4"), undefined, newest);
		const model = {
			...neon,
			baseUrl: "https://proxy.example.com",
			// The budget includes the tool envelope and both omission notes, not just the base64 payload.
			inputLimits: { maxRequestBytes: 2048 },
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
		const toolContent = result.messages.at(-1)?.content;
		if (!Array.isArray(toolContent)) {
			throw new Error("Expected toolResult array content");
		}
		expect(toolContent).toHaveLength(3);
		const [firstBlock, secondBlock, thirdBlock] = toolContent;
		if (firstBlock.type !== "text" || secondBlock.type !== "text") {
			throw new Error("Expected omitted video text blocks");
		}
		expect(firstBlock.text).toMatch(/tool video omitted: .*fps/);
		expect(secondBlock.text).toMatch(/tool video omitted: .*size limit/);
		expect(thirdBlock).toMatchObject({ type: "video", data: newest.toString("base64") });
	});

	it("honors the resolved Sign in with ChatGPT route even with a raw API-key catalog model", async () => {
		await setup();
		const video = fileVideo(join(dir, "private.mp4"), { fps: 3 });
		const context = normalizeContext({ messages: [user(video)] });
		const astra = getBuiltinModel("openai", "gpt-6.3-astra");
		const prepared = await runtime.video.prepare(astra, context, { apiKey: "sign-in-token" });
		const preparedContent = prepared.messages.at(-1)?.content;
		if (!Array.isArray(preparedContent)) {
			throw new Error("Expected array content");
		}
		expect(preparedContent).toHaveLength(2);
		expect(preparedContent[0]).toMatchObject({ text: "Describe" });
		const secondPart = preparedContent[1];
		if (secondPart.type !== "text") {
			throw new Error("Expected omitted text block");
		}
		expect(secondPart.text).toContain("Sign in with ChatGPT does not support video");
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

	it("replaces only the rejected URI when sending the full conversation from the same runtime", async () => {
		await setup();
		const server = geminiFiles();
		const options = { fetch: server.fetch, maxRetries: 0, sessionId: "full" };
		const one = fileVideo(join(dir, "one.mp4"), { processing: "agentic" });
		const two = fileVideo(join(dir, "two.mp4"), { processing: "auto" });
		const messages: Message[] = [{ role: "user", content: [one, two], timestamp: 1 }];
		expect((await runtime.completeSimple(neon, { messages }, options)).stopReason).toBe("stop");
		server.active.delete(fileUri("upload-1"));
		const reply = await runtime.completeSimple(neon, { messages }, options);
		expect(reply.stopReason).toBe("stop");
		expect(server.requests).toHaveLength(3);
		expect(server.requests[2].input[0].content).toMatchObject([
			{ uri: fileUri("upload-2"), processing: "agentic" },
			{ uri: fileUri("upload-3"), processing: "auto" },
		]);
		expect(server.uploads).toEqual([bytes, bytes, bytes]);
	});

	it("skips an expired chain after a text turn and does not upload a changed original", async () => {
		await setup();
		const server = geminiFiles();
		const options = { fetch: server.fetch, maxRetries: 0, sessionId: "expired" };
		const path = join(dir, "clip.mp4");
		const messages: Message[] = [user(fileVideo(path, { processing: "auto" }))];
		const next: UserMessage = { role: "user", content: "continue", timestamp: 2 };
		for (let turn = 0; turn < 2; turn++) {
			const reply = await runtime.completeSimple(neon, { messages }, options);
			expect(reply.stopReason).toBe("stop");
			messages.push(reply, next);
		}
		expect(server.requests[1].previous_interaction_id).toBe("turn-1");
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 48 * 60 * 60 * 1000);
		server.active.clear();
		writeFileSync(path, "different video");
		const reply = await runtime.completeSimple(neon, { messages }, options);
		expect(reply.stopReason).toBe("stop");
		expect(server.requests).toHaveLength(3);
		expect(server.requests[2]).not.toHaveProperty("previous_interaction_id");
		const expiredContent = server.requests[2].input[0].content;
		expect(expiredContent).toHaveLength(2);
		expect(expiredContent?.[0]).toMatchObject({ text: "Describe" });
		expect(expiredContent?.[1]?.text).toContain("changed");
		expect(server.uploads).toEqual([bytes]);
	});

	it("never restarts an accepted request when a later continuation POST loses file access", async () => {
		await setup();
		const server = geminiFiles();
		let posts = 0;
		const fetch: FetchFunction = async (input, init) => {
			const request = new Request(input, init);
			if (!request.url.includes("/interactions")) {
				return server.fetch(request);
			}
			if (++posts > 1) {
				return fileDenied("upload-1");
			}
			const partialInteraction = { id: "partial", status: "requires_continuation", continuation_token: "more" };
			return new Response(
				`data: ${JSON.stringify({ event_type: "interaction.completed", interaction: partialInteraction })}\n\n`,
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		};
		const first = user(fileVideo(join(dir, "clip.mp4"), { processing: "auto" }));
		const reply = await runtime.completeSimple(
			neon,
			{ messages: [first] },
			{ fetch, maxRetries: 0, sessionId: "accepted" },
		);
		expect(reply.stopReason).toBe("error");
		expect(reply.responseId).toBe("partial");
		expect(reply.errorMessage).toContain("403");
		expect(reply.errorMessage).not.toContain("upload-1");
		expect(posts).toBe(2);
		expect(server.uploads).toEqual([bytes]);
	});

	it("does not retry an ordinary 403 or an inaccessible caller-supplied URI", async () => {
		await setup();
		const server = geminiFiles();
		const options = { fetch: server.fetch, maxRetries: 0, sessionId: "denied" };
		const first = user(fileVideo(join(dir, "clip.mp4"), { processing: "auto" }));
		const reply = await runtime.completeSimple(neon, { messages: [first] }, options);
		const next: UserMessage = { role: "user", content: "continue", timestamp: 2 };
		const denied = vi.fn<FetchFunction>(async () =>
			Response.json({ error: { code: "permission_denied", message: "Access denied" } }, { status: 403 }),
		);
		const error = await runtime.completeSimple(
			neon,
			{ messages: [first, reply, next] },
			{ ...options, fetch: denied },
		);
		expect(error.errorMessage).toContain("Access denied");
		expect(denied).toHaveBeenCalledTimes(1);
		const remote = user({ type: "video", mimeType: "video/mp4", source: { kind: "uri", uri: fileUri("external") } });
		const result = await runtime.completeSimple(neon, { messages: [first, reply, remote] }, options);
		expect(result.stopReason).toBe("error");
		expect(server.requests).toHaveLength(2);
		expect(server.requests[1].previous_interaction_id).toBe("turn-1");
		expect(server.uploads).toHaveLength(1);
	});

	it("stops after one file repair and keeps the rejected IDs out of errors", async () => {
		await setup();
		const server = geminiFiles();
		const fetch: FetchFunction = async (input, init) => {
			const response = await server.fetch(input, init);
			server.active.clear();
			return response;
		};
		const first = user(fileVideo(join(dir, "clip.mp4"), { processing: "auto" }));
		const reply = await runtime.completeSimple(
			neon,
			{ messages: [first] },
			{ fetch, maxRetries: 0, sessionId: "twice" },
		);
		expect(reply.stopReason).toBe("error");
		expect(reply.errorMessage).toContain("403");
		expect(reply.errorMessage).not.toMatch(/upload-[12]/);
		expect(server.requests).toHaveLength(2);
		expect(server.uploads).toHaveLength(2);
		await runtime.dispose();
		expect(server.deleted.sort()).toEqual([fileUri("upload-1"), fileUri("upload-2")]);
	});

	it.each(["upload", "poll", "inference"])(
		"refreshes command credentials on %s rejection and cleans up unsaved uploads",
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
				const key = request.headers.get("x-goog-api-key");
				const operation = request.headers.get("x-goog-upload-command");
				if (request.method === "DELETE") {
					deleted.push(request.url);
					return Response.json({});
				}
				if (operation === "start") {
					if (key === null) {
						throw new Error("Expected x-goog-api-key on upload start");
					}
					started.push(key);
					if (failure === "upload" && key === "stale") {
						return new Response(null, { status: 401 });
					}
					return new Response(null, { headers: { "x-goog-upload-url": `${base}/upload/${key}` } });
				}
				if (operation === "upload, finalize") {
					const uploadSegment = request.url.split("/").at(-1) ?? "";
					const name = `files/${uploadSegment}`;
					sent.push(await request.text());
					const state = failure === "poll" && name === "files/stale" ? "PROCESSING" : "ACTIVE";
					return Response.json({ file: { name, state, uri: `${base}/v1beta/${name}` } });
				}
				if (request.method === "GET") {
					return new Response(null, { status: 403 });
				}
				if (failure === "inference" && key === "stale") {
					return new Response(null, { status: 403 });
				}
				return options.fetch(request);
			};
			const opts = { fetch, maxRetries: 0, sessionId: "resumed-video" };
			const first = user(fileVideo(join(dir, "attachment.mp4"), { processing: "auto" }));
			const messages: Message[] = [first];
			let pollReplayThreadDefined: boolean | undefined;
			if (failure === "poll") {
				// Editing an anchored prefix defers the upload until Interactions requests a full replay.
				const previous = await runtime.completeSimple(
					neon,
					{ messages: [{ role: "user", content: "before edit", timestamp: 1 }] },
					{ ...opts, fetch: async () => interaction("previous") },
				);
				pollReplayThreadDefined = previous.googleInteractionsReplay?.thread !== undefined;
				messages.push(previous, { role: "user", content: "after edit", timestamp: 2 });
			}
			expect(pollReplayThreadDefined).toBe(failure === "poll" ? true : undefined);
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
			expect(sent).toEqual(deleted.map(() => bytes.toString()));
		},
	);
});
