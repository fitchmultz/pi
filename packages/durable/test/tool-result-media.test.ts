import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage, fauxText, fauxToolCall, type InputContent } from "@earendil-works/pi-ai";
import {
	defineTool,
	InboxDoc,
	isStoredMedia,
	MemoryStorage,
	type Storage,
	type StorageWrite,
	ToolResultEntry,
} from "@earendil-works/pi-durable";
import { lit, obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it, vi } from "vitest";
import { durableObjectStorage } from "../../chord/test/sqlite/helpers.ts";
import { openDurableObjectSqliteStorage } from "../src/storage/sqlite/cloudflare.ts";
import { allEntries, chatSetup, openChat } from "./chat-support.ts";
import { addTool } from "./harness-support.ts";
import { context } from "./session-support.ts";
import { openStoreStorage } from "./store-storage-support.ts";
import { deferred } from "./task-support.ts";

const reply = fauxAssistantMessage([fauxText("done")]);
const call = fauxAssistantMessage([fauxToolCall("media", {}, { id: "read" })], { stopReason: "toolUse" });
function document(size: number) {
	const bytes = Buffer.alloc(size);
	bytes.write("%PDF-1.7\n");
	return {
		type: "document",
		mimeType: "application/pdf",
		filename: "result.pdf",
		data: bytes.toString("base64"),
	} as const;
}
async function run(storage: Storage, output: InputContent[], details?: string) {
	const setup = chatSetup({ models: [{ id: "faux-1", contextWindow: 1_000_000 }] });
	addTool(
		setup.registry,
		defineTool({
			name: "media",
			description: "Read attachments",
			parameters: obj({}),
			outputLimits: { maxBytes: 2 * 1024 * 1024 },
			execute: async () => ({ output, details }),
		}),
	);
	setup.faux.setResponses([call, reply]);
	const { root, harness } = await openChat(storage, setup);
	try {
		const settled = await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(settled.status).toBe("done");
		return (await allEntries(root)).find((entry) => ToolResultEntry.is(entry));
	} finally {
		await harness.close(context);
	}
}

