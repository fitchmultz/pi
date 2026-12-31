import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type ImageContent,
	type Message,
	type Model,
} from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
	defineTool,
	Harness,
	MemoryStorage,
	type Storage,
	type TaskId,
	ToolResultEntry,
	ToolTask,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { afterAll, describe, expect, it } from "vitest";
import {
	CODEMODE_BACKGROUND_TASK_NAME,
	CodemodeRunDoc,
	createCodemodeExtension,
	createCodemodeTool,
} from "../src/codemode/codemode.ts";
import { formatResult } from "../src/codemode/output.ts";
import { type ExecutionEnv, err, FileError } from "../src/env/index.ts";
import { NodeExecutionEnv } from "../src/env/node.ts";
import { completeWithMedia } from "../src/harness/request-media-budget.ts";
import { NestedCallDoc } from "../src/harness/tool.ts";
import { createNodePhotonImages } from "../src/images/node.ts";
import { isStoredMedia } from "../src/media/content.ts";
import { MEDIA_INLINE_MAX_BYTES, type MediaBlobRef } from "../src/media/contract.ts";
import { openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { createReadTool } from "../src/tools/read.ts";
import { allEntries, chatSetup, openChat } from "./chat-support.ts";
import { addHooks, addTool } from "./harness-support.ts";
import { initPhoton, noisyPng } from "./image-fixtures.ts";
import { context } from "./session-support.ts";
import { aborted, deferred, eventually } from "./task-support.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-durable-codemode-media-"));
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

const DONE = fauxAssistantMessage([fauxText("done")]);

function script(code: string): AssistantMessage {
	return fauxAssistantMessage([fauxToolCall("codemode", { code }, { id: "s1" })], { stopReason: "toolUse" });
}

function buildMp4(payloadBytes = 256): Uint8Array {
	const buf = new Uint8Array(24 + payloadBytes);
	const view = new DataView(buf.buffer);
	view.setUint32(0, 20, false);
	buf.set(new TextEncoder().encode("ftypisom"), 4);
	view.setUint32(12, 0x200, false);
	buf.set(new TextEncoder().encode("isom"), 16);
	buf.set(new TextEncoder().encode("mdat"), 20);
	return buf;
}

function buildPdf(label = "Codemode PDF"): Uint8Array {
	return new TextEncoder().encode(`%PDF-1.7\n% ${label}\n%%EOF\n`);
}

function buildWav(dataBytes: number, sampleRate = 8000): Uint8Array {
	const buf = new Uint8Array(44 + dataBytes);
	const view = new DataView(buf.buffer);
	buf.set(new TextEncoder().encode("RIFF"), 0);
	view.setUint32(4, 36 + dataBytes, true);
	buf.set(new TextEncoder().encode("WAVEfmt "), 8);
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	buf.set(new TextEncoder().encode("data"), 36);
	view.setUint32(40, dataBytes, true);
	return buf;
}

function makeCodemodeChat<T extends Storage = MemoryStorage>(storage: T) {
	const setup = chatSetup();
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
	addTool(setup.registry, createCodemodeTool({ sandbox }));
	addTool(setup.registry, createReadTool());
	return { setup, sandbox, storage };
}

function lastToolResult(entries: Awaited<ReturnType<typeof allEntries>>) {
	const resultEntries = entries.filter((entry) => entry.kind === ToolResultEntry.kind);
	const last = resultEntries.at(-1);
	const message = last?.model?.[0];
	if (message?.role !== "toolResult") {
		throw new Error("expected toolResult message");
	}
	return message;
}

function detailAttachments(details: unknown): readonly { type: string }[] {
	if (typeof details !== "object" || details === null || !("attachments" in details)) {
		throw new Error("expected object details");
	}
	const attachments = details.attachments;
	if (!Array.isArray(attachments)) {
		throw new Error("expected details.attachments array");
	}
	return attachments.map((item: unknown) => {
		if (typeof item !== "object" || item === null || !("type" in item) || typeof item.type !== "string") {
			throw new Error("expected attachment summary");
		}
		return { type: item.type };
	});
}

function matchPath(text: string, key: string): string {
	const match = new RegExp(`"${key}":"([^"]+)"`).exec(text);
	const path = match?.[1];
	if (path === undefined) {
		throw new Error(`Expected ${key} in output`);
	}
	return path;
}

