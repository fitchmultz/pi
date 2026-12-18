import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Check } from "typebox/value";
import { afterAll, describe, expect, it } from "vitest";
import { processFileArguments } from "../src/cli/file-processor.ts";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { createReadTool, createReadToolDefinition, type ReadOperations } from "../src/core/tools/read.ts";
import { detectSupportedMediaMimeType } from "../src/utils/mime.ts";
import { writeZipArchive } from "../src/utils/zip.ts";

const pdf = Buffer.from("%PDF-1.7\n% synthetic\n%%EOF\n");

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
		const ctx = {
			cwd,
			model: { api: "openai-responses", provider: "openai", id: "gpt-6.3-astra", input: ["text", "document"] },
		} as unknown as ExtensionToolContext;
		const whole = await definition.execute("read", { path, offset: 1 }, undefined, undefined, ctx);
		expect(whole.content[1]).not.toHaveProperty("options");
		expect(whole.details).toBeUndefined();
		expect(whole.content).toEqual((await tool.execute("read", { path })).content);
		const selected = await definition.execute("read", { path, offset: 2, limit: 3 }, undefined, undefined, ctx);
		expect(selected.content[1]).toMatchObject({ type: "document", options: { startPage: 2, endPage: 4 } });
		expect(selected.details?.documentUnsupportedByModel).toBe(ctx.model?.id);
		expect(selected.details?.documentUnsupportedReason).toMatch(/page/i);
		const google = {
			cwd,
			model: { api: "google-interactions", provider: "google", id: "gemini-4-neon", input: ["text", "document"] },
		} as unknown as ExtensionToolContext;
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
		const bytes = readFileSync(path);
		const doc = {
			type: "document",
			mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			filename: "report.DOCX",
		};
		expect((await processFileArguments([path])).attachments?.[0]).toMatchObject(doc);
		expect((await tool.execute("read", { path })).content[1]).toMatchObject({ ...doc, source: { kind: "file" } });
		const ops: ReadOperations = { access: async () => {}, readFile: async () => bytes };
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
		for (const operations of [ops, stream]) {
			const remote = createReadTool(cwd, { operations });
			const result = await remote.execute("read", { path });
			const block = result.content[1];
			expect(block.type).toBe("document");
			expect(block.type === "document" && block.data === bytes.toString("base64")).toBe(true);
			expect(block).toMatchObject(doc);
		}
	});

	it("never infers Office from a ZIP signature and extension or embedded member names alone", async () => {
		const path = join(cwd, "renamed.docx");
		await writeZipArchive(path, [{ name: "note.txt", data: "word/document.xml [Content_Types].xml _rels/.rels" }]);
		await expect(tool.execute("read", { path })).rejects.toThrow(/ZIP/);
		await expect(processFileArguments([path])).rejects.toThrow(/ZIP/);
		expect(detectSupportedMediaMimeType(readFileSync(path), "ordinary.zip")).toBeNull();
	});

	it("distinguishes legacy Office containers from unrelated compound files and ordinary text", () => {
		const compound = Buffer.from("d0cf11e0a1b11ae1", "hex");
		expect(detectSupportedMediaMimeType(compound, "report.doc")).toBe("application/msword");
		expect(detectSupportedMediaMimeType(compound, "table.xls")).toBe("application/vnd.ms-excel");
		expect(detectSupportedMediaMimeType(compound, "deck.ppt")).toBe("application/vnd.ms-powerpoint");
		expect(detectSupportedMediaMimeType(compound, "message.msg")).toBeNull();
		expect(detectSupportedMediaMimeType(Buffer.from("{\\rtf1\\ansi sample}"), "report.rtf")).toBe("application/rtf");
		expect(detectSupportedMediaMimeType(Buffer.from('{"n":3}'), "report.pdf")).toBeNull();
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
