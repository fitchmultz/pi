// Pure unit and projection tests for MCP code-mode media tooling (`code-mode-tools.ts`):
// - `save_mcp_output`: persists PDF, video, audio, and image payloads to Durable's `MediaBlobStore`, saves non-media
//   `text/plain` and `application/json` files when `env` exists, rejects contradicting MIME types (including binary
//   media mislabeled `text/plain`), rejects empty/whitespace or unwritable explicit `path`, and projects handles plus
//   `details.attachments` without leaking `blobRef`.
// - `list_mcp_resources`: lists resource metadata without downloading bytes, preserves opaque cursors verbatim, filters
//   MCP App resources, strips `_meta` and icons, and isolates per-server errors.
// - `read_mcp_resource`: sniffs magic bytes BEFORE honoring text MIME declarations (so PDF/image/audio/video blobs
//   mislabeled `text/plain` become media, not garbled UTF-8), handles non-media binary blobs like `application/gzip`
//   with clean binary omission, rejects contradicting media MIME declarations, always externalizes PDF/video,
//   externalizes >32 KiB image/audio, keeps <=32 KiB image/audio inline, and never emits base64 PDFs/videos or
//   `[Document unavailable]`.
// - `answerOf`, `fileResourceName`, and missing/corrupt blob placeholders: never duplicate inline or externalized
//   base64 across `output` and `structuredOutput`, disambiguate colliding resource names, and project missing or
//   corrupt blobs into deterministic placeholders.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import {
	isStoredMedia,
	MEDIA_INLINE_MAX_BYTES,
	type MediaBlobStore,
	MemoryStorage,
	NodeExecutionEnv,
	type PersistedContent,
	type StoredMedia,
} from "@earendil-works/pi-roam/v1/worker";
import {
	answerOf,
	LIST_MCP_RESOURCES_TOOL,
	listMcpResources,
	listMcpResourcesTool,
	type McpResourceServer,
	projectMediaContent,
	READ_MCP_RESOURCE_TOOL,
	readMcpResource,
	readMcpResourceTool,
	saveMcpOutputTool,
	saveOutputMedia,
} from "../code-mode-tools.ts";
import { fileResourceName, resolveFileResourceNames } from "../file-tools.ts";

const PDF_BYTES = new Uint8Array(Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"));
const SMALL_PNG = Uint8Array.from([
	137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196,
	137,
]);
const LARGE_PNG = padded(SMALL_PNG, MEDIA_INLINE_MAX_BYTES + 4096);
const SMALL_WAV = Uint8Array.from([
	0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20, 16, 0, 0, 0, 1, 0, 1,
	0, 0x44, 0xac, 0, 0, 0x88, 0x58, 1, 0, 2, 0, 16, 0, 0x64, 0x61, 0x74, 0x61, 0, 0, 0, 0,
]);
const LARGE_WAV = padded(SMALL_WAV, MEDIA_INLINE_MAX_BYTES + 4096);
const MP4_BYTES = Uint8Array.from([
	0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f,
	0x6d, 0x69, 0x73, 0x6f, 0x32,
]);
const GZIP_BYTES = Uint8Array.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x03, 0x00]);

function padded(header: Uint8Array, totalBytes: number): Uint8Array {
	const out = new Uint8Array(totalBytes);
	out.set(header);
	return out;
}

function toBase64(bytes: Uint8Array): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function makeHandleIssuer(): (media: StoredMedia) => string {
	let n = 0;
	return (media) => `att_${media.type}_${++n}`;
}

function expectStored(part: PersistedContent | undefined): StoredMedia {
	assert.ok(part !== undefined && isStoredMedia(part), "expected StoredMedia part");
	return part;
}