describe("tool media commits", () => {
	it("settles a text-only tool without staging a task media release", async () => {
		const storage = new MemoryStorage();
		const commit = vi.spyOn(storage, "commit");
		const entry = await run(storage, [{ type: "text", text: "nothing attached" }]);
		if (entry?.byTaskId === undefined) {
			throw new Error("Expected a task-backed tool result");
		}
		const writes = commit.mock.calls.flatMap(([batches]) => batches.flat());
		expect(writes).not.toContainEqual({ type: "media.release", owner: `task:${entry.byTaskId}` });
	});
	it("keeps large text up to the tool's own limit when storage accepts it", async () => {
		const text = "x".repeat(1024 * 1024);
		const entry = await run(new MemoryStorage(), [{ type: "text", text }]);
		const message = entry?.model?.[0];
		if (message?.role !== "toolResult") {
			throw new Error("Expected a tool result");
		}
		const part = message.content[0];
		expect(part.type === "text" && part.text.length).toBe(text.length);
		expect(message.content).toEqual([{ type: "text", text }]);
	});
	it("bounds oversized text on Chord but keeps the portion that fits", async () => {
		const storage = await openStoreStorage(":memory:");
		const entry = await run(storage, [{ type: "text", text: "x".repeat(1024 * 1024) }]);
		expect(entry?.data.diagnostics).toMatchObject([{ code: "truncated" }]);
		expect(entry?.model?.[0]).toMatchObject({ role: "toolResult", isError: false });
		expect(JSON.stringify(entry).length).toBeLessThan(512 * 1024);
	});
	it("externalizes mixed tool attachments and preserves selection and size metadata", async () => {
		const png = Buffer.alloc(40000);
		png.set([137, 80, 78, 71, 13, 10, 26, 10]);
		png.writeUInt32BE(1024, 16);
		png.writeUInt32BE(768, 20);
		const wav = Buffer.alloc(40000);
		wav.write("RIFF1234WAVE");
		const video = Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0]);
		const result = await run(new MemoryStorage(), [
			{ type: "image", mimeType: "image/png", data: png.toString("base64") },
			{ type: "audio", mimeType: "audio/wav", durationSec: 2, data: wav.toString("base64") },
			{ type: "video", mimeType: "video/mp4", data: video.toString("base64"), options: { fps: 2 } },
			{ ...document(100), options: { startPage: 2 } },
		]);
		const message = result?.model?.[0];
		if (message?.role !== "toolResult") {
			throw new Error("Expected a tool result");
		}
		expect(message.content.filter(isStoredMedia)).toMatchObject([
			{ type: "image", width: 1024, height: 768 },
			{ type: "audio", durationSec: 2 },
			{ type: "video", options: { fps: 2 } },
			{ type: "document", options: { startPage: 2 } },
		]);
		expect(JSON.stringify(message)).not.toContain('"data"');
	});
	it("keeps large details unless the storage budget rejects the entry", async () => {
		const details = "x".repeat(3 * 1024 * 1024);
		const output = [{ type: "text" as const, text: "ok" }];
		const result = await run(new MemoryStorage(), output, details);
		const message = result?.model?.[0];
		if (message?.role !== "toolResult" || typeof message.details !== "string") {
			throw new Error("Expected the tool result and its details");
		}
		expect(message.details.length).toBe(details.length);
		expect(message.details).toBe(details);
		expect(message.content).toEqual(output);
		const limited = await run(await openStoreStorage(":memory:"), output, details);
		expect(limited?.model?.[0]).toMatchObject({ role: "toolResult", isError: true });
		expect(JSON.stringify(limited).length).toBeLessThan(1024);
	});
	it("keeps multi-megabyte tool attachments out of Durable Object SQLite bindings", async () => {
		const db = new DatabaseSync(":memory:");
		try {
			const host = durableObjectStorage(db);
			const execute = host.sql.exec.bind(host.sql);
			let largest = 0;
			vi.spyOn(host.sql, "exec").mockImplementation((sql, ...bindings) => {
				for (const value of bindings) {
					if (typeof value === "string") {
						largest = Math.max(largest, Buffer.byteLength(value));
					}
					if (value instanceof ArrayBuffer) {
						largest = Math.max(largest, value.byteLength);
					}
					if (largest > 2 ** 21) {
						throw new Error("string or blob too big: SQLITE_TOOBIG");
					}
				}
				return execute(sql, ...bindings);
			});
			const storage = await openDurableObjectSqliteStorage(host);
			const entry = await run(storage, [document(3 * 1024 * 1024)]);
			expect(entry?.model?.[0]?.content).toMatchObject([
				{ type: "document", size: 3 * 1024 * 1024, blobRef: expect.stringMatching(/^sha256-/) as unknown },
			]);
			expect(JSON.stringify(entry)).not.toContain('"data":"');
			expect(largest).toBe(256 * 1024);
		} finally {
			db.close();
		}
	});
	it("retries admission once with a bounded error without closing the session", async () => {
		class RefusingStorage extends MemoryStorage {
			results = 0;
			async checkAdmission(writes: readonly StorageWrite[]) {
				if (!writes.some((write) => write.type === "entry" && ToolResultEntry.is(write.value))) {
					return true;
				}
				return ++this.results > 1;
			}
		}
		const storage = new RefusingStorage();
		const entry = await run(storage, [document(1024)]);
		expect(storage.results).toBe(2);
		expect(entry?.model?.[0]).toMatchObject({
			isError: true,
			content: [{ type: "text", text: expect.stringContaining("storage limit") as unknown }],
		});
	});
	it("stores schema-declared nested media by reference while preserving a sibling data URL verbatim", async () => {
		const setup = chatSetup();
		const media = document(42001);
		const preview = { type: "image" as const, mimeType: "image/png", data: "data:image/png;base64,iVBORw0KGgo=" };
		const storage = new MemoryStorage();
		const commit = storage.commit.bind(storage);
		const writes: string[] = [];
		storage.commit = (batches, receive, ctx) => {
			writes.push(JSON.stringify(batches));
			return commit(batches, receive, ctx);
		};
		const load = vi.spyOn(storage.media, "read");
		let received: unknown;
		addTool(
			setup.registry,
			defineTool({
				name: "child",
				description: "Fetch document",
				parameters: obj({}),
				structuredOutputSchema: obj({
					file: obj({ type: lit("document"), filename: str(), mimeType: str(), data: str() }),
					preview: obj({ type: lit("image"), mimeType: str(), data: str() }),
				}),
				execute: async () => ({ output: [media], structuredOutput: { file: media, preview } }),
			}),
		);
		addTool(
			setup.registry,
			defineTool({
				name: "media",
				description: "Read nested document",
				parameters: obj({}),
				execute: async (_args, api, ctx) => {
					received = (await api.executeTool("child", {}, ctx)).structuredOutput;
					return {};
				},
			}),
		);
		setup.faux.setResponses([call, reply]);
		const { root, harness } = await openChat(storage, setup);
		try {
			expect((await (await root.submit({ type: "input", content: "go" }, context)).wait(context)).status).toBe(
				"done",
			);
			expect(received).toEqual({ file: media, preview });
			expect(writes.join("")).toContain(preview.data);
			expect(load).not.toHaveBeenCalled();
			expect(writes.join("")).toContain("sha256-");
			expect(writes.join("")).not.toContain(media.data);
		} finally {
			await harness.close(context);
		}
	});
	it("transfers queued claims to entries and releases withdrawn attachments", async () => {
		const setup = chatSetup();
		const storage = new MemoryStorage();
		const reached = deferred();
		const gate = deferred();
		setup.faux.setResponses([
			async () => {
				reached.resolve();
				await gate.promise;
				return reply;
			},
			reply,
		]);
		const { root, harness } = await openChat(storage, setup);
		try {
			await root.submit({ type: "input", content: "first" }, context);
			await reached.promise;
			const part = document(41000);
			const { ref } = await storage.media.put(Buffer.from(part.data, "base64"), part);
			const discarded = document(42000);
			const abandoned = await storage.media.put(Buffer.from(discarded.data, "base64"), discarded);
			const first = await root.submit({ type: "input", content: [part, discarded] }, context);
			const second = await root.submit({ type: "input", content: [part] }, context);
			expect(await storage.media.refCount(ref)).toBe(2);
			expect(await storage.media.refCount(abandoned.ref)).toBe(1);
			expect(JSON.stringify(await harness.snapshot(InboxDoc, root.id, context))).not.toContain(part.data);
			await first.abort(context);
			expect(await storage.media.refCount(ref)).toBe(1);
			expect(await storage.media.refCount(abandoned.ref)).toBe(0);
			expect(await storage.media.gc({ olderThanMs: 0 })).toBe(1);
			expect(await storage.media.stat(abandoned.ref)).toBeUndefined();
			gate.resolve();
			expect((await second.wait(context)).status).toBe("done");
			expect(await storage.media.refCount(ref)).toBe(1);
			// The only remaining owner must be the entry, not the drained inbox item.
			await storage.media.release(`inbox:${second.id}`);
			expect(await storage.media.refCount(ref)).toBe(1);
			expect(await storage.media.gc({ olderThanMs: 0 })).toBe(0);
		} finally {
			gate.resolve();
			await harness.close(context);
		}
	});

	it("does not claim media blobs under the parent task when nestedMedia conversion fails", async () => {
		const storage = new MemoryStorage();
		const commitSpy = vi.spyOn(storage, "commit");
		const setup = chatSetup({ models: [{ id: "faux-1", contextWindow: 1_000_000 }] });
		const validPng = Buffer.alloc(40_000);
		validPng.set([137, 80, 78, 71, 13, 10, 26, 10]);
		const validPart = { type: "image", mimeType: "image/png", data: validPng.toString("base64") } as const;
		const secondPng = Buffer.alloc(40_000);
		secondPng.set([137, 80, 78, 71, 13, 10, 26, 10]);
		secondPng[39_999] = 1;
		const secondPart = { type: "image", mimeType: "image/png", data: secondPng.toString("base64") } as const;
		let parentTaskId: number | undefined;
		let nestedOutcome: { isError: boolean; codes: string[] } | undefined;
		const originalPut = storage.media.put.bind(storage.media);
		let putCount = 0;
		vi.spyOn(storage.media, "put").mockImplementation(async (bytes, info) => {
			putCount++;
			if (putCount === 2) {
				throw new Error("blob write failed");
			}
			return originalPut(bytes, info);
		});
		addTool(
			setup.registry,
			defineTool({
				name: "child",
				description: "Returns two images, the second failing externalization",
				parameters: obj({}),
				structuredOutputSchema: obj({
					first: obj({ type: lit("image"), mimeType: str(), data: str() }),
					second: obj({ type: lit("image"), mimeType: str(), data: str() }),
				}),
				execute: async () => ({
					structuredOutput: { first: validPart, second: secondPart },
				}),
			}),
		);
		addTool(
			setup.registry,
			defineTool({
				name: "media",
				description: "Calls child",
				parameters: obj({}),
				execute: async (_args, api, ctx) => {
					parentTaskId = api.taskId;
					const result = await api.executeTool("child", {}, ctx);
					nestedOutcome = { isError: result.isError, codes: result.diagnostics.map((d) => d.code ?? "") };
					return {};
				},
			}),
		);
		setup.faux.setResponses([call, reply]);
		const { root, harness } = await openChat(storage, setup);
		try {
			expect((await (await root.submit({ type: "input", content: "go" }, context)).wait(context)).status).toBe(
				"done",
			);
			expect(nestedOutcome).toEqual({ isError: true, codes: ["invalid_media"] });
			if (parentTaskId === undefined) {
				throw new Error("Expected parent task ID");
			}
			const owner = `task:${parentTaskId}`;
			const parentClaims = commitSpy.mock.calls
				.flatMap(([batches]) => batches.flat())
				.filter((write) => write.type === "media.claim" && write.owner === owner);
			expect(parentClaims).toEqual([]);
		} finally {
			await harness.close(context);
		}
	});
});