describe("codemode multimodal handles and media output", () => {
	it("delivers background attachments as durable refs and releases the nested tool's claims", async () => {
		const setup = chatSetup();
		const storage = new MemoryStorage();
		const sandbox = new CodemodeSandbox();
		setup.registry.install(createCodemodeExtension({ sandbox, models: false }));
		addTool(setup.registry, createReadTool());
		writeFileSync(join(dir, "background.mp4"), buildMp4());
		const pdf = Buffer.from(buildPdf()).toString("base64");
		const audio = Buffer.from(buildWav(48 * 1024)).toString("base64");
		addTool(
			setup.registry,
			defineTool({
				name: "recording",
				description: "Returns inline audio in a structured result",
				parameters: obj({}),
				structuredOutputSchema: obj({ type: str(), mimeType: str(), data: str() }),
				async execute() {
					return { output: [], structuredOutput: { type: "audio", mimeType: "audio/wav", data: audio } };
				},
			}),
		);
		setup.faux.setResponses([
			script(`// @options: {"background": true}
				const clip = await tools.read({ path: "background.mp4" });
				const recording = await tools.recording({});
				const sound = await saveOutput("background.wav", recording.data, recording.mimeType);
				const doc = await saveOutput({ data: "${pdf}", mimeType: "application/pdf", filename: "background.pdf" });
				await show(Promise.resolve(clip), Promise.resolve(doc));
				return sound;`),
			DONE,
			DONE,
		]);
		const { harness, root } = await openChat(storage, setup, { env: () => new NodeExecutionEnv({ cwd: dir }) });
		try {
			await (await root.submit({ type: "input", content: "inspect in background" }, context)).wait(context);
			const background = (await harness.inspect(context)).tasks.find(
				(t) => t.record.kind === CODEMODE_BACKGROUND_TASK_NAME,
			);
			if (background === undefined) {
				throw new Error("Missing background task");
			}
			const task = await harness.waitForTask(background.record.id, context);
			expect(task.state.outcome).toMatchObject({ status: "completed", result: { ok: true } });
			await harness.waitForIdle(context);
			const content = (await allEntries(root)).findLast((entry) => entry.kind === "pi.user")?.model?.[0];
			if (content?.role !== "user" || typeof content.content === "string") {
				throw new Error("Missing completion");
			}
			const stored = content.content.filter(isStoredMedia);
			expect(stored.map((part) => part.type)).toEqual(["video", "document", "audio"]);
			for (const part of stored) {
				expect(await storage.media.refCount(part.blobRef)).toBe(1);
			}
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("resolves image(await tools.read(...)) through the run's attachment for a large PNG", async () => {
		initPhoton();
		const png = noisyPng(128, 128);
		expect(png.byteLength).toBeGreaterThan(MEDIA_INLINE_MAX_BYTES);
		writeFileSync(join(dir, "large.png"), png);
		const { setup, sandbox, storage } = makeCodemodeChat(new MemoryStorage());
		const { harness, root } = await openChat(storage, setup, { env: () => new NodeExecutionEnv({ cwd: dir }) });
		try {
			setup.faux.setResponses([script('image(await tools.read({ path: "large.png" }));'), DONE]);
			await (await root.submit({ type: "input", content: "show image" }, context)).wait(context);
			const message = lastToolResult(await allEntries(root, context));
			expect(message.isError).toBe(false);
			expect(detailAttachments(message.details)).toEqual([{ type: "image" }]);
			const picture = message.content.find((part) => part.type === "image");
			if (!picture || !isStoredMedia(picture)) {
				throw new Error("expected deferred image");
			}
			expect(await storage.media.read(picture.blobRef)).toEqual(png);
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("shows handle-backed audio from a read as a playable result, not JSON", async () => {
		const { setup, sandbox, storage } = makeCodemodeChat(new MemoryStorage());
		const wav = buildWav(512);
		writeFileSync(join(dir, "clip.wav"), wav);
		const { harness, root } = await openChat(storage, setup, { env: () => new NodeExecutionEnv({ cwd: dir }) });
		try {
			setup.faux.setResponses([script(`await show(tools.read({ path: "clip.wav" }))`), DONE]);
			await (await root.submit({ type: "input", content: "play clip" }, context)).wait(context);
			const { content } = lastToolResult(await allEntries(root, context));
			const audio = content.find((part) => part.type === "audio");
			if (!audio || !isStoredMedia(audio)) {
				throw new Error("expected deferred audio from show");
			}
			expect(await storage.media.read(audio.blobRef)).toEqual(wav);
			expect(
				content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join(""),
			).not.toContain("att_");
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("issues opaque handles for video, document, and large audio without raw base64 or hardcoded unavailable text", async () => {
		const mp4 = buildMp4(512);
		const pdf = buildPdf("Annual Report");
		const largeWav = buildWav(48 * 1024);
		writeFileSync(join(dir, "clip.mp4"), mp4);
		writeFileSync(join(dir, "report.pdf"), pdf);
		writeFileSync(join(dir, "speech.wav"), largeWav);

		const { setup, sandbox, storage } = makeCodemodeChat(new MemoryStorage());
		const { harness, root } = await openChat(storage, setup, { env: () => new NodeExecutionEnv({ cwd: dir }) });
		try {
			setup.faux.setResponses([
				script(`
					const v = await tools.read({ path: "clip.mp4", video: { fps: 2 } });
					const d = await tools.read({ path: "report.pdf", offset: 1, limit: 2 });
					const a = await tools.read({ path: "speech.wav" });
					// Script receives opaque handles, never raw blobRef or base64 data.
					text(JSON.stringify({
						vHasHandle: typeof v.handle === "string" && v.handle.startsWith("att_"),
						vNoBlobRef: v.blobRef === undefined && v.data === undefined,
						dHasHandle: typeof d.handle === "string" && d.handle.startsWith("att_"),
						dNoBlobRef: d.blobRef === undefined && d.data === undefined,
						aHasHandle: typeof a.handle === "string" && a.handle.startsWith("att_"),
						aNoData: a.data === undefined && a.blobRef === undefined,
					}));
					await show(Promise.resolve(v), Promise.resolve(d));
					return a;
				`),
				DONE,
			]);
			await (await root.submit({ type: "input", content: "inspect media" }, context)).wait(context);

			const entries = await allEntries(root, context);
			const message = lastToolResult(entries);
			const content = message.content;
			const texts = content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");

			expect(texts).not.toContain("[Video unavailable]");
			expect(texts).not.toContain("[Document unavailable]");
			expect(texts).toContain('"vHasHandle":true');
			expect(texts).toContain('"vNoBlobRef":true');
			expect(texts).toContain('"dHasHandle":true');
			expect(texts).toContain('"dNoBlobRef":true');
			expect(texts).toContain('"aHasHandle":true');
			expect(texts).toContain('"aNoData":true');

			const videoPart = content.find((part) => part.type === "video");
			const docPart = content.find((part) => part.type === "document");
			const audioPart = content.find((part) => part.type === "audio");
			expect(videoPart !== undefined && isStoredMedia(videoPart)).toBe(true);
			expect(docPart !== undefined && isStoredMedia(docPart)).toBe(true);
			expect(audioPart !== undefined && isStoredMedia(audioPart)).toBe(true);
			if (videoPart === undefined || !isStoredMedia(videoPart)) {
				throw new Error("expected video");
			}
			if (docPart === undefined || !isStoredMedia(docPart)) {
				throw new Error("expected document");
			}
			if (audioPart === undefined || !isStoredMedia(audioPart)) {
				throw new Error("expected audio");
			}

			expect(videoPart.options).toEqual({ fps: 2 });
			expect(videoPart.filename).toBe("clip.mp4");
			expect(docPart.options).toEqual({ startPage: 1, endPage: 2 });
			expect(audioPart.filename).toBe("speech.wav");
			expect(audioPart.size).toBe(largeWav.byteLength);

			const attachments = detailAttachments(message.details);
			expect(attachments).toHaveLength(3);
			expect(attachments.map((a) => a.type)).toEqual(["video", "document", "audio"]);

			const serializedMessage = JSON.stringify(message);
			expect(serializedMessage).not.toContain(Buffer.from(largeWav).toString("base64").slice(0, 64));
			expect(serializedMessage).not.toContain(Buffer.from(mp4).toString("base64"));
			expect(serializedMessage).not.toContain(Buffer.from(pdf).toString("base64"));
			expect(await storage.media.read(videoPart.blobRef)).toEqual(mp4);
			expect(await storage.media.read(docPart.blobRef)).toEqual(pdf);
			expect(await storage.media.read(audioPart.blobRef)).toEqual(largeWav);
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("describes and reopens a saved PDF by its run handle, without exposing the blob reference", async () => {
		const { setup, sandbox, storage } = makeCodemodeChat(new MemoryStorage());
		let reads = 0;
		addHooks(setup.registry, ToolTask, {
			beforeTool: (call) => {
				if (call.name === "read") {
					reads++;
				}
				return {};
			},
		});
		const { harness, root } = await openChat(storage, setup);
		try {
			setup.faux.setResponses([
				script(`
					const saved = await saveOutput("report.pdf", ${JSON.stringify(Buffer.from(buildPdf("Pages")).toString("base64"))}, "application/pdf");
					const page = await tools.read({ blobRef: saved.handle, offset: 2, limit: 1 });
					text(await describeTool("read"));
					text(JSON.stringify(page));
					store("report", saved.handle);
					return page;
				`),
				DONE,
			]);
			await (await root.submit({ type: "input", content: "read the saved PDF" }, context)).wait(context);
			const message = lastToolResult(await allEntries(root, context));
			const text = message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			expect(text).toContain('"handle":"att_');
			expect(text).toContain("handle: string");
			expect(text).not.toContain("sha256:");
			expect(text).not.toContain('"blobRef":');
			expect(message.content.find((part) => part.type === "document")).toMatchObject({
				filename: "report.pdf",
				options: { startPage: 2, endPage: 2 },
			});
			setup.faux.setResponses([script(`return await tools.read({ blobRef: load("report") });`), DONE]);
			await (await root.submit({ type: "input", content: "try the old handle" }, context)).wait(context);
			const next = lastToolResult(await allEntries(root, context));
			expect(next.content.some((part) => part.type === "text" && part.text.includes("this run"))).toBe(true);
			expect(next.content.some((part) => part.type === "document")).toBe(false);
			const document = message.content.find((part) => part.type === "document");
			if (!document || !isStoredMedia(document)) {
				throw new Error("expected the saved PDF");
			}
			setup.faux.setResponses([script(`return await tools.read({ blobRef: "${document.blobRef}" });`), DONE]);
			await (await root.submit({ type: "input", content: "try the underlying storage reference" }, context)).wait(
				context,
			);
			const raw = lastToolResult(await allEntries(root, context));
			expect(raw.content.some((part) => part.type === "text" && part.text.includes("this run"))).toBe(true);
			expect(raw.content.some((part) => part.type === "document")).toBe(false);
			expect(reads).toBe(1);
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("resumes an already admitted read by its run handle after a crash", async () => {
		const mp4 = buildMp4(300);
		writeFileSync(join(dir, "recover.mp4"), mp4);
		const dbPath = join(dir, "recover.sqlite");
		const firstStorage = await openNodeSqliteStorage(dbPath);
		const { setup, sandbox } = makeCodemodeChat(firstStorage);

		const gate = { block: true, reached: deferred() };
		addHooks(setup.registry, ToolTask, {
			beforeTool: (call, _api, callContext) => {
				if (gate.block && call.name === "read" && Object.hasOwn(call.arguments, "blobRef")) {
					gate.reached.resolve();
					const signal = callContext.abortSignal;
					if (!signal) {
						throw new Error("expected abort signal");
					}
					return aborted(signal);
				}
				return {};
			},
		});

		const first = await openChat(firstStorage, setup, { env: () => new NodeExecutionEnv({ cwd: dir }) });
		let codemodeTaskId: TaskId | undefined;
		try {
			setup.faux.setResponses([
				script(`
					const v = await tools.read({ path: "recover.mp4" });
					return await tools.read({ blobRef: v.handle, video: { fps: 2 } });
				`),
				DONE,
			]);
			await first.root.submit({ type: "input", content: "start" }, context);
			await gate.reached.promise;

			await eventually(async () => {
				const inspected = await first.harness.inspect(context);
				const toolTask = inspected.tasks.find((t) => t.record.kind === ToolTask.definition.name);
				if (toolTask === undefined) {
					return false;
				}
				codemodeTaskId = toolTask.record.id;
				const run = await first.harness.snapshot(CodemodeRunDoc, toolTask.record.id, context);
				return run !== undefined && Object.keys(run.attachments ?? {}).length === 1;
			});

			if (codemodeTaskId === undefined) {
				throw new Error("expected codemode task id");
			}
			const nested = await first.harness.snapshot(NestedCallDoc, codemodeTaskId, "c2", context);
			expect(nested?.taskId).toBeDefined();
			expect(JSON.stringify(nested)).not.toContain(Buffer.from(mp4).toString("base64"));

			await first.harness.close(context);
			gate.block = false;

			const secondStorage = await openNodeSqliteStorage(dbPath);
			const second = await openChat(secondStorage, setup, { env: () => new NodeExecutionEnv({ cwd: dir }) });
			try {
				await second.root.waitForIdle(context);
				const message = lastToolResult(await allEntries(second.root, context));
				expect(
					message.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join(""),
				).not.toContain("sha256-");
				const videoPart = message.content.find((part) => part.type === "video");
				expect(videoPart !== undefined && isStoredMedia(videoPart)).toBe(true);
				if (videoPart === undefined || !isStoredMedia(videoPart)) {
					throw new Error("expected recovered deferred video");
				}
				expect(await secondStorage.media.read(videoPart.blobRef)).toEqual(mp4);
				expect(videoPart.options).toMatchObject({ fps: 2 });
			} finally {
				await second.harness.close(context);
			}
		} finally {
			await sandbox.close();
		}
	});

	it("migrates v1 CodemodeRunDoc records with an empty attachments map", () => {
		const migrated = CodemodeRunDoc.definition.migrate?.({ outputDir: "/tmp/old" }, 1);
		expect(migrated).toEqual({ outputDir: "/tmp/old", attachments: {} });
	});

	it("supports saveOutput for binary media and non-media text/JSON files, rejecting contradicted MIME", async () => {
		const pdf = buildPdf("Generated Report");
		const pdfB64 = Buffer.from(pdf).toString("base64");
		const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";

		const { setup, sandbox, storage } = makeCodemodeChat(new MemoryStorage());
		const { harness, root } = await openChat(storage, setup, { env: () => new NodeExecutionEnv({ cwd: dir }) });
		try {
			setup.faux.setResponses([
				script(`
					const saved = await saveOutput({
						filename: "generated.pdf",
						data: ${JSON.stringify(pdfB64)},
						encoding: "base64",
						mimeType: "application/pdf",
					});
					const savedText = await saveOutput({
						path: "nested/summary.txt",
						data: "hello plain text",
						mimeType: "text/plain",
					});
					const savedJson = await saveOutput({
						filename: "data.json",
						data: JSON.stringify({ ok: true }),
						mimeType: "application/json",
					});
					let mismatchError = "";
					try {
						await saveOutput({
							filename: "fake.wav",
							data: ${JSON.stringify(pngB64)},
							encoding: "base64",
							mimeType: "audio/wav",
						});
					} catch (error) {
						mismatchError = error.message;
					}
					let pdfAsTextError = "";
					try {
						await saveOutput({
							filename: "sneaky.txt",
							data: ${JSON.stringify(pdfB64)},
							encoding: "base64",
							mimeType: "text/plain",
						});
					} catch (error) {
						pdfAsTextError = error.message;
					}
					text(JSON.stringify({
						handle: saved.handle,
						path: saved.path,
						textPath: savedText.path,
						jsonPath: savedJson.path,
						mismatchError,
						pdfAsTextError,
					}));
					return saved;
				`),
				DONE,
			]);
			await (await root.submit({ type: "input", content: "save pdf and files" }, context)).wait(context);

			const message = lastToolResult(await allEntries(root, context));
			const content = message.content;
			const text = content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			expect(text).toContain("declared audio/wav, detected image/png");
			expect(text).toContain("declared text/plain, detected application/pdf");

			const docPart = content.find((part) => part.type === "document");
			expect(docPart !== undefined && isStoredMedia(docPart)).toBe(true);
			if (docPart === undefined || !isStoredMedia(docPart)) {
				throw new Error("expected document");
			}
			expect(docPart.filename).toBe("generated.pdf");
			expect(await storage.media.read(docPart.blobRef)).toEqual(pdf);

			expect(readFileSync(matchPath(text, "path"))).toEqual(Buffer.from(pdf));
			expect(matchPath(text, "textPath")).toBe(join(dirname(matchPath(text, "path")), "summary.txt"));
			expect(readFileSync(matchPath(text, "textPath"), "utf8")).toBe("hello plain text");
			expect(readFileSync(matchPath(text, "jsonPath"), "utf8")).toBe('{"ok":true}');
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("claims large inline audio at script completion, before afterTool can collect it", async () => {
		const { setup, sandbox, storage } = makeCodemodeChat(new MemoryStorage());
		const wav = buildWav(MEDIA_INLINE_MAX_BYTES);
		let collected: number | undefined;
		addHooks(setup.registry, ToolTask, {
			afterTool: async (_call, result) => {
				collected = await storage.media.gc({ olderThanMs: 0 });
				return result;
			},
		});
		const { harness, root } = await openChat(storage, setup);
		try {
			setup.faux.setResponses([
				script(`return { type: "audio", mimeType: "audio/wav", data: "${Buffer.from(wav).toString("base64")}" }`),
				DONE,
			]);
			await (await root.submit({ type: "input", content: "return audio" }, context)).wait(context);
			expect(collected).toBe(0);
			const audio = lastToolResult(await allEntries(root, context)).content.find((part) => part.type === "audio");
			if (!audio || !isStoredMedia(audio)) {
				throw new Error("expected returned audio");
			}
			expect(await storage.media.refCount(audio.blobRef)).toBe(1);
			expect(await storage.media.read(audio.blobRef)).toEqual(wav);
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("keeps a returned saveOutput claimed between script completion and transcript placement", async () => {
		const { setup, sandbox, storage } = makeCodemodeChat(new MemoryStorage());
		const pdf = buildPdf("In transit");
		let collected: number | undefined;
		addHooks(setup.registry, ToolTask, {
			afterTool: async (_call, result) => {
				collected = await storage.media.gc({ olderThanMs: 0 });
				return result;
			},
		});
		const { harness, root } = await openChat(storage, setup);
		try {
			setup.faux.setResponses([
				script(
					`return await saveOutput("report.pdf", "${Buffer.from(pdf).toString("base64")}", "application/pdf");`,
				),
				DONE,
			]);
			await (await root.submit({ type: "input", content: "return PDF" }, context)).wait(context);
			expect(collected).toBe(0);
			const part = lastToolResult(await allEntries(root, context)).content.find(
				(block) => block.type === "document",
			);
			if (!part || !isStoredMedia(part)) {
				throw new Error("expected the returned PDF");
			}
			expect(await storage.media.refCount(part.blobRef)).toBe(1);
			expect(await storage.media.read(part.blobRef)).toEqual(pdf);
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("claims saveOutput blobs while a script is live/parked so GC cannot delete them, and releases claims on settlement", async () => {
		const keptPdf = buildPdf("Kept Across GC");
		const unusedPdf = buildPdf("Unused Temp");
		const keptB64 = Buffer.from(keptPdf).toString("base64");
		const unusedB64 = Buffer.from(unusedPdf).toString("base64");
		const storage = new MemoryStorage();
		const { setup, sandbox } = makeCodemodeChat(storage);

		const releaseHold = deferred();
		const reachedHold = deferred();
		addTool(
			setup.registry,
			defineTool({
				name: "pause_script",
				description: "blocks until released",
				parameters: obj({}),
				replay: "safe",
				async execute() {
					reachedHold.resolve();
					await releaseHold.promise;
					return { output: [{ type: "text", text: "continued" }] };
				},
			}),
		);

		const { harness, root } = await openChat(storage, setup, { env: () => new NodeExecutionEnv({ cwd: dir }) });
		try {
			setup.faux.setResponses([
				script(`
					const kept = await saveOutput({
						filename: "kept.pdf",
						data: ${JSON.stringify(keptB64)},
						encoding: "base64",
						mimeType: "application/pdf",
					});
					await saveOutput({
						filename: "unused.pdf",
						data: ${JSON.stringify(unusedB64)},
						encoding: "base64",
						mimeType: "application/pdf",
					});
					await tools.pause_script({});
					return kept;
				`),
				DONE,
			]);
			const submitted = await root.submit({ type: "input", content: "gc test" }, context);
			await reachedHold.promise;

			// Both blobs are claimed by the live codemode run, so aggressive GC deletes nothing.
			const inspected = await harness.inspect(context);
			const toolTask = inspected.tasks.find((t) => t.record.kind === ToolTask.definition.name);
			if (toolTask === undefined) {
				throw new Error("expected running codemode task");
			}
			const run = await harness.snapshot(CodemodeRunDoc, toolTask.record.id, context);
			const records = Object.values(run?.attachments ?? {});
			expect(records).toHaveLength(2);
			expect(await storage.media.gc({ olderThanMs: 0 })).toBe(0);
			for (const rec of records) {
				expect(await storage.media.refCount(rec.blobRef)).toBeGreaterThanOrEqual(1);
			}

			releaseHold.resolve();
			await submitted.wait(context);

			const message = lastToolResult(await allEntries(root, context));
			const docPart = message.content.find((part) => part.type === "document");
			if (docPart === undefined || !isStoredMedia(docPart)) {
				throw new Error("expected kept document attachment");
			}
			const unusedRecord = records.find((rec) => rec.blobRef !== docPart.blobRef);
			if (unusedRecord === undefined) {
				throw new Error("expected unused blob record");
			}
			// After settlement: returned blob is claimed by the transcript entry; unreturned blob's claim is released and GC-able.
			expect(await storage.media.refCount(docPart.blobRef)).toBe(1);
			expect(await storage.media.refCount(unusedRecord.blobRef)).toBe(0);
			expect(await storage.media.gc({ olderThanMs: 0 })).toBe(1);
			expect(await storage.media.read(docPart.blobRef)).toEqual(keptPdf);
			expect(await storage.media.read(unusedRecord.blobRef)).toBeUndefined();
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("surfaces env write failures in saveOutput for media files instead of silently dropping path", async () => {
		const pdf = buildPdf("Write Failure Test");
		const pdfB64 = Buffer.from(pdf).toString("base64");
		const baseEnv = new NodeExecutionEnv({ cwd: dir });
		const failingEnv: ExecutionEnv = {
			os: baseEnv.os,
			arch: baseEnv.arch,
			get id() {
				return baseEnv.id;
			},
			get cwd() {
				return baseEnv.cwd;
			},
			set cwd(value: string) {
				baseEnv.cwd = value;
			},
			absolutePath: (p, c) => baseEnv.absolutePath(p, c),
			joinPath: (parts, c) => baseEnv.joinPath(parts, c),
			readTextFile: (p, c) => baseEnv.readTextFile(p, c),
			openTextLineReader: (p, c) => baseEnv.openTextLineReader(p, c),
			readTextLines: (p, o, c) => baseEnv.readTextLines(p, o, c),
			readBinaryFile: (p, c) => baseEnv.readBinaryFile(p, c),
			openBinaryReader: (p, o, c) => baseEnv.openBinaryReader(p, o, c),
			writeFile: async (p) => err(new FileError("permission_denied", "disk full", p)),
			appendFile: (p, d, c) => baseEnv.appendFile(p, d, c),
			truncateFile: (p, s, c) => baseEnv.truncateFile(p, s, c),
			flushFile: (p, c) => baseEnv.flushFile(p, c),
			flushDir: (p, c) => baseEnv.flushDir(p, c),
			renameFile: (s, d, c) => baseEnv.renameFile(s, d, c),
			fileInfo: (p, c) => baseEnv.fileInfo(p, c),
			listDir: (p, c) => baseEnv.listDir(p, c),
			openDirReader: (p, c) => baseEnv.openDirReader(p, c),
			watch: (t, cb, c) => baseEnv.watch(t, cb, c),
			canonicalPath: (p, c) => baseEnv.canonicalPath(p, c),
			exists: (p, c) => baseEnv.exists(p, c),
			createDir: (p, o, c) => baseEnv.createDir(p, o, c),
			remove: (p, o, c) => baseEnv.remove(p, o, c),
			createTempDir: (p, c) => baseEnv.createTempDir(p, c),
			createTempFile: (o, c) => baseEnv.createTempFile(o, c),
			cleanup: (c) => baseEnv.cleanup(c),
			exec: (cmd, o, c) => baseEnv.exec(cmd, o, c),
		};

		const { setup, sandbox, storage } = makeCodemodeChat(new MemoryStorage());
		const { harness, root } = await openChat(storage, setup, { env: () => failingEnv });
		try {
			setup.faux.setResponses([
				script(`
					let writeErr = "";
					try {
						await saveOutput({
							filename: "report.pdf",
							data: ${JSON.stringify(pdfB64)},
							encoding: "base64",
							mimeType: "application/pdf",
						});
					} catch (error) {
						writeErr = error.message;
					}
					return { writeErr };
				`),
				DONE,
			]);
			await (await root.submit({ type: "input", content: "fail media write" }, context)).wait(context);
			const message = lastToolResult(await allEntries(root, context));
			const text = message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			expect(text).toContain("saveOutput could not write report.pdf: disk full");
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("allows media saveOutput with filename metadata when no env is configured, but fails on explicit path or non-media output", async () => {
		const pdf = buildPdf("No Env Test");
		const pdfB64 = Buffer.from(pdf).toString("base64");
		const { setup, sandbox, storage } = makeCodemodeChat(new MemoryStorage());
		const { harness, root } = await openChat(storage, setup);
		try {
			setup.faux.setResponses([
				script(`
					const mediaWithFilename = await saveOutput({
						filename: "report.pdf",
						data: ${JSON.stringify(pdfB64)},
						encoding: "base64",
						mimeType: "application/pdf",
					});
					let pathErr = "";
					try {
						await saveOutput({
							path: "nested/out.pdf",
							data: ${JSON.stringify(pdfB64)},
							encoding: "base64",
							mimeType: "application/pdf",
						});
					} catch (error) {
						pathErr = error.message;
					}
					let nonMediaErr = "";
					try {
						await saveOutput({
							filename: "notes.txt",
							data: "plain text",
							encoding: "utf8",
						});
					} catch (error) {
						nonMediaErr = error.message;
					}
					text(JSON.stringify({
						hasHandle: typeof mediaWithFilename.handle === "string",
						filename: mediaWithFilename.filename,
						path: mediaWithFilename.path ?? null,
						pathErr,
						nonMediaErr,
					}));
					return mediaWithFilename;
				`),
				DONE,
			]);
			await (await root.submit({ type: "input", content: "no env saveOutput" }, context)).wait(context);
			const message = lastToolResult(await allEntries(root, context));
			const text = message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			expect(text).toContain('"hasHandle":true');
			expect(text).toContain('"filename":"report.pdf"');
			expect(text).toContain('"path":null');
			expect(text).toContain("saveOutput could not write out.pdf: no execution environment is configured");
			expect(text).toContain("saveOutput could not write notes.txt:");
			const docPart = message.content.find((part) => part.type === "document");
			if (docPart === undefined || !isStoredMedia(docPart)) {
				throw new Error("expected stored document attachment");
			}
			expect(docPart.filename).toBe("report.pdf");
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("preserves extra metadata like path on direct handle return and recursively projects nested StoredMedia fields", async () => {
		const pdf = buildPdf("Direct Return");
		const pdfB64 = Buffer.from(pdf).toString("base64");
		const wav = buildWav(48 * 1024);

		const { setup, sandbox, storage } = makeCodemodeChat(new MemoryStorage());
		const storedWav = await storage.media.put(wav, { mimeType: "audio/wav", filename: "nested.wav" });
		const storedThumb = await storage.media.put(pdf, { mimeType: "application/pdf", filename: "thumb.pdf" });
		addTool(
			setup.registry,
			defineTool({
				name: "nested_media",
				description: "returns StoredMedia under an arbitrary nested field and inside StoredMedia extra fields",
				parameters: obj({}),
				structuredOutputSchema: obj({}, { open: true }),
				async execute() {
					return {
						output: [{ type: "text", text: "ok" }],
						structuredOutput: {
							recording: {
								type: "audio",
								blobRef: storedWav.ref,
								sha256: storedWav.sha256,
								size: storedWav.size,
								mimeType: storedWav.mimeType,
								filename: "nested.wav",
								transcriptDoc: {
									type: "document",
									blobRef: storedThumb.ref,
									sha256: storedThumb.sha256,
									size: storedThumb.size,
									mimeType: storedThumb.mimeType,
									filename: "thumb.pdf",
								},
							},
						},
					};
				},
			}),
		);

		const { harness, root } = await openChat(storage, setup, { env: () => new NodeExecutionEnv({ cwd: dir }) });
		try {
			setup.faux.setResponses([
				script(`
					const nested = await tools.nested_media({});
					text(JSON.stringify({
						recHasHandle: typeof nested.recording.handle === "string" && nested.recording.handle.startsWith("att_"),
						recNoBlobRef: nested.recording.blobRef === undefined && nested.recording.sha256 === undefined,
						subHasHandle: typeof nested.recording.transcriptDoc.handle === "string" && nested.recording.transcriptDoc.handle.startsWith("att_"),
						subNoBlobRef: nested.recording.transcriptDoc.blobRef === undefined && nested.recording.transcriptDoc.sha256 === undefined,
					}));
					return await saveOutput({
						filename: "direct.pdf",
						data: ${JSON.stringify(pdfB64)},
						encoding: "base64",
						mimeType: "application/pdf",
					});
				`),
				DONE,
			]);
			await (
				await root.submit({ type: "input", content: "check direct return and nested projection" }, context)
			).wait(context);

			const message = lastToolResult(await allEntries(root, context));
			const content = message.content;
			const text = content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			expect(text).toContain('"recHasHandle":true');
			expect(text).toContain('"recNoBlobRef":true');
			expect(text).toContain('"subHasHandle":true');
			expect(text).toContain('"subNoBlobRef":true');
			expect(text).toContain('"path":');
			expect(text).toContain("direct.pdf");
			const docPart = content.find((part) => part.type === "document");
			expect(docPart !== undefined && isStoredMedia(docPart)).toBe(true);
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("produces deterministic placeholders for unknown handles, missing/corrupt blobs, and validates audio MIME", async () => {
		const storage = new MemoryStorage();
		const pdf = buildPdf("Blob Check");
		const stored = await storage.media.put(pdf, { mimeType: "application/pdf", filename: "check.pdf" });
		const missingRef: MediaBlobRef = `sha256-${"f".repeat(64)}`;

		const write = async () => ({ kind: "failed" as const, error: "disabled" });
		const baseOptions = {
			generatedImages: 0,
			wallMs: 10,
			maxOutputTokens: 6000,
			calls: [],
			limits: { maxBytes: 1024 * 1024, maxLines: 10_000 },
			write,
			blobs: storage.media,
			attachments: {
				att_valid: {
					blobRef: stored.ref,
					sha256: stored.sha256,
					kind: "document" as const,
					mimeType: stored.mimeType,
					size: stored.size,
					filename: "check.pdf",
				},
				att_missing: {
					blobRef: missingRef,
					sha256: "f".repeat(64),
					kind: "video" as const,
					mimeType: "video/mp4",
					size: 128,
				},
			},
		};

		const unknownAndMissing = await formatResult(
			{
				ok: true,
				value: undefined,
				output: [
					{ type: "video", handle: "att_forged" },
					{ type: "document", handle: "att_unknown" },
					{ type: "video", handle: "att_missing" },
					{ type: "document", handle: "att_valid" },
				],
				calls: [],
				storeWrites: { set: {}, delete: [] },
			},
			baseOptions,
		);
		const joined = unknownAndMissing.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		expect(joined).toContain("[Video unavailable: missing attachment att_forged]");
		expect(joined).toContain("[Document unavailable: missing attachment att_unknown]");
		expect(joined).toContain(`[Video unavailable: missing blob ${missingRef}]`);
		const resolvedDoc = unknownAndMissing.content.find((part) => part.type === "document");
		expect(resolvedDoc !== undefined && isStoredMedia(resolvedDoc)).toBe(true);
		expect(unknownAndMissing.attachments).toEqual([
			{
				handle: "att_valid",
				type: "document",
				mimeType: "application/pdf",
				size: pdf.byteLength,
				filename: "check.pdf",
			},
		]);

		const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
		const image = { type: "image", data: pngB64, mimeType: "image/png" };
		const returned = await formatResult(
			{ ok: true, value: image, output: [], calls: [], storeWrites: { set: {}, delete: [] } },
			baseOptions,
		);
		expect(returned.content).toContainEqual(image);
		expect(
			returned.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join(""),
		).not.toContain(pngB64);
		const malformed = await formatResult(
			{
				ok: true,
				value: { type: "image", data: "!!!", mimeType: "image/png" },
				output: [],
				calls: [],
				storeWrites: { set: {}, delete: [] },
			},
			baseOptions,
		);
		expect(malformed.content.some((part) => part.type === "image")).toBe(false);
		expect(
			malformed.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n"),
		).toContain("[Image omitted: could not decode image.data (0 bytes); the settled value retains it.]");
		const pngBytes = Buffer.from(pngB64, "base64");
		const processor = await createNodePhotonImages({ worker: false });
		const prepared = await formatResult(
			{ ok: true, value: image, output: [], calls: [], storeWrites: { set: {}, delete: [] } },
			{ ...baseOptions, images: processor },
		);
		expect(prepared.content).toContainEqual(image);
		const truncated = await formatResult(
			{
				ok: true,
				value: { type: "image", data: pngBytes.subarray(0, 45).toString("base64"), mimeType: "image/png" },
				output: [],
				calls: [],
				storeWrites: { set: {}, delete: [] },
			},
			{ ...baseOptions, images: processor },
		);
		expect(truncated.content.some((part) => part.type === "image")).toBe(false);
		expect(
			truncated.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n"),
		).toContain("[Image omitted: could not decode image.data (45 bytes); the settled value retains it.]");
		const bigWav = buildWav(MEDIA_INLINE_MAX_BYTES + 4096);
		const bigWavB64 = Buffer.from(bigWav).toString("base64");
		// PIF-470: duration is retained for inline and externalized audio.
		const shownAudio = {
			type: "audio" as const,
			data: Buffer.from(buildWav(512)).toString("base64"),
			mimeType: "audio/wav",
			durationSec: 512 / 16_000,
		};
		const durationSec = (MEDIA_INLINE_MAX_BYTES + 4096) / 16_000;

		const audioChecked = await formatResult(
			{
				ok: true,
				value: { type: "audio", data: bigWavB64, mimeType: "audio/wav", durationSec },
				output: [shownAudio, { type: "audio", data: pngB64, mimeType: "audio/wav" }],
				calls: [],
				storeWrites: { set: {}, delete: [] },
			},
			baseOptions,
		);
		const audioText = audioChecked.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		expect(audioText).toContain("[Audio omitted:");
		expect(audioText).toContain("declared audio/wav, detected image/png");
		const audio = audioChecked.content.filter((part) => part.type === "audio");
		expect(audio.at(0)).toEqual(shownAudio);
		const deferredAudio = audio.at(1);
		if (deferredAudio === undefined || !isStoredMedia(deferredAudio)) {
			throw new Error("expected externalized audio");
		}
		expect(deferredAudio.durationSec).toBe(durationSec);
		expect(deferredAudio.size).toBe(bigWav.byteLength);
		expect(await storage.media.read(deferredAudio.blobRef)).toEqual(bigWav);
	});

	it("forwards runtime.images into background codemode scripts so completeWithMedia transforms WebP images", async () => {
		initPhoton();
		const sandbox = new CodemodeSandbox();
		const storage = new MemoryStorage();
		const setup = chatSetup();
		const noWebpFaux = fauxProvider({ provider: "no-webp" });
		const models = createModels();
		models.setProvider(setup.faux.provider);
		models.setProvider(noWebpFaux.provider);
		const noWebpModel: Model<Api> = {
			...noWebpFaux.getModel(),
			input: ["text", "image"],
			inputLimits: { images: { supportsWebp: false } },
		};
		const convertedPng = noisyPng(8, 8);
		const convertedBase64 = Buffer.from(convertedPng).toString("base64");
		const preparedInputs: string[] = [];
		const fakeImages = {
			prepare: async (_bytes: Uint8Array, mimeType: string) => {
				preparedInputs.push(mimeType);
				return { data: convertedBase64, mimeType: "image/png" };
			},
		};
		let seenImage: ImageContent | undefined;
		noWebpFaux.setResponses([
			(transcript) => {
				const user = transcript.messages.find((m: Message) => m.role === "user");
				if (user !== undefined && Array.isArray(user.content)) {
					const img = user.content.find((part): part is ImageContent => part.type === "image");
					if (img !== undefined) {
						seenImage = img;
					}
				}
				return fauxAssistantMessage([fauxText("saw-converted")]);
			},
		]);
		const webpBytes = new Uint8Array([
			0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0x0d, 0x00,
			0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
		]);
		const webpData = Buffer.from(webpBytes).toString("base64");

		setup.registry.install(
			createCodemodeExtension({
				sandbox,
				globals: [
					{
						name: "inspectWebp",
						execute: async (_args, api, callContext) => {
							const reply = await completeWithMedia(
								api,
								{
									model: noWebpModel,
									messages: [
										{
											role: "user",
											timestamp: 0,
											content: [{ type: "image", mimeType: "image/webp", data: webpData }],
										},
									],
								},
								callContext,
							);
							return reply.content.map((part) => (part.type === "text" ? part.text : part.type)).join("");
						},
					},
				],
			}),
		);
		setup.faux.setResponses([script(`// @options: {"background": true}\nreturn await inspectWebp();`), DONE, DONE]);
		const harness = await Harness.open(
			storage,
			{
				models,
				registry: setup.registry,
				settings: setup.settings,
				images: fakeImages,
			},
			context,
		);
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		try {
			await (await root.submit({ type: "input", content: "run bg image transform" }, context)).wait(context);
			const background = (await harness.inspect(context)).tasks.find(
				(t) => t.record.kind === CODEMODE_BACKGROUND_TASK_NAME,
			);
			if (background === undefined) {
				throw new Error("Missing background task");
			}
			const task = await harness.waitForTask(background.record.id, context);
			expect(task.state.outcome).toMatchObject({ status: "completed", result: { ok: true } });
			await harness.waitForIdle(context);
			expect(preparedInputs).toEqual(["image/webp"]);
			expect(seenImage).toEqual({ type: "image", mimeType: "image/png", data: convertedBase64 });
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});

	it("rejects reserved formatResult filenames in saveOutput while preserving non-reserved filenames in run.outputDir", async () => {
		const sandbox = new CodemodeSandbox();
		const storage = new MemoryStorage();
		const setup = chatSetup();
		const env = new NodeExecutionEnv({ cwd: dir });
		setup.registry.install(createCodemodeExtension({ sandbox }));
		const pdfBase64 = Buffer.from(buildPdf("Reserved Check")).toString("base64");
		setup.faux.setResponses([
			script(`// @options: {"max_output_tokens": 50}
const errors = {};
for (const name of ["output.txt", "omitted.txt", "OUTPUT.TXT", "nested/image-1.png", "image-12.jpg"]) {
	try {
		await saveOutput({ filename: name, data: "clash", encoding: "utf8" });
	} catch (e) {
		errors[name] = String(e.message ?? e);
	}
}
try {
	await saveOutput({ path: "nested/output.txt", data: ${JSON.stringify(pdfBase64)}, mimeType: "application/pdf" });
} catch (e) {
	errors.mediaOutput = String(e.message ?? e);
}
const ok = await saveOutput({ path: "nested/summary.txt", data: "kept-summary", encoding: "utf8" });
text(JSON.stringify({ errors, summaryPath: ok.path }));
text("x".repeat(1200));`),
			DONE,
		]);
		const { harness, root } = await openChat(storage, setup, { env });
		try {
			await (await root.submit({ type: "input", content: "check reserved saveOutput" }, context)).wait(context);
			const toolEntry = (await allEntries(root)).find((entry) => ToolResultEntry.is(entry));
			expect(toolEntry).toBeDefined();
			const asRecord = (value: unknown, label: string): Record<string, unknown> => {
				if (typeof value !== "object" || value === null || Array.isArray(value)) {
					throw new Error(`Expected ${label}`);
				}
				return Object.fromEntries(Object.entries(value));
			};
			const rawDetails: unknown =
				toolEntry?.model?.[0]?.role === "toolResult" ? toolEntry.model[0].details : undefined;
			const detailRecord = asRecord(rawDetails, "object details");
			const fullOutputPath = detailRecord.fullOutputPath;
			const omittedOutputPath = detailRecord.omittedOutputPath;
			if (typeof fullOutputPath !== "string" || typeof omittedOutputPath !== "string") {
				throw new Error("Expected fullOutputPath and omittedOutputPath");
			}
			const fullText = readFileSync(fullOutputPath, "utf8");
			const jsonLine = fullText.split("\n").find((line) => line.startsWith('{"errors":'));
			if (jsonLine === undefined) {
				throw new Error("Expected JSON summary line");
			}
			const parsedRecord = asRecord(JSON.parse(jsonLine), "parsed JSON object");
			const errorsRecord = asRecord(parsedRecord.errors, "errors object");
			const summaryPath = parsedRecord.summaryPath;
			if (typeof summaryPath !== "string") {
				throw new Error("Expected summaryPath string");
			}
			for (const key of [
				"output.txt",
				"omitted.txt",
				"OUTPUT.TXT",
				"nested/image-1.png",
				"image-12.jpg",
				"mediaOutput",
			]) {
				expect(errorsRecord[key]).toContain("reserved");
			}
			expect(summaryPath).toBe(join(dirname(fullOutputPath), "summary.txt"));
			expect(readFileSync(summaryPath, "utf8")).toBe("kept-summary");
			expect(readFileSync(omittedOutputPath, "utf8")).toContain("xxxx");
		} finally {
			await harness.close(context);
			await sandbox.close();
		}
	});
});