function withCorruptVerify(base: MediaBlobStore): MediaBlobStore {
	return {
		put: (bytes, info) => base.put(bytes, info),
		putReader: (reader, size, info) => base.putReader(reader, size, info),
		stat: (ref) => base.stat(ref),
		read: (ref, range) => base.read(ref, range),
		readStream: (ref, range) => base.readStream(ref, range),
		verify: async () => ({ kind: "corrupt" }),
		claim: (refs, owner) => base.claim(refs, owner),
		release: (owner) => base.release(owner),
		refCount: (ref) => base.refCount(ref),
		copyTo: (ref, target, owner) => base.copyTo(ref, target, owner),
		gc: (options) => base.gc(options),
	};
}

function reportRegistrationError(error: unknown): void {
	queueMicrotask(() => {
		throw error instanceof Error ? error : new Error(String(error));
	});
}

function suite(name: string, fn: () => void): void {
	describe(name, fn).catch(reportRegistrationError);
}

function testCase(name: string, fn: () => Promise<void> | void): void {
	it(name, fn).catch(reportRegistrationError);
}

suite("tool declarations", () => {
	testCase("distinguishes the explicit MCP destination from the run-local saveOutput global", () => {
		const save = saveMcpOutputTool();
		assert.equal(save.name, "save_mcp_output");
		assert.match(save.description, /path.*verbatim/);
		assert.equal(listMcpResourcesTool(() => []).name, LIST_MCP_RESOURCES_TOOL);
		assert.equal(readMcpResourceTool(() => []).name, READ_MCP_RESOURCE_TOOL);
	});
});

