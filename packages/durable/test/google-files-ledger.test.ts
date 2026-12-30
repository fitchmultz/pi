// Exercise real Session document commits and blob reads with a local Google Files transport.
import {
	type Api,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	type Model,
	type StreamOptions,
} from "@earendil-works/pi-ai";
import type { GoogleInteractionsThreadAnchor } from "@earendil-works/pi-ai/api/google-interactions-thread";
import { AgentDoc, GenerationTask, type StorageWrite } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { GoogleFilesLedgerDoc, GoogleFilesRuntime, requestGoogleFiles } from "../src/harness/google-files.ts";
import { prepareGenerationRequest } from "../src/harness/request-media-budget.ts";
import type { PersistedMessage } from "../src/media/content.ts";
import { digest, FILE_LIFETIME_MS, fileUri, googleFilesRoute, type UploadSource } from "../src/media/google-files.ts";
import { MemoryStorage } from "../src/storage/memory.ts";
import { chatSetup, openChat } from "./chat-support.ts";
import { addHooks } from "./harness-support.ts";
import { ControlledStorage, context } from "./session-support.ts";
import { deferred } from "./task-support.ts";

const google: Model<Api> = {
	...fauxProvider().getModel(),
	api: "google-interactions",
	baseUrl: "https://generativelanguage.googleapis.com",
	id: "gemini-4-neon",
	provider: "google",
	input: ["text", "document", "video"],
	inputLimits: { maxRequestBytes: 500 },
};
const signed = "https://generativelanguage.googleapis.com/upload?upload_id=never-persist";
const apiKey = "test-scope-only";
const mimeType = "application/pdf";

async function fixture() {
	const storage = new MemoryStorage();
	const { harness } = await openChat(storage, chatSetup());
	const blobs = storage.media;
	const bytes = new TextEncoder().encode(`%PDF-1.7\n${"X".repeat(1000)}`);
	const { ref, size, sha256 } = await blobs.put(bytes, { mimeType });
	const messages: PersistedMessage[] = [
		{
			role: "user",
			timestamp: 0,
			content: [{ type: "document", mimeType, filename: "notes.pdf", blobRef: ref, size, sha256 }],
		},
	];
	const source: UploadSource = { size, contentSha256: sha256, mimeType, read: () => blobs.readStream(ref) };
	const deleted: string[] = [];
	const chunks: { offset: string | null; length: number; key: string | null; command: string | null }[] = [];
	const state = {
		now: 1000,
		expiresAt: Infinity,
		starts: 0,
		failed: false,
		deleted,
		chunks,
	};
	const fetch: typeof globalThis.fetch = async (url, init) => {
		const headers = new Headers(init?.headers);
		const address = url instanceof Request ? url.url : String(url);
		if (headers.get("x-goog-upload-command") === "start") {
			state.starts++;
			return new Response(null, { headers: { "x-goog-upload-url": signed } });
		}
		if (init?.method === "DELETE") {
			state.deleted.push(address);
			return new Response(null);
		}
		if (address !== signed) {
			throw new Error("Unexpected endpoint");
		}
		const command = headers.get("x-goog-upload-command");
		state.chunks.push({
			offset: headers.get("x-goog-upload-offset"),
			length: (await new Response(init?.body).arrayBuffer()).byteLength,
			key: headers.get("x-goog-api-key"),
			command,
		});
		if (command === "upload") {
			return new Response(null);
		}
		const name = `files/item-${state.starts}`;
		return Response.json({
			file: {
				name,
				uri: fileUri(name),
				state: state.failed ? "FAILED" : "ACTIVE",
				...(Number.isFinite(state.expiresAt) ? { expirationTime: new Date(state.expiresAt).toISOString() } : {}),
			},
		});
	};
	const host = { signal: new AbortController().signal, now: () => state.now, commit: harness.commit.bind(harness) };
	const worker = (options: StreamOptions = {}, model = google) => {
		const route = googleFilesRoute(model, { apiKey, fetch, ...options });
		if (!route) {
			throw new Error("Expected an authenticated Google Files route");
		}
		return new GoogleFilesRuntime(route, host, context);
	};
	const entries = async () => Object.values((await harness.snapshot(GoogleFilesLedgerDoc, context))?.entries ?? {});
	const commit = (files: GoogleFilesRuntime) => harness.commit((tx) => files.commit(tx), context);
	return { state, source, worker, messages, entries, commit, blobs, fetch, harness };
}

