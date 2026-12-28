import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js/index-native.js";
import { Check } from "typebox/value";
import { afterAll, describe, expect, it } from "vitest";
import { processFileArguments } from "../src/cli/file-processor.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createReadTool, createReadToolDefinition, type ReadOperations } from "../src/core/tools/read.ts";
import { detectSupportedMediaMimeType } from "../src/utils/mime.ts";
import { writeZipArchive } from "../src/utils/zip.ts";

const pdf = Buffer.from("%PDF-1.7\n% synthetic\n%%EOF\n");

async function createToolContext(cwd: string, model: Model<Api>): Promise<ExtensionToolContext> {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const runner = new ExtensionRunner(
		[],
		createExtensionRuntime(),
		cwd,
		SessionManager.inMemory(cwd),
		new ModelRegistry(runtime),
	);
	const ctx = runner.createToolContext("read", undefined);
	Object.defineProperty(ctx, "model", { value: model, enumerable: true, configurable: true });
	return ctx;
}

describe("native document input", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-read-document-"));
	afterAll(() => rmSync(cwd, { recursive: true, force: true }));
	const tool = createReadTool(cwd);
	const definition = createReadToolDefinition(cwd);

	it("keeps file identity and attachment order without sending local paths or document bytes as text", async () => {
		const path = join(cwd, "original.pdf");
		const link = join(cwd, "copy");
		const audio = join(cwd, "clip.wav");
		writeFileSync(path, pdf);
		symlinkSync(path, link);
		writeFileSync(audio, "RIFF1234WAVE");
		const { size, mtimeMs } = statSync(path);
		const source = { kind: "file", path: realpathSync(path), size, mtimeMs };
		const doc = { type: "document", mimeType: "application/pdf", filename: "copy", source };
		const args = await processFileArguments([link, audio, path]);
		expect(args.attachments?.map((block) => block.type)).toEqual(["document", "audio", "document"]);
		expect(args.attachments?.[0]).toStrictEqual(doc);
		expect(args.text).toBe(
			`<file name="copy"></file>\n<file name="${audio}"></file>\n<file name="original.pdf"></file>\n`,
		);
		const result = await tool.execute("read", { path: link });
		const note = "Read document file [application/pdf]";
		expect(result.content).toStrictEqual([{ type: "text", text: note }, doc]);
		expect(result.structuredContent).toStrictEqual({ ...doc, note });
		expect(definition.outputSchema && Check(definition.outputSchema, result.structuredContent)).toBe(true);
		await expect(tool.execute("read", { path, json: {} })).rejects.toThrow(/JSON selection.*document/);
		await expect(tool.execute("read", { path, video: {} })).rejects.toThrow(/video/);
	});

	it("keeps inclusive page selections and warns rather than silently sending a whole file on other routes", async () => {
		const path = join(cwd, "pages.pdf");
		writeFileSync(path, pdf);
		const ctx = await createToolContext(cwd, {
			...getBuiltinModel("openai", "gpt-6.3-astra"),
			api: "openai-responses",
			provider: "openai",
			id: "gpt-6.3-astra",
			input: ["text", "document"],
		});
		const whole = await definition.execute("read", { path, offset: 1 }, undefined, undefined, ctx);
		expect(whole.content[1]).not.toHaveProperty("options");
		expect(whole.details).toBeUndefined();
		expect(whole.content).toEqual((await tool.execute("read", { path })).content);
		const selected = await definition.execute("read", { path, offset: 2, limit: 3 }, undefined, undefined, ctx);
		expect(selected.content[1]).toMatchObject({ type: "document", options: { startPage: 2, endPage: 4 } });
		expect(selected.details?.documentUnsupportedByModel).toBe(ctx.model?.id);
		expect(selected.details?.documentUnsupportedReason).toMatch(/page/i);
		const google = await createToolContext(cwd, {
			...getBuiltinModel("google", "gemini-4-neon"),
			api: "google-interactions",
			provider: "google",
			id: "gemini-4-neon",
			input: ["text", "document"],
		});
		const gemini = await definition.execute("read", { path, offset: 2, limit: 3 }, undefined, undefined, google);
		expect(gemini.content).toEqual(selected.content);
		expect(gemini.details).toBeUndefined();
		expect((await tool.execute("read", { path, offset: 4 })).content[1]).toMatchObject({ options: { startPage: 4 } });
		expect((await tool.execute("read", { path, limit: 1 })).content[1]).toMatchObject({ options: { endPage: 1 } });
	});

	it("checks Office package entries even after a large first member, for both local and remote reads", async () => {
		const path = join(cwd, "report.DOCX");
		await writeZipArchive(path, [
			{ name: "word/media/image.bin", data: randomBytes(600_000) },
			{ name: "word/document.xml", data: "<document/>" },
			{ name: "[Content_Types].xml", data: "<Types/>" },
			{ name: "_rels/.rels", data: "<Relationships/>" },
		]);
		const mimeType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
		const observed = await readOfficeDocument(path);
		const doc = { type: "document", mimeType, filename: basename(path) };
		expect(observed.cliAttachment).toMatchObject(doc);
		expect(observed.localBlock).toMatchObject({ ...doc, source: { kind: "file" } });
		for (const block of observed.remoteBlocks) {
			expect(block).toMatchObject({ ...doc, data: observed.expectedBase64 });
		}
	});

	it.each([
		{ filename: "zip64.xlsx", zip64: true, comment: undefined },
		{
			filename: "end-marker-in-comment.xlsx",
			zip64: false,
			comment: Buffer.from("PK\x05\x06 ordinary archive comment"),
		},
	])("recognizes $filename as an Excel workbook", async ({ filename, zip64, comment }) => {
		const path = join(cwd, filename);
		const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, zip64 });
		await zip.add("[Content_Types].xml", new TextReader("<Types/>"));
		await zip.add("_rels/.rels", new TextReader("<Relationships/>"));
		await zip.add("xl/workbook.xml", new TextReader("<workbook/>"));
		writeFileSync(path, await zip.close(comment));
		const mimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
		const observed = await readOfficeDocument(path);
		const doc = { type: "document", mimeType, filename: basename(path) };
		expect(observed.cliAttachment).toMatchObject(doc);
		expect(observed.localBlock).toMatchObject({ ...doc, source: { kind: "file" } });
		for (const block of observed.remoteBlocks) {
			expect(block).toMatchObject({ ...doc, data: observed.expectedBase64 });
		}
	});

	it("recognizes a SheetJS-style OpenDocument spreadsheet with mimetype third", async () => {
		const path = join(cwd, "sheet.ods");
		const mimeType = "application/vnd.oasis.opendocument.spreadsheet";
		const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, level: 0, extendedTimestamp: false });
		await zip.add("content.xml", new TextReader("<document-content/>"));
		await zip.add("styles.xml", new TextReader("<document-styles/>"));
		await zip.add("mimetype", new TextReader(mimeType));
		writeFileSync(path, await zip.close());
		const observed = await readOfficeDocument(path);
		const doc = { type: "document", mimeType, filename: basename(path) };
		expect(observed.cliAttachment).toMatchObject(doc);
		expect(observed.localBlock).toMatchObject({ ...doc, source: { kind: "file" } });
		for (const block of observed.remoteBlocks) {
			expect(block).toMatchObject({ ...doc, data: observed.expectedBase64 });
		}
	});

	async function readOfficeDocument(path: string) {
		const bytes = readFileSync(path);
		const cliAttachment = (await processFileArguments([path])).attachments?.[0];
		const localBlock = (await tool.execute("read", { path })).content[1];
		const ops: ReadOperations = { access: async () => undefined, readFile: async () => bytes };
		const stream: ReadOperations = {
			...ops,
			readFile: async () => {
				throw new Error("unexpected second read");
			},
			async *createReadStream() {
				yield bytes.subarray(0, 2);
				yield bytes.subarray(2);
			},
		};
		const remoteBlocks = [];
		for (const operations of [ops, stream]) {
			const remote = createReadTool(cwd, { operations });
			const result = await remote.execute("read", { path });
			remoteBlocks.push(result.content[1]);
		}
		return { cliAttachment, localBlock, remoteBlocks, expectedBase64: bytes.toString("base64") };
	}

	it("never infers Office from a ZIP signature and extension or embedded member names alone", async () => {
		const path = join(cwd, "renamed.docx");
		await writeZipArchive(path, [{ name: "note.txt", data: "word/document.xml [Content_Types].xml _rels/.rels" }]);
		await expect(tool.execute("read", { path })).rejects.toThrow(/ZIP/);
		await expect(processFileArguments([path])).rejects.toThrow(/ZIP/);
		expect(await detectSupportedMediaMimeType(readFileSync(path), "ordinary.zip")).toBeNull();

		// Ordinary ZIP with a word/ entry but without [Content_Types].xml, _rels/.rels, and word/document.xml is rejected.
		const wordOnly = join(cwd, "word-only.docx");
		await writeZipArchive(wordOnly, [{ name: "word/notes.txt", data: "hello" }]);
		await expect(tool.execute("read", { path: wordOnly })).rejects.toThrow(/ZIP/);
		expect(await detectSupportedMediaMimeType(readFileSync(wordOnly), "ordinary-word.zip")).toBeNull();
	});

	it.each([
		["google-interactions", "gemini-4-neon", "report.pdf", pdf, 50 * 1024 * 1024],
		["bedrock-converse-stream", "amazon.nova-pro-v1:0", "table.XLSX", Buffer.from("PK\x03\x04"), 4.5 * 1024 * 1024],
	] as const)(
		"stops a %s document stream at the first byte over its native limit",
		async (api, id, path, header, limit) => {
			const ctx = await createToolContext(cwd, {
				...getBuiltinModel("google", "gemini-4-neon"),
				api,
				id,
				input: ["text", "document"],
			});
			let reachedLimit = false;
			const operations: ReadOperations = {
				access: async () => undefined,
				readFile: async () => {
					throw new Error("unexpected second read");
				},
				async *createReadStream() {
					const chunk = Buffer.alloc(65536);
					header.copy(chunk);
					for (let sent = 0; sent < limit; sent += chunk.length) {
						yield chunk;
					}
					reachedLimit = true;
					yield Buffer.alloc(1);
					throw new Error("stream advanced after exceeding the document limit");
				},
			};
			const remote = createReadToolDefinition(cwd, { operations });
			await expect(remote.execute("read", { path }, undefined, undefined, ctx)).rejects.toThrow(
				`limit of ${limit} bytes`,
			);
			expect(reachedLimit).toBe(true);
		},
	);

	it("charges encoded bytes for inline documents but lets Google Files upload the same bytes", async () => {
		const bytes = Buffer.alloc(65_539);
		pdf.copy(bytes);
		const path = "remote.pdf";
		// Exactly 65,538 raw bytes fit in 87,384 base64 characters.
		const baseModel = {
			...getBuiltinModel("google", "gemini-4-neon"),
			input: ["text", "document"] satisfies ("text" | "document")[],
			inputLimits: { maxRequestBytes: 87_384 },
		};
		const inline = await createToolContext(cwd, { ...baseModel, api: "openai-responses" });
		const google = await createToolContext(cwd, {
			...baseModel,
			api: "google-interactions",
			provider: "google",
			id: "gemini-4-neon",
		});
		const ops: ReadOperations = { access: async () => undefined, readFile: async () => bytes };
		const stream: ReadOperations = {
			...ops,
			async *createReadStream() {
				yield bytes.subarray(0, -1);
				yield bytes.subarray(-1);
			},
		};
		for (const operations of [ops, stream, { ...ops, detectImageMimeType: async () => "application/pdf" }]) {
			const remote = createReadToolDefinition(cwd, { operations });
			await expect(remote.execute("read", { path }, undefined, undefined, inline)).rejects.toThrow(
				"limit of 65538 bytes",
			);
			const uploaded = await remote.execute("read", { path }, undefined, undefined, google);
			const block = uploaded.content[1];
			expect(block.type === "document" && block.data === bytes.toString("base64")).toBe(true);
		}
		const exact = createReadToolDefinition(cwd, {
			operations: { ...ops, readFile: async () => bytes.subarray(0, -1) },
		});
		const block = (await exact.execute("read", { path }, undefined, undefined, inline)).content[1];
		expect(block.type === "document" && block.data === bytes.subarray(0, -1).toString("base64")).toBe(true);
	});

	it("does not wait for a full sniff buffer after a smaller inline budget is exceeded", async () => {
		const ctx = await createToolContext(cwd, {
			...getBuiltinModel("openai", "gpt-6.3-astra"),
			api: "openai-responses",
			input: ["document"],
			inputLimits: { maxRequestBytes: 4096 },
		});
		const operations: ReadOperations = {
			access: async () => undefined,
			readFile: async () => pdf,
			async *createReadStream() {
				yield pdf;
				yield Buffer.alloc(3073 - pdf.length);
				throw new Error("stream advanced past inline budget");
			},
		};
		const remote = createReadToolDefinition(cwd, { operations });
		await expect(remote.execute("read", { path: "remote.pdf" }, undefined, undefined, ctx)).rejects.toThrow(
			"limit of 3072 bytes",
		);
	});

	it("distinguishes legacy Office containers from unrelated compound files and ordinary text", async () => {
		const compound = Buffer.from("d0cf11e0a1b11ae1", "hex");
		expect(await detectSupportedMediaMimeType(compound, "report.doc")).toBe("application/msword");
		expect(await detectSupportedMediaMimeType(compound, "table.xls")).toBe("application/vnd.ms-excel");
		expect(await detectSupportedMediaMimeType(compound, "deck.ppt")).toBe("application/vnd.ms-powerpoint");
		expect(await detectSupportedMediaMimeType(compound, "message.msg")).toBeNull();
		expect(await detectSupportedMediaMimeType(Buffer.from("{\\rtf1\\ansi sample}"), "report.rtf")).toBe(
			"application/rtf",
		);
		expect(await detectSupportedMediaMimeType(Buffer.from('{"n":3}'), "report.pdf")).toBeNull();
	});

	it("leaves text, CSV and JSON selection alone even with a document extension", async () => {
		const path = join(cwd, "data.docx");
		writeFileSync(path, '{"n":3}');
		expect((await tool.execute("read", { path, json: { path: "/n" } })).structuredContent).toBe("3");
		expect((await processFileArguments([path])).text).toContain('{"n":3}');
		writeFileSync(path, "one\ntwo\n");
		expect((await tool.execute("read", { path, offset: 2 })).structuredContent).toBe("two\n");
		const csv = join(cwd, "data.csv");
		writeFileSync(csv, "col1,col2\n1,2");
		expect((await tool.execute("read", { path: csv })).structuredContent).toBe("col1,col2\n1,2");
	});
});