suite("save_mcp_output", () => {
	testCase("persists PDF, video, and image payloads to MediaBlobStore with handles and zero raw base64", async () => {
		const media = new MemoryStorage().media;
		const issueHandle = makeHandleIssuer();

		const pdfReply = await saveOutputMedia(
			{ data: toBase64(PDF_BYTES), filename: "report.pdf", note: "Quarterly report" },
			{ media, context, issueHandle },
		);
		assert.equal(pdfReply.output.length, 2);
		const pdfStored = expectStored(pdfReply.output.at(0));
		assert.equal(pdfStored.type, "document");
		assert.equal(pdfStored.mimeType, "application/pdf");
		assert.equal(pdfStored.filename, "report.pdf");
		assert.deepEqual(pdfReply.structuredOutput, {
			type: "document",
			handle: "att_document_1",
			mimeType: "application/pdf",
			size: PDF_BYTES.byteLength,
			filename: "report.pdf",
			note: "Quarterly report",
		});
		assert.ok("details" in pdfReply);
		assert.deepEqual(pdfReply.details, {
			attachments: [{ handle: "att_document_1", mimeType: "application/pdf", filename: "report.pdf" }],
		});
		assert.ok(!JSON.stringify(pdfReply.details).includes("blobRef"));
		assert.ok(!JSON.stringify(pdfReply.structuredOutput).includes(toBase64(PDF_BYTES)));
		assert.deepEqual(await media.read(pdfStored.blobRef), PDF_BYTES);

		const videoReply = await saveOutputMedia(
			{ data: `data:video/mp4;base64,${toBase64(MP4_BYTES)}`, name: "demo.mp4" },
			{ media, context, issueHandle },
		);
		const videoStored = expectStored(videoReply.output.at(0));
		assert.equal(videoStored.type, "video");
		assert.equal(videoStored.mimeType, "video/mp4");
		assert.ok("handle" in videoReply.structuredOutput);
		assert.equal(videoReply.structuredOutput.handle, "att_video_2");

		const pngReply = await saveOutputMedia(
			{ data: [...SMALL_PNG], filename: "chart.png", mimeType: "image/png" },
			{ media, context, issueHandle },
		);
		const pngStored = expectStored(pngReply.output.at(0));
		assert.equal(pngStored.type, "image");
		assert.equal(pngStored.mimeType, "image/png");
	});

	testCase(
		"writes optional file path verbatim when env is present, rejects empty/whitespace path, and rejects explicit path when env is absent",
		async () => {
			const media = new MemoryStorage().media;
			const issueHandle = makeHandleIssuer();

			await assert.rejects(
				() =>
					saveOutputMedia(
						{ data: toBase64(PDF_BYTES), filename: "report.pdf", path: "" },
						{ media, context, issueHandle },
					),
				/non-empty file path/i,
			);

			await assert.rejects(
				() =>
					saveOutputMedia(
						{ data: toBase64(PDF_BYTES), filename: "report.pdf", path: "   " },
						{ media, context, issueHandle },
					),
				/non-empty file path/i,
			);

			await assert.rejects(
				() =>
					saveOutputMedia(
						{ data: toBase64(PDF_BYTES), filename: "report.pdf", path: "/tmp/report.pdf" },
						{ media, context, issueHandle },
					),
				/no execution environment/i,
			);

			const dir = await mkdtemp(join(tmpdir(), "pi-mcp-save-output-"));
			try {
				const env = new NodeExecutionEnv({ cwd: dir });
				const target = join(dir, " report.pdf ");
				const reply = await saveOutputMedia(
					{ data: toBase64(PDF_BYTES), filename: "report.pdf", path: target },
					{ media, env, context, issueHandle },
				);
				assert.equal(reply.structuredOutput.path, target);
				assert.deepEqual(new Uint8Array(await readFile(target)), PDF_BYTES);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
	);

	testCase("saves accurate non-media text/plain and application/json payloads to env without throwing", async () => {
		const media = new MemoryStorage().media;
		const dir = await mkdtemp(join(tmpdir(), "pi-mcp-save-text-"));
		try {
			const env = new NodeExecutionEnv({ cwd: dir });
			const txtPath = join(dir, "summary.txt");
			const txtReply = await saveOutputMedia(
				{
					data: "hello plain text",
					encoding: "utf8",
					mimeType: "text/plain",
					filename: "summary.txt",
					path: txtPath,
				},
				{ media, env, context },
			);
			assert.equal(txtReply.structuredOutput.path, txtPath);
			assert.equal(await readFile(txtPath, "utf8"), "hello plain text");

			const jsonReply = await saveOutputMedia(
				{ data: '{"ok":true}', encoding: "utf8", mimeType: "application/json", filename: "data.json" },
				{ media, env, context },
			);
			assert.ok(typeof jsonReply.structuredOutput.path === "string");
			assert.equal(await readFile(jsonReply.structuredOutput.path, "utf8"), '{"ok":true}');
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	testCase("rejects contradicting declared MIME types including binary media mislabeled text/plain", async () => {
		const media = new MemoryStorage().media;
		await assert.rejects(
			() =>
				saveOutputMedia(
					{ data: toBase64(SMALL_PNG), mimeType: "application/pdf", filename: "fake.pdf" },
					{ media, context },
				),
			/declared application\/pdf, detected image\/png/,
		);
		await assert.rejects(
			() =>
				saveOutputMedia(
					{ data: toBase64(SMALL_PNG), mimeType: "text/plain", filename: "fake.txt" },
					{ media, context },
				),
			/declared text\/plain, detected image\/png/,
		);
	});
});

suite("list_mcp_resources", () => {
	testCase(
		"lists URI, name, MIME, and size without downloading bytes, preserves opaque cursors verbatim, filters MCP App resources, and isolates errors",
		async () => {
			let readCalls = 0;
			const seenCursors: (string | undefined)[] = [];
			const docs: McpResourceServer = {
				name: "docs",
				listResources: async (cursor) => {
					seenCursors.push(cursor);
					return {
						resources: [
							{
								uri: "docs://spec.pdf",
								name: "spec.pdf",
								title: "Spec",
								mimeType: "application/pdf",
								size: 4096,
								_meta: { internal: true },
							},
							{ uri: "ui://widget", name: "widget", mimeType: "text/html" },
							{ uri: "docs://app.html", name: "app", mimeType: 'text/html; profile="mcp-app"' },
						],
						...(cursor === undefined ? { nextCursor: "  opaque-page-2  " } : {}),
					};
				},
				readResource: async () => {
					readCalls++;
					throw new Error("should not download bytes");
				},
			};
			const broken: McpResourceServer = {
				name: "broken",
				listResources: async () => {
					throw new Error("server offline");
				},
				readResource: async () => {
					readCalls++;
					throw new Error("should not download bytes");
				},
			};

			const allReply = await listMcpResources({}, [docs, broken], context);
			assert.deepEqual(allReply.structuredOutput, {
				resources: [
					{
						server: "docs",
						uri: "docs://spec.pdf",
						name: "spec.pdf",
						title: "Spec",
						mimeType: "application/pdf",
						size: 4096,
					},
				],
				errors: [{ server: "broken", error: "server offline" }],
			});
			assert.equal(readCalls, 0);

			const paged = await listMcpResources({ server: "docs" }, [docs, broken], context);
			assert.ok("nextCursor" in paged.structuredOutput);
			assert.equal(paged.structuredOutput.nextCursor, "  opaque-page-2  ");

			await listMcpResources({ server: "docs", cursor: "  opaque-page-2  " }, [docs, broken], context);
			assert.equal(seenCursors.at(-1), "  opaque-page-2  ");
			assert.equal(readCalls, 0);
		},
	);
});

suite("read_mcp_resource", () => {
	testCase(
		"persists PDF and video as blob-backed handles, externalizes >32 KiB image/audio, keeps <=32 KiB inline in output only, and preserves non-media binary blobs in structuredOutput",
		async () => {
			const media = new MemoryStorage().media;
			const issueHandle = makeHandleIssuer();
			const byUri = new Map<string, { readonly mimeType?: string; readonly blob?: string; readonly text?: string }>([
				["mcp://docs/manual.pdf", { mimeType: "application/pdf", blob: toBase64(PDF_BYTES) }],
				["mcp://media/clip.mp4", { mimeType: "video/mp4", blob: toBase64(MP4_BYTES) }],
				["mcp://media/thumb.png", { mimeType: "image/png", blob: toBase64(SMALL_PNG) }],
				["mcp://media/hero.png", { mimeType: "image/png", blob: toBase64(LARGE_PNG) }],
				["mcp://media/beep.wav", { mimeType: "audio/wav", blob: toBase64(SMALL_WAV) }],
				["mcp://media/song.wav", { mimeType: "audio/wav", blob: toBase64(LARGE_WAV) }],
				["mcp://files/archive.tar.gz", { mimeType: "application/gzip", blob: toBase64(GZIP_BYTES) }],
				["mcp://notes/readme.txt", { mimeType: "text/plain", text: "Hello MCP" }],
			]);
			const server: McpResourceServer = {
				name: "files",
				listResources: async () => ({ resources: [] }),
				readResource: async (uri) => {
					const item = byUri.get(uri);
					assert.ok(item !== undefined, `unexpected URI ${uri}`);
					if (item.text !== undefined) {
						return {
							contents: [
								{ uri, ...(item.mimeType === undefined ? {} : { mimeType: item.mimeType }), text: item.text },
							],
						};
					}
					return {
						contents: [
							{
								uri,
								...(item.mimeType === undefined ? {} : { mimeType: item.mimeType }),
								blob: item.blob ?? "",
							},
						],
					};
				},
			};

			const pdf = await readMcpResource({ server: "files", uri: "mcp://docs/manual.pdf" }, [server], {
				media,
				context,
				issueHandle,
			});
			const pdfStored = expectStored(pdf.output.at(0));
			assert.equal(pdfStored.type, "document");
			assert.equal(pdfStored.filename, "manual.pdf");
			assert.ok(!JSON.stringify(pdf).includes(toBase64(PDF_BYTES)));
			assert.ok(!JSON.stringify(pdf).includes("[Document unavailable]"));
			assert.deepEqual(pdf.details, {
				attachments: [{ handle: "att_document_1", mimeType: "application/pdf", filename: "manual.pdf" }],
			});

			const video = await readMcpResource({ server: "files", uri: "mcp://media/clip.mp4" }, [server], {
				media,
				context,
				issueHandle,
			});
			assert.equal(expectStored(video.output.at(0)).type, "video");
			assert.ok(!JSON.stringify(video).includes(toBase64(MP4_BYTES)));

			const thumb = await readMcpResource({ server: "files", uri: "mcp://media/thumb.png" }, [server], {
				media,
				context,
				issueHandle,
			});
			assert.ok(
				!JSON.stringify(thumb.output).includes(toBase64(SMALL_PNG)),
				"small inline PNG base64 must not be duplicated into output",
			);
			assert.deepEqual(thumb.structuredOutput.contents, [
				{
					type: "image",
					data: toBase64(SMALL_PNG),
					mimeType: "image/png",
					uri: "mcp://media/thumb.png",
				},
			]);

			const beep = await readMcpResource({ server: "files", uri: "mcp://media/beep.wav" }, [server], {
				media,
				context,
				issueHandle,
			});
			assert.ok(
				!JSON.stringify(beep.output).includes(toBase64(SMALL_WAV)),
				"small inline WAV base64 must not be duplicated into output",
			);
			assert.deepEqual(beep.structuredOutput.contents, [
				{
					type: "audio",
					data: toBase64(SMALL_WAV),
					mimeType: "audio/wav",
					uri: "mcp://media/beep.wav",
				},
			]);

			const hero = await readMcpResource({ server: "files", uri: "mcp://media/hero.png" }, [server], {
				media,
				context,
				issueHandle,
			});
			assert.equal(expectStored(hero.output.at(0)).type, "image");
			assert.ok(!JSON.stringify(hero).includes(toBase64(LARGE_PNG)));

			const song = await readMcpResource({ server: "files", uri: "mcp://media/song.wav" }, [server], {
				media,
				context,
				issueHandle,
			});
			assert.equal(expectStored(song.output.at(0)).type, "audio");
			assert.ok(!JSON.stringify(song).includes(toBase64(LARGE_WAV)));

			// Non-media binary resource (`application/gzip`): omitted in model-facing output, original blob preserved in structuredOutput.
			const gzip = await readMcpResource({ server: "files", uri: "mcp://files/archive.tar.gz" }, [server], {
				media,
				context,
				issueHandle,
			});
			assert.deepEqual(gzip.output, [
				{
					type: "text",
					text: `[Binary resource mcp://files/archive.tar.gz (application/gzip, ${GZIP_BYTES.byteLength}B) omitted]`,
				},
			]);
			assert.deepEqual(gzip.structuredOutput.contents, [
				{
					uri: "mcp://files/archive.tar.gz",
					mimeType: "application/gzip",
					blob: toBase64(GZIP_BYTES),
				},
			]);

			const note = await readMcpResource({ server: "files", uri: "mcp://notes/readme.txt" }, [server], {
				media,
				context,
				issueHandle,
			});
			assert.deepEqual(note.output, [{ type: "text", text: "Hello MCP" }]);
		},
	);

	testCase(
		"sniffs magic bytes before text/plain declarations so mislabeled PDF/PNG blobs become media, not garbled UTF-8",
		async () => {
			const media = new MemoryStorage().media;
			const server: McpResourceServer = {
				name: "misconfigured",
				listResources: async () => ({ resources: [] }),
				readResource: async (uri) => ({
					contents: [
						uri.endsWith(".pdf")
							? { uri, mimeType: "text/plain", blob: toBase64(PDF_BYTES) }
							: { uri, mimeType: "text/plain; charset=utf-8", blob: toBase64(LARGE_PNG) },
					],
				}),
			};

			const pdf = await readMcpResource({ server: "misconfigured", uri: "mcp://bad/report.pdf" }, [server], {
				media,
				context,
				issueHandle: makeHandleIssuer(),
			});
			const pdfStored = expectStored(pdf.output.at(0));
			assert.equal(pdfStored.type, "document");
			assert.equal(pdfStored.mimeType, "application/pdf");
			assert.deepEqual(await media.read(pdfStored.blobRef), PDF_BYTES);

			const png = await readMcpResource({ server: "misconfigured", uri: "mcp://bad/photo.png" }, [server], {
				media,
				context,
				issueHandle: makeHandleIssuer(),
			});
			const pngStored = expectStored(png.output.at(0));
			assert.equal(pngStored.type, "image");
			assert.equal(pngStored.mimeType, "image/png");
		},
	);

	testCase("rejects contradicting non-text declared MIME types", async () => {
		const media = new MemoryStorage().media;
		const server: McpResourceServer = {
			name: "bad",
			listResources: async () => ({ resources: [] }),
			readResource: async (uri) => ({
				contents: [{ uri, mimeType: "application/pdf", blob: toBase64(SMALL_PNG) }],
			}),
		};
		await assert.rejects(
			() => readMcpResource({ server: "bad", uri: "mcp://bad/spoof.pdf" }, [server], { media, context }),
			/declared application\/pdf, detected image\/png/,
		);
	});
});

suite("answerOf, fileResourceName, and missing/corrupt blob placeholders", () => {
	testCase(
		"disambiguates colliding resource names deterministically across all configured servers even while earlier servers are still connecting",
		() => {
			const reserved = new Set(["Docs"]);
			assert.equal(fileResourceName("Docs", "Docs_1a2b3c", reserved), "Docs_1a2b3c");
			reserved.add("Docs_1a2b3c");
			assert.equal(fileResourceName("Docs", "Docs_1a2b3c", reserved), "Docs_1a2b3c_2");
			reserved.add("Docs_1a2b3c_2");
			assert.equal(fileResourceName("Docs", "Docs_1a2b3c", reserved), "Docs_1a2b3c_3");
			assert.equal(fileResourceName("Other", "Other", reserved), "Other");

			// An earlier colliding server still connecting (no resources yet) still claims its deterministic slot so the
			// second server's resource-link hint stays identical before and after the first server connects.
			const connectingFirst = { server: { name: "Docs" }, hasResources: false };
			const readySecond = { server: { name: "Docs" }, hasResources: true };
			const beforeConnect = resolveFileResourceNames(
				[connectingFirst, readySecond],
				new Set(["Docs"]),
				new Set(["Docs"]),
			);
			const afterConnect = resolveFileResourceNames(
				[{ server: { name: "Docs" }, hasResources: true }, readySecond],
				new Set(["Docs"]),
				new Set(["Docs"]),
			);
			const firstName = beforeConnect.get(connectingFirst)?.name;
			const secondBefore = beforeConnect.get(readySecond)?.name;
			const secondAfter = afterConnect.get(readySecond)?.name;
			assert.ok(firstName !== undefined && secondBefore !== undefined);
			assert.notEqual(firstName, "Docs");
			assert.equal(secondBefore, `${firstName}_2`);
			assert.equal(secondAfter, secondBefore);
		},
	);

	testCase(
		"removes duplicate raw base64 across output and structuredOutput for media while preserving non-media binary blobs in structuredOutput",
		async () => {
			const media = new MemoryStorage().media;
			const pdfB64 = toBase64(PDF_BYTES);
			const smallPngB64 = toBase64(SMALL_PNG);
			const largePngB64 = toBase64(LARGE_PNG);
			const gzipB64 = toBase64(GZIP_BYTES);

			const answered = await answerOf(
				"docs",
				"fetch",
				{
					content: [
						{ type: "text", text: "Fetched artifacts" },
						{ type: "image", data: smallPngB64, mimeType: "image/png" },
						{ type: "image", data: largePngB64, mimeType: "image/png" },
						{
							type: "resource",
							resource: { uri: "docs://bundle.pdf", mimeType: "application/pdf", blob: pdfB64 },
						},
						{
							type: "resource",
							resource: { uri: "docs://archive.tar.gz", mimeType: "application/gzip", blob: gzipB64 },
						},
						{
							type: "resource_link",
							uri: "docs://extra.mp4",
							name: "extra.mp4",
							mimeType: "video/mp4",
							size: 2048,
						},
					],
				},
				{ media, readResourceTool: READ_MCP_RESOURCE_TOOL, issueHandle: makeHandleIssuer() },
			);

			const serializedOutput = JSON.stringify(answered.output);
			const serializedStructured = JSON.stringify(answered.structuredOutput);
			assert.ok(!serializedOutput.includes(smallPngB64), "small inline PNG base64 is not duplicated into output");
			assert.ok(
				serializedStructured.includes(smallPngB64),
				"small inline PNG stays accessible in structuredOutput for scripts and show()",
			);
			assert.ok(!serializedOutput.includes(pdfB64), "no raw PDF base64 in output");
			assert.ok(!serializedStructured.includes(pdfB64), "no raw PDF base64 in structuredOutput");
			assert.ok(!serializedOutput.includes(largePngB64), "no raw oversized PNG base64 in output");
			assert.ok(!serializedStructured.includes(largePngB64), "no raw oversized PNG base64 in structuredOutput");
			assert.ok(!serializedOutput.includes(gzipB64), "non-media gzip blob omitted from model-facing output");
			assert.ok(serializedStructured.includes(gzipB64), "non-media gzip blob preserved in structuredOutput");
			assert.ok(serializedOutput.includes(READ_MCP_RESOURCE_TOOL), "resource link names read_mcp_resource");
		},
	);

	testCase("projects deterministic placeholders when blobs are missing or corrupt", async () => {
		const media = new MemoryStorage().media;
		const pdfDesc = await media.put(PDF_BYTES, { mimeType: "application/pdf", filename: "missing.pdf" });
		const mp4Desc = await media.put(MP4_BYTES, { mimeType: "video/mp4" });
		const pngDesc = await media.put(LARGE_PNG, { mimeType: "image/png" });
		const wavDesc = await media.put(LARGE_WAV, { mimeType: "audio/wav" });

		const pdfStored: StoredMedia = {
			type: "document",
			filename: "missing.pdf",
			mimeType: pdfDesc.mimeType,
			blobRef: pdfDesc.ref,
			sha256: pdfDesc.sha256,
			size: pdfDesc.size,
		};
		const parts: PersistedContent[] = [
			pdfStored,
			{
				type: "video",
				mimeType: mp4Desc.mimeType,
				blobRef: mp4Desc.ref,
				sha256: mp4Desc.sha256,
				size: mp4Desc.size,
			},
			{
				type: "image",
				mimeType: pngDesc.mimeType,
				blobRef: pngDesc.ref,
				sha256: pngDesc.sha256,
				size: pngDesc.size,
			},
			{
				type: "audio",
				mimeType: wavDesc.mimeType,
				blobRef: wavDesc.ref,
				sha256: wavDesc.sha256,
				size: wavDesc.size,
			},
		];

		assert.equal(await media.gc({ olderThanMs: -1 }), 4);

		const missingProjected = await projectMediaContent(parts, media);
		assert.deepEqual(missingProjected, [
			{ type: "text", text: `[Document unavailable: missing blob ${pdfDesc.ref}]` },
			{ type: "text", text: `[Video unavailable: missing blob ${mp4Desc.ref}]` },
			{ type: "text", text: `[Image unavailable: missing blob ${pngDesc.ref}]` },
			{ type: "text", text: `[Audio unavailable: missing blob ${wavDesc.ref}]` },
		]);

		const corruptProjected = await projectMediaContent(parts, withCorruptVerify(media));
		assert.deepEqual(corruptProjected, [
			{ type: "text", text: `[Document unavailable: corrupt blob ${pdfDesc.ref}]` },
			{ type: "text", text: `[Video unavailable: corrupt blob ${mp4Desc.ref}]` },
			{ type: "text", text: `[Image unavailable: corrupt blob ${pngDesc.ref}]` },
			{ type: "text", text: `[Audio unavailable: corrupt blob ${wavDesc.ref}]` },
		]);
	});
});