describe("Google Files ledger", () => {
	it("deduplicates concurrent workers, scopes by route, MIME and auth, and exposes no credentials or signed URLs", async () => {
		const f = await fixture();
		try {
			const reached = deferred();
			const release = deferred();
			const first = f.worker({
				fetch: async (url, init) => {
					reached.resolve();
					await release.promise;
					return f.fetch(url, init);
				},
			});
			const a = first.prepare(f.source);
			await reached.promise;
			const b = f.worker().prepare(f.source);
			const [reservation] = await f.entries();
			release.resolve();
			expect(reservation.state).toBe("uploading");
			expect(await a).toBe(fileUri("files/item-1"));
			expect(await b).toBe(fileUri("files/item-1"));
			expect(f.state.starts).toBe(1);
			await f.worker({ apiKey: "another-scope" }).prepare(f.source);
			await f
				.worker({}, { ...google, baseUrl: "https://gateway.ai.cloudflare.com/v1/account/dev/google-ai-studio" })
				.prepare(f.source);
			await f.worker().prepare({ ...f.source, mimeType: "video/mp4" });
			const entries = await f.entries();
			expect(entries).toHaveLength(4);
			for (const entry of entries) {
				expect(entry.key).toBe(digest([entry.contentSha256, entry.routeHash, entry.authScopeHash, entry.mimeType]));
				expect(entry.expiresAt).toBe(1000 + FILE_LIFETIME_MS);
			}
			expect(JSON.stringify(entries)).not.toMatch(/test-scope-only|another-scope|never-persist|x-goog-api-key/);
			expect(f.state.chunks.every((chunk) => chunk.key === null)).toBe(true);
		} finally {
			await f.harness.close(context);
		}
	});
	it("shows the real document to beforeRequest, streams unchanged copies, and bounds thread lifetime", async () => {
		const f = await fixture();
		const setup = chatSetup({
			api: "google-interactions",
			models: [{ id: "faux-1", input: ["text", "document"], inputLimits: { maxRequestBytes: 500 } }],
		});
		const model = setup.faux.getModel();
		// The catalog endpoint has no Files API. Only this account's resolved endpoint supports uploads.
		model.baseUrl = "https://catalog.example.invalid";
		vi.spyOn(setup.models, "getAuth").mockResolvedValue({ auth: { apiKey, baseUrl: google.baseUrl } });
		const storage = new MemoryStorage();
		const stream = vi.spyOn(storage.media, "readStream");
		const data = btoa(`%PDF-1.7\n${"x".repeat(1500)}`);
		const doc = { type: "document", filename: "test.pdf", mimeType, data } as const;
		const observed: unknown[] = [];
		addHooks(setup.registry, GenerationTask, {
			beforeRequest: ({ messages }) => {
				observed.push(messages[0]?.content);
				return { messages: structuredClone(messages) };
			},
		});
		const uri = fileUri("files/item-1");
		const thread: GoogleInteractionsThreadAnchor = { prefixHash: "persisted", prefixCount: 1 };
		setup.faux.setResponses([
			(request, options) => {
				observed.push(request.messages[0]?.content);
				options?.googleFiles?.onStored(thread, new Set([uri]));
				return fauxAssistantMessage("ok");
			},
		]);
		vi.stubGlobal("fetch", f.fetch);
		const { harness, root } = await openChat(storage, setup);
		try {
			harness.resume();
			const submission = await root.submit({ type: "input", content: [doc] }, context);
			expect((await submission.wait(context)).status).toBe("done");
			expect(observed).toEqual([
				[doc],
				[{ type: "document", filename: doc.filename, mimeType, source: { kind: "uri", uri } }],
			]);
			expect(stream).toHaveBeenCalledOnce();
			expect(f.state.starts).toBe(1);
			const [file] = Object.values((await harness.snapshot(GoogleFilesLedgerDoc, context))?.entries ?? {});
			expect(thread.filesExpireAt).toBeDefined();
			expect(thread.filesExpireAt).toBe(file.expiresAt);
		} finally {
			await harness.close(context);
			await f.harness.close(context);
		}
	});
	it("keeps a PDF inline after an optional upload fails and drops the oversized image instead", async () => {
		const f = await fixture();
		try {
			f.state.failed = true;
			const model: Model<Api> = {
				...google,
				input: ["text", "image", "document"],
				inputLimits: { maxRequestBytes: 2000 },
			};
			const image = { type: "image", mimeType: "image/png", data: btoa("x".repeat(2000)) } as const;
			const { context: sent } = await prepareGenerationRequest(
				model,
				[...f.messages, { role: "user", timestamp: 1, content: [image] }],
				{ blobs: f.blobs, googleFiles: f.worker({}, model) },
			);
			expect(f.state.starts).toBe(1);
			expect(sent.messages[0]?.content).toMatchObject([
				{ type: "document", data: btoa(`%PDF-1.7\n${"X".repeat(1000)}`) },
			]);
			expect(sent.messages[1]?.content).toEqual([
				{ type: "text", text: "[Image omitted: exceeds model request size limit.]" },
			]);
		} finally {
			await f.harness.close(context);
		}
	});
	it("streams without inline reads and rebuilds a cached full projection on denial", async () => {
		const f = await fixture();
		try {
			const files = f.worker();
			const read = vi.spyOn(f.blobs, "read");
			const stream = vi.spyOn(f.blobs, "readStream");
			const saved = structuredClone(f.messages);
			const prepared = await prepareGenerationRequest(google, f.messages, {
				blobs: f.blobs,
				googleFiles: files,
			});
			expect(stream).toHaveBeenCalledOnce();
			expect(read).not.toHaveBeenCalled();
			expect(prepared.context.messages[0]?.content).toMatchObject([
				{ source: { kind: "uri", uri: fileUri("files/item-1") } },
			]);
			expect(await prepared.prepareFullContext()).toBe(prepared.context);
			expect(files.invalidate("files/item-1", false)).toBe(true);
			const retried = await prepared.prepareFullContext();
			expect(retried.messages[0]?.content).toMatchObject([
				{ source: { kind: "uri", uri: fileUri("files/item-2") } },
			]);
			expect(await prepared.prepareFullContext()).toBe(retried);
			expect(f.state.starts).toBe(2);
			expect(f.messages).toEqual(saved);
			expect(JSON.stringify(prepared.canonicalContext)).not.toContain("files/");
			await f.commit(files);
			expect(await f.worker().prepare(f.source)).toBe(fileUri("files/item-2"));
			f.state.now += FILE_LIFETIME_MS;
			expect((await prepared.prepareFullContext()).messages[0]?.content).toMatchObject([
				{ source: { uri: fileUri("files/item-3") } },
			]);
		} finally {
			await f.harness.close(context);
		}
	});
	it("refreshes a reused URI that expires while a second upload runs before sending even the first request", async () => {
		const f = await fixture();
		try {
			f.state.expiresAt = 1500;
			await f.worker().prepare(f.source);
			f.state.expiresAt = Infinity;
			const files = f.worker({
				fetch: async (url, init) => {
					f.state.now = 2000;
					return f.fetch(url, init);
				},
			});
			const second: PersistedMessage = {
				role: "user",
				timestamp: 1,
				content: [{ type: "document", filename: "two.pdf", mimeType, data: btoa(`%PDF-1.7\n${"y".repeat(700)}`) }],
			};
			const prepared = await prepareGenerationRequest(google, [...f.messages, second], {
				blobs: f.blobs,
				googleFiles: files,
			});
			expect(prepared.context.messages.map((message) => message.content)).toMatchObject([
				[{ source: { uri: fileUri("files/item-3") } }],
				[{ source: { uri: fileUri("files/item-2") } }],
			]);
			expect(await prepared.prepareFullContext()).toBe(prepared.context);
			expect(f.state.starts).toBe(3);
		} finally {
			await f.harness.close(context);
		}
	});
	it("keeps thread history out of the ledger, protects explicit URIs, and expires without deleting a shared resource", async () => {
		const f = await fixture();
		try {
			f.state.expiresAt = 5000;
			const files = f.worker();
			const uri = await files.prepare(f.source);
			if (uri === undefined) {
				throw new Error("Expected successful upload");
			}
			const uploaded = await f.entries();
			const thread: GoogleInteractionsThreadAnchor = { prefixHash: "prefix", prefixCount: 1 };
			files.onStored(thread, new Set([uri]));
			expect(thread.filesExpireAt).toBe(5000);
			await f.commit(files);
			expect(await f.entries()).toEqual(uploaded);
			const next = f.worker();
			next.protect([
				{
					role: "user",
					timestamp: 0,
					content: [{ type: "video", mimeType: "video/mp4", source: { kind: "uri", uri } }],
				},
			]);
			expect(next.invalidate("files/item-1", true)).toBe(false);
			expect(await next.prepare(f.source)).toBe(uri);
			f.state.now = 5000;
			f.state.expiresAt = Infinity;
			expect(await f.worker().prepare(f.source)).toBe(fileUri("files/item-2"));
			expect(f.state.deleted).toEqual([]);
		} finally {
			await f.harness.close(context);
		}
	});
	it("persists a synchronous denial and retries after a dead worker or failed processing", async () => {
		const f = await fixture();
		try {
			const files = f.worker();
			await files.prepare(f.source);
			expect(files.invalidate("files/item-1", false)).toBe(true);
			await f.commit(files);
			expect((await f.entries())[0]?.state).toBe("denied");
			expect(await f.worker().prepare(f.source)).toBe(fileUri("files/item-2"));
			await f.harness.commit(async (tx) => {
				const [entry] = Object.values((await tx.doc(GoogleFilesLedgerDoc)).entries);
				entry.state = "uploading";
				entry.leaseExpiresAt = f.state.now;
			}, context);
			f.state.failed = true;
			expect(await f.worker().prepare(f.source)).toBeUndefined();
			expect(await f.entries()).toEqual([]);
			expect(f.state.deleted).toEqual([fileUri("files/item-3")]);
			f.state.failed = false;
			expect(await f.worker().prepare(f.source)).toBe(fileUri("files/item-4"));
		} finally {
			await f.harness.close(context);
		}
	});
	it("uses bounded resumable POSTs with byte offsets across storage chunks", async () => {
		const f = await fixture();
		try {
			const bytes = new Uint8Array(8 * 1024 * 1024 + 31);
			bytes.set(new TextEncoder().encode("%PDF-1.7"));
			const { ref, size, sha256 } = await f.blobs.put(bytes, { mimeType });
			await f.worker().prepare({ size, contentSha256: sha256, mimeType, read: () => f.blobs.readStream(ref) });
			expect(f.state.chunks).toEqual([
				{ offset: "0", length: 8388608, key: null, command: "upload" },
				{ offset: "8388608", length: 31, key: null, command: "upload, finalize" },
			]);
		} finally {
			await f.harness.close(context);
		}
	});

	it("forwards options.env to models.getAuth in requestGoogleFiles", async () => {
		const f = await fixture();
		try {
			const setup = chatSetup({
				api: "google-interactions",
				models: [{ id: "faux-1", input: ["text", "document"], inputLimits: { maxRequestBytes: 500 } }],
			});
			const model = setup.faux.getModel();
			model.baseUrl = google.baseUrl;
			const env = { GEMINI_API_KEY: "env-resolved-key" };
			const getAuth = vi.spyOn(setup.models, "getAuth").mockResolvedValue({ auth: { apiKey: env.GEMINI_API_KEY } });
			const host = {
				signal: new AbortController().signal,
				now: () => 1_000,
				commit: f.harness.commit.bind(f.harness),
			};
			const runtime = await requestGoogleFiles(model, { env }, host, context, setup.models);
			expect(runtime).toBeDefined();
			expect(getAuth).toHaveBeenCalledWith(model, { env, signal: host.signal });
		} finally {
			await f.harness.close(context);
		}
	});

	it.each([false, true] as const)(
		"commits Google Files denials inside persistentDeadline (renew=%s)",
		async (renewPersistentDeadline) => {
			const f = await fixture();
			const setup = chatSetup({
				api: "google-interactions",
				models: [{ id: "faux-1", input: ["text", "document"], inputLimits: { maxRequestBytes: 500 } }],
			});
			const model = setup.faux.getModel();
			model.baseUrl = google.baseUrl;
			vi.spyOn(setup.models, "getAuth").mockResolvedValue({ auth: { apiKey, baseUrl: google.baseUrl } });
			const doc = {
				type: "document",
				filename: "test.pdf",
				mimeType,
				data: btoa(`%PDF-1.7\n${"x".repeat(1500)}`),
			} as const;
			let calls = 0;
			let pinDuringRequest: (() => Promise<void>) | undefined;
			setup.faux.setResponses([
				async (_request, options) => {
					calls++;
					await pinDuringRequest?.();
					expect(options?.googleFiles?.invalidate("files/item-1", false)).toBe(true);
					return {
						...fauxAssistantMessage("deadline hit", { stopReason: "length" }),
						rawStopReason: "incomplete.reasoning_deadline_exceeded",
					};
				},
			]);
			vi.stubGlobal("fetch", f.fetch);
			const { harness, root } = await openChat(new MemoryStorage(), setup);
			let atomicRenewalAndDenial = false;
			const obs = harness.observeCommits({
				advance: (publication) => {
					let sawRenewal = false;
					let sawDenied = false;
					for (const change of publication.changes) {
						if (change.type !== "document" || change.kind !== "change") {
							continue;
						}
						if (change.record.kind === "pi.agent") {
							const pin = (change.value as { persistentReasoning?: { renewal?: unknown } }).persistentReasoning;
							if (pin?.renewal !== undefined) {
								sawRenewal = true;
							}
						}
						if (change.record.kind === "pi.google-files") {
							const entries = Object.values(
								(change.value as { entries?: Record<string, { state?: string }> }).entries ?? {},
							);
							if (entries.some((entry) => entry.state === "denied")) {
								sawDenied = true;
							}
						}
					}
					if (sawRenewal && sawDenied) {
						atomicRenewalAndDenial = true;
					}
				},
				end: () => {},
			});
			try {
				if (renewPersistentDeadline) {
					await root.commit(async (tx) => {
						(await tx.doc(AgentDoc, root.id)).renewPersistentDeadline = true;
					}, context);
					pinDuringRequest = async () => {
						await root.commit(async (tx) => {
							(await tx.doc(AgentDoc, root.id)).persistentReasoning = {
								provider: model.provider,
								model: model.id,
								thinkingLevel: "off",
								clock: "hosted",
								startedAt: 1_000,
							};
						}, context);
					};
				}
				harness.resume();
				const submission = await root.submit({ type: "input", content: [doc] }, context);
				const outcome = await submission.wait(context);
				const entries = Object.values((await harness.snapshot(GoogleFilesLedgerDoc, context))?.entries ?? {});
				expect(calls).toBe(1);
				expect(entries).toHaveLength(1);
				expect(entries[0]?.state).toBe("denied");
				const expected = renewPersistentDeadline
					? { atomicRenewalAndDenial: true, status: "unanswered" }
					: { atomicRenewalAndDenial: false, status: "unanswered", reason: "persistent_deadline" };
				expect({
					atomicRenewalAndDenial,
					status: outcome.status,
					...(renewPersistentDeadline || outcome.status !== "unanswered" ? {} : { reason: outcome.reason }),
				}).toEqual(expected);
			} finally {
				obs.detach();
				await harness.close(context);
				await f.harness.close(context);
			}
		},
	);

	it("persists Google Files denials when the request phase throws without abort", async () => {
		const f = await fixture();
		const setup = chatSetup({
			api: "google-interactions",
			models: [{ id: "faux-1", input: ["text", "document"], inputLimits: { maxRequestBytes: 500 } }],
		});
		const model = setup.faux.getModel();
		model.baseUrl = google.baseUrl;
		vi.spyOn(setup.models, "getAuth").mockResolvedValue({ auth: { apiKey, baseUrl: google.baseUrl } });
		vi.spyOn(setup.models, "streamSimple").mockImplementationOnce((_model, _transcript, options) => {
			expect(options?.googleFiles?.invalidate("files/item-1", false)).toBe(true);
			throw new Error("provider socket boom");
		});
		const doc = {
			type: "document",
			filename: "test.pdf",
			mimeType,
			data: btoa(`%PDF-1.7\n${"x".repeat(1500)}`),
		} as const;
		vi.stubGlobal("fetch", f.fetch);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		try {
			harness.resume();
			const submission = await root.submit({ type: "input", content: [doc] }, context);
			const outcome = await submission.wait(context);
			expect(outcome.status).toBe("unanswered");
			const entries = Object.values((await harness.snapshot(GoogleFilesLedgerDoc, context))?.entries ?? {});
			expect(entries).toHaveLength(1);
			expect(entries[0]?.state).toBe("denied");
		} finally {
			await harness.close(context);
			await f.harness.close(context);
		}
	});

	it("persists Google Files denials on the early !response steering return", async () => {
		class RejectKindStorage extends ControlledStorage {
			rejected = new Set<string>();
			async checkAdmission(writes: readonly StorageWrite[]): Promise<boolean> {
				return !writes.some((write) => write.type === "entry" && this.rejected.has(write.value.kind));
			}
		}
		const f = await fixture();
		const storage = new RejectKindStorage();
		const setup = chatSetup({
			api: "google-interactions",
			models: [{ id: "faux-1", input: ["text", "document"], inputLimits: { maxRequestBytes: 500 } }],
		});
		const model = setup.faux.getModel();
		model.baseUrl = google.baseUrl;
		vi.spyOn(setup.models, "getAuth").mockResolvedValue({ auth: { apiKey, baseUrl: google.baseUrl } });
		const doc = {
			type: "document",
			filename: "test.pdf",
			mimeType,
			data: btoa(`%PDF-1.7\n${"x".repeat(1500)}`),
		} as const;
		const started = Promise.withResolvers<StreamOptions | undefined>();
		const events = createAssistantMessageEventStream();
		vi.spyOn(setup.models, "streamSimple").mockImplementationOnce((_model, _transcript, options) => {
			started.resolve(options);
			return events;
		});
		setup.faux.setResponses([() => fauxAssistantMessage("recovered")]);
		vi.stubGlobal("fetch", f.fetch);
		const { harness, root } = await openChat(storage, setup);
		try {
			harness.resume();
			const original = await root.submit({ type: "input", content: [doc] }, context);
			const options = await started.promise;
			expect(options?.googleFiles?.invalidate("files/item-1", false)).toBe(true);
			const steered = await root.submit(
				{ type: "input", content: "too big", whenBusy: "steer", entry: { kind: "app.too-big" } },
				context,
			);
			let offered: Parameters<Parameters<NonNullable<StreamOptions["steering"]>["offer"]>[0]>[0] | undefined;
			const steering = options?.steering;
			if (!steering) {
				throw new Error("Expected live steering queue");
			}
			await steering.offer((input) => {
				offered = input;
				return true;
			});
			if (!offered) {
				throw new Error("Expected offered steering batch");
			}
			// Trigger a late admission refusal during accept() so streamResponse() returns undefined (`if (!response) return`).
			storage.rejected.add("app.too-big");
			events.push({
				type: "steered",
				message: fauxAssistantMessage("partial"),
				input: offered,
				partial: fauxAssistantMessage([]),
			});
			expect((await steered.wait(context)).status).toBe("unanswered");
			expect((await original.wait(context)).status).toBe("done");
			// Because the denial was committed on the early `!response` exit, the follow-up request uploaded a fresh file.
			expect(f.state.starts).toBe(2);
			const entries = Object.values((await harness.snapshot(GoogleFilesLedgerDoc, context))?.entries ?? {});
			expect(entries[0]?.uri).toBe(fileUri("files/item-2"));
			expect(entries[0]?.state).toBe("active");
		} finally {
			await harness.close(context);
			await f.harness.close(context);
		}
	});
});
