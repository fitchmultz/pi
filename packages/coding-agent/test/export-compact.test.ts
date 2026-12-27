import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { gunzipSync, gzipSync, zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { createAgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { exportFromFile } from "../src/core/export-html/index.ts";
import { batchJsonChunks } from "../src/core/session-archive.ts";
import {
	countExportStreamBytes,
	exportSessionToDataFile,
	generateJsonlChunks,
	generateJsonSessionChunks,
	MAX_V8_STRING_LENGTH,
	optimizeEntriesImagesLossless,
	parseByteSize,
	parseExportCommandArgs,
	parseExportedSessionFile,
	parseExportedSessionFileAsync,
	parseExportTarget,
	writeExportStream,
} from "../src/core/session-export.ts";
import { CURRENT_SESSION_VERSION, type SessionHeader, SessionManager } from "../src/core/session-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { loadSharp } from "../src/utils/sharp.ts";
import { claudeSonnet45 } from "./fixtures/models.ts";

function requireSharp() {
	const sharp = loadSharp();
	if (!sharp) {
		throw new Error("Expected sharp to be available");
	}
	return sharp;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function parseJsonRecord(raw: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(raw);
	if (!isRecord(parsed) || Array.isArray(parsed)) {
		throw new Error("Expected JSON object");
	}
	return parsed;
}

function expectString(value: unknown, label: string): string {
	if (typeof value !== "string") {
		throw new Error(`Expected string for ${label}`);
	}
	return value;
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value) || Array.isArray(value)) {
		throw new Error(`Expected object for ${label}`);
	}
	return value;
}

function expectArray(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) {
		throw new Error(`Expected array for ${label}`);
	}
	return value;
}

function expectImageTable(raw: string): Record<string, { mimeType: string; data: string }> {
	const parsed = parseJsonRecord(raw);
	const entries: Array<[string, { mimeType: string; data: string }]> = [];
	for (const [key, value] of Object.entries(parsed)) {
		const record = expectRecord(value, `imageTable.${key}`);
		entries.push([
			key,
			{
				mimeType: expectString(record.mimeType, `imageTable.${key}.mimeType`),
				data: expectString(record.data, `imageTable.${key}.data`),
			},
		]);
	}
	return Object.fromEntries(entries);
}

function expectMatchGroup(match: RegExpMatchArray | null, index: number, label: string): string {
	const group = match?.[index];
	if (group === undefined) {
		throw new Error(`Expected match group for ${label}`);
	}
	return group;
}

function expectViewerScript(html: string): { scripts: string[]; viewerScript: string } {
	const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
	const viewerScript = scripts.pop();
	if (viewerScript === undefined) {
		throw new Error("Expected viewer script");
	}
	return { scripts, viewerScript };
}

async function makeScreenshotPng(width: number, height: number, seed: number): Promise<Buffer> {
	const sharp = requireSharp();
	const rgba = Buffer.alloc(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			const block = (Math.floor(x / 16) + Math.floor(y / 16) + seed) % 4;
			let red = 236;
			if (block === 0) {
				red = 28;
			} else if (block === 1) {
				red = 64 + ((x + seed * 7) % 80);
			}
			rgba[i] = red;
			rgba[i + 1] = block === 2 ? 120 + ((y + seed * 11) % 64) : 36;
			rgba[i + 2] = block === 3 ? 210 : 48 + ((x ^ y) % 32);
			rgba[i + 3] = 255;
		}
	}
	return sharp(rgba, { raw: { width, height, channels: 4 } })
		.png({ compressionLevel: 1 })
		.toBuffer();
}

async function makeNoisyPng(width: number, height: number, seed: number): Promise<Buffer> {
	const sharp = requireSharp();
	const rgba = Buffer.alloc(width * height * 4);
	let state = (seed * 2654435761) >>> 0;
	for (let i = 0; i < rgba.length; i += 4) {
		state = (state * 1664525 + 1013904223) >>> 0;
		rgba[i] = state & 0xff;
		rgba[i + 1] = (state >>> 8) & 0xff;
		rgba[i + 2] = (state >>> 16) & 0xff;
		rgba[i + 3] = 255;
	}
	return sharp(rgba, { raw: { width, height, channels: 4 } })
		.png({ compressionLevel: 6 })
		.toBuffer();
}

function writeSessionJsonl(path: string, cwd: string, entries: object[]): void {
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: "compact-export-test",
		timestamp: "2026-11-30T00:00:00.000Z",
		cwd,
	};
	writeFileSync(path, `${[header, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
}

describe("compact lossless session exports", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("parses export targets, byte sizes, /export command arguments, and CLI --max-size", () => {
		expect(parseExportTarget()).toEqual({ format: "html", compression: "none", basePath: "" });
		expect(parseExportTarget("out.html")).toEqual({ format: "html", compression: "none", basePath: "out" });
		expect(parseExportTarget("out.html.gz")).toEqual({ format: "html", compression: "gzip", basePath: "out" });
		expect(parseExportTarget("out.html.zst")).toEqual({ format: "html", compression: "zstd", basePath: "out" });
		expect(parseExportTarget("out.json")).toEqual({ format: "json", compression: "none", basePath: "out" });
		expect(parseExportTarget("out.json.gz")).toEqual({ format: "json", compression: "gzip", basePath: "out" });
		expect(parseExportTarget("out.json.zst")).toEqual({ format: "json", compression: "zstd", basePath: "out" });
		expect(parseExportTarget("out.jsonl")).toEqual({ format: "jsonl", compression: "none", basePath: "out" });
		expect(parseExportTarget("out.jsonl.gz")).toEqual({ format: "jsonl", compression: "gzip", basePath: "out" });
		expect(parseExportTarget("out.jsonl.zst")).toEqual({ format: "jsonl", compression: "zstd", basePath: "out" });

		expect(parseByteSize("10MB")).toBe(10_000_000);
		expect(parseByteSize("10MiB")).toBe(10 * 1024 * 1024);
		expect(parseByteSize("500KB")).toBe(500_000);
		expect(parseByteSize("256KiB")).toBe(256 * 1024);
		expect(parseByteSize("4096")).toBe(4096);
		expect(() => parseByteSize("0")).toThrow(/Invalid --max-size/);
		expect(() => parseByteSize("nope")).toThrow(/Invalid --max-size/);

		expect(parseExportCommandArgs("/export")).toEqual({});
		expect(parseExportCommandArgs('/export "my session.json" --max-size 10MB')).toEqual({
			outputPath: "my session.json",
			maxSizeBytes: 10_000_000,
		});
		expect(parseExportCommandArgs("/export --max-size=5MiB out.html.gz")).toEqual({
			outputPath: "out.html.gz",
			maxSizeBytes: 5 * 1024 * 1024,
		});
		expect(() => parseExportCommandArgs("/export --unknown")).toThrow(/Unknown option/);

		const cliOk = parseArgs(["--export", "in.jsonl", "out.json.zst", "--max-size", "10MB"]);
		expect(cliOk.export).toBe("in.jsonl");
		expect(cliOk.messages).toEqual(["out.json.zst"]);
		expect(cliOk.maxSize).toBe("10MB");
		expect(cliOk.diagnostics).toEqual([]);

		const cliMissingExport = parseArgs(["--max-size", "10MB"]);
		expect(cliMissingExport.diagnostics.some((d) => d.message.includes("--export"))).toBe(true);
	});

	it("deduplicates images into single-encoded session-images, losslessly converts legacy PNGs, gzips session-data, and hydrates via real DecompressionStream", async () => {
		initTheme("dark");
		const dir = mkdtempSync(join(tmpdir(), "pi-export-html-compact-"));
		tempDirs.push(dir);
		const sharp = requireSharp();

		const legacyPng = await makeScreenshotPng(320, 240, 3);
		const pngBase64 = legacyPng.toString("base64");
		const longText = "Repeating transcript text for gzip verification. ".repeat(400);

		const sessionPath = join(dir, "legacy.jsonl");
		writeSessionJsonl(sessionPath, dir, [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-30T00:00:01.000Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: longText },
						{ type: "image", data: pngBase64, mimeType: "image/png" },
					],
					timestamp: 1,
				},
			},
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: "2026-11-30T00:00:02.000Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "Same screenshot again" },
						{ type: "image", data: pngBase64, mimeType: "image/png" },
					],
					timestamp: 2,
				},
			},
		]);

		const htmlPath = await exportFromFile(sessionPath, join(dir, "out.html"));
		const html = readFileSync(htmlPath, "utf8");

		// 1. Session JSON is gzip-compressed in <script id="session-data" ... data-encoding="gzip">
		const dataMatch = html.match(
			/<script id="session-data" type="application\/json" data-encoding="gzip">([^<]+)<\/script>/,
		);
		const encodedData = expectMatchGroup(dataMatch, 1, "session-data");
		const decodedSession = parseJsonRecord(gunzipSync(Buffer.from(encodedData, "base64")).toString("utf8"));
		const decodedEntries = expectArray(decodedSession.entries, "decodedSession.entries");
		// Image blocks inside session-data reference the deduplicated table instead of repeating base64 bytes.
		const ref0 = expectRecord(
			expectArray(
				expectRecord(expectRecord(decodedEntries[0], "entry0").message, "entry0.message").content,
				"entry0.content",
			)[1],
			"ref0",
		);
		const ref1 = expectRecord(
			expectArray(
				expectRecord(expectRecord(decodedEntries[1], "entry1").message, "entry1.message").content,
				"entry1.content",
			)[1],
			"ref1",
		);
		expect(ref0.imageRef).toBe("i0");
		expect(ref1.imageRef).toBe("i0");
		expect(ref0.data).toBeUndefined();

		// 2. <script id="session-images"> holds exactly ONE deduplicated, losslessly compressed WebP entry.
		const imagesMatch = html.match(/<script id="session-images" type="application\/json">([^<]+)<\/script>/);
		const rawImages = expectMatchGroup(imagesMatch, 1, "session-images");
		const imageTable = expectImageTable(rawImages);
		expect(Object.keys(imageTable)).toEqual(["i0"]);
		expect(imageTable.i0.mimeType).toBe("image/webp");
		const exportedBytes = Buffer.from(imageTable.i0.data, "base64");
		expect(exportedBytes.byteLength).toBeLessThan(legacyPng.byteLength);

		// Pixel-exact lossless verification
		const [origPixels, exportedPixels] = await Promise.all([
			sharp(legacyPng).ensureAlpha().raw().toBuffer(),
			sharp(exportedBytes).ensureAlpha().raw().toBuffer(),
		]);
		expect(exportedPixels.equals(origPixels)).toBe(true);

		// 3. Real template.js execution with WHATWG DecompressionStream('gzip') decompresses and hydrates images
		const { scripts, viewerScript } = expectViewerScript(html);
		const vmContext = createContext({
			atob,
			Blob,
			TextDecoder,
			URLSearchParams,
			DecompressionStream,
			Response,
			document: {
				getElementById: (id: string) => {
					if (id === "session-data") {
						return {
							textContent: encodedData,
							getAttribute: (name: string) => (name === "data-encoding" ? "gzip" : null),
						};
					}
					if (id === "session-images") {
						return { textContent: rawImages };
					}
					return null;
				},
				querySelector: () => null,
			},
			window: { location: { search: "" } },
		});
		for (const vendor of scripts) {
			runInContext(vendor, vmContext);
		}
		const viewer = expectRecord(
			await runInContext(
				viewerScript.replace(
					"let treeNodeMap = null;",
					"let treeNodeMap = null; return { entries, renderMessageImages };",
				),
				vmContext,
			),
			"viewer",
		);
		const viewerEntries = expectArray(viewer.entries, "viewer.entries");
		const content0 = expectArray(
			expectRecord(expectRecord(viewerEntries[0], "viewer.entries[0]").message, "viewer.message0").content,
			"viewer.content0",
		);
		const content1 = expectArray(
			expectRecord(expectRecord(viewerEntries[1], "viewer.entries[1]").message, "viewer.message1").content,
			"viewer.content1",
		);
		expect(expectRecord(content0[1], "content0[1]").data).toBe(imageTable.i0.data);
		expect(expectRecord(content1[1], "content1[1]").data).toBe(imageTable.i0.data);
		const renderMessageImages = viewer.renderMessageImages;
		if (typeof renderMessageImages !== "function") {
			throw new Error("Expected renderMessageImages function");
		}
		expect(Reflect.apply(renderMessageImages, viewer, [content0])).toContain(
			`data:image/webp;base64,${imageTable.i0.data}`,
		);
	});

	it("writes valid JSON (not HTML) for .json exports, supports .gz/.zst compression, and round-trips through /import and exportFromFile", async () => {
		initTheme("dark");
		const dir = mkdtempSync(join(tmpdir(), "pi-export-formats-"));
		tempDirs.push(dir);
		const sessionDir = join(dir, "sessions");

		const sm = SessionManager.create(dir, sessionDir);
		const legacyPng = await makeScreenshotPng(160, 120, 7);
		sm.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "Check screenshot" },
				{ type: "image", data: legacyPng.toString("base64"), mimeType: "image/png" },
			],
			timestamp: 1000,
		});
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Looks good." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1001,
		});

		// Export to .json, .json.gz, .json.zst, .jsonl.gz, .jsonl.zst, .html.gz, .html.zst
		const jsonPath = await exportSessionToDataFile(sm, join(dir, "out.json"));
		const jsonGzPath = await exportSessionToDataFile(sm, join(dir, "out.json.gz"));
		const jsonZstPath = await exportSessionToDataFile(sm, join(dir, "out.json.zst"));
		const jsonlGzPath = await exportSessionToDataFile(sm, join(dir, "out.jsonl.gz"));
		const jsonlZstPath = await exportSessionToDataFile(sm, join(dir, "out.jsonl.zst"));
		const htmlGzPath = await exportFromFile(jsonZstPath, join(dir, "from-zst.html.gz"));
		const htmlZstPath = await exportFromFile(jsonPath, join(dir, "from-json.html.zst"));

		// Verify .json is valid JSON (NOT HTML!) with lossless WebP image
		const parsedJson = parseJsonRecord(readFileSync(jsonPath, "utf8"));
		const parsedHeader = expectRecord(parsedJson.header, "parsedJson.header");
		const parsedEntries = expectArray(parsedJson.entries, "parsedJson.entries");
		expect(parsedHeader.type).toBe("session");
		expect(parsedEntries).toHaveLength(2);
		const firstImage = expectRecord(
			expectArray(
				expectRecord(expectRecord(parsedEntries[0], "parsedEntries[0]").message, "message").content,
				"content",
			)[1],
			"firstImage",
		);
		expect(firstImage.mimeType).toBe("image/webp");
		expect(parsedJson.leafId).toBeTruthy();

		// Verify .gz and .zst container compression actually compresses and decompresses cleanly
		expect(readFileSync(jsonGzPath).subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
		expect(readFileSync(jsonZstPath).subarray(0, 4)).toEqual(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
		expect(gunzipSync(readFileSync(htmlGzPath)).toString("utf8")).toContain("<!DOCTYPE html>");
		expect(zstdDecompressSync(readFileSync(htmlZstPath)).toString("utf8")).toContain("<!DOCTYPE html>");

		// Every structured format parses identically
		for (const p of [jsonPath, jsonGzPath, jsonZstPath, jsonlGzPath, jsonlZstPath]) {
			const entries = parseExportedSessionFile(p);
			expect(entries).toHaveLength(3); // header + 2 messages
			expect(entries[0].type).toBe("session");
		}

		// Re-exporting a compressed `.json.zst` archive to `.json` preserves the archived header cwd and id
		const reexportedPath = await exportFromFile(jsonZstPath, join(dir, "roundtrip.json"));
		const reexportedDoc = parseJsonRecord(readFileSync(reexportedPath, "utf8"));
		const reexportedHeader = expectRecord(reexportedDoc.header, "reexportedDoc.header");
		expect(reexportedHeader.cwd).toBe(parsedHeader.cwd);
		expect(reexportedHeader.id).toBe(parsedHeader.id);

		// Optional SessionHeader metadata (parentSession, cacheSessionId) survives `.json` export
		const forkedJsonl = join(dir, "forked.jsonl");
		writeFileSync(
			forkedJsonl,
			`${[
				{
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id: "forked-id",
					timestamp: "2026-11-30T00:00:00.000Z",
					cwd: dir,
					parentSession: "/tmp/parent-session.jsonl",
					cacheSessionId: "cache-affinity-123",
				},
				{
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-11-30T00:00:01.000Z",
					message: { role: "user", content: "hello", timestamp: 1 },
				},
			]
				.map((e) => JSON.stringify(e))
				.join("\n")}\n`,
			"utf8",
		);
		const forkedOut = await exportFromFile(forkedJsonl, join(dir, "forked.json"));
		const forkedHeader = expectRecord(parseJsonRecord(readFileSync(forkedOut, "utf8")).header, "forkedDoc.header");
		expect(forkedHeader.parentSession).toBe("/tmp/parent-session.jsonl");
		expect(forkedHeader.cacheSessionId).toBe("cache-affinity-123");

		// Multi-line JSONL content stored in a `.json`-named file remains readable
		const jsonlNamedJson = join(dir, "renamed-jsonl.json");
		writeFileSync(jsonlNamedJson, readFileSync(forkedJsonl, "utf8"), "utf8");
		expect(parseExportedSessionFile(jsonlNamedJson)).toHaveLength(2);
		const exportedFromRenamed = await exportFromFile(jsonlNamedJson, join(dir, "from-renamed.html"));
		expect(readFileSync(exportedFromRenamed, "utf8")).toContain("<!DOCTYPE html>");

		// Non-PNG assets are not decoded into retained Buffers on the default optimization path
		const exportedEntries = parseExportedSessionFile(jsonPath);
		if (exportedEntries.length < 2) {
			throw new Error("Expected exported session entry");
		}
		const webpEntry = exportedEntries[1];
		if (webpEntry.type === "session") {
			throw new Error("Expected non-header session entry");
		}
		const opt = await optimizeEntriesImagesLossless([webpEntry]);
		expect(opt.assets).toHaveLength(1);
		expect("sourceBytes" in opt.assets[0]).toBe(false);
		expect(typeof opt.assets[0].sourceData).toBe("string");

		// Non-session JSON and compressed HTML files are rejected instead of generating a blank session
		const foreignJson = join(dir, "foreign.json");
		writeFileSync(foreignJson, JSON.stringify({ foo: 1 }), "utf8");
		await expect(exportFromFile(foreignJson, join(dir, "foreign.html"))).rejects.toThrow(
			/Invalid or empty session file/,
		);
		await expect(exportFromFile(htmlGzPath, join(dir, "rehtml.html"))).rejects.toThrow(
			/Invalid or empty session file/,
		);

		// Round-trip .json.zst through AgentSessionRuntime.importFromJsonl (backing /import)
		const importDir = join(dir, "imported-sessions");
		const runtime = await createAgentSessionRuntime(
			async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
				const services = await createAgentSessionServices({
					cwd,
					agentDir,
					resourceLoaderOptions: {
						noExtensions: true,
						noSkills: true,
						noPromptTemplates: true,
						noThemes: true,
					},
				});
				const created = await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: claudeSonnet45,
				});
				return {
					...created,
					services,
					diagnostics: services.diagnostics,
				};
			},
			{
				cwd: dir,
				agentDir: join(dir, "agent"),
				sessionManager: SessionManager.create(dir, importDir),
			},
		);
		try {
			const imported = await runtime.importFromJsonl(jsonZstPath);
			expect(imported.cancelled).toBe(false);
			expect(runtime.session.sessionFile?.endsWith(".jsonl")).toBe(true);
			const importedMessages = runtime.session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "message");
			expect(importedMessages).toHaveLength(2);
		} finally {
			await runtime.dispose();
		}
	});

	it.each(["json.gz", "json.zst", "jsonl.gz", "jsonl.zst"])(
		"matches unbatched %s bytes and the exact compressed size limit across large and small records",
		async (suffix) => {
			const dir = mkdtempSync(join(tmpdir(), "pi-export-batches-"));
			tempDirs.push(dir);
			// Keep the regenerated export header identical to the original session header.
			vi.useFakeTimers({ toFake: ["Date"] });
			onTestFinished(() => {
				vi.useRealTimers();
			});
			const manager = SessionManager.inMemory(dir);
			for (let i = 0; i < 300; i++) {
				manager.appendMessage({ role: "user", timestamp: i, content: "界🌍\n".repeat(i === 180 ? 40000 : 220) });
			}
			const output = join(dir, `out.${suffix}`);
			const { compression, format } = parseExportTarget(output);
			const header = manager.getHeader();
			if (!header) {
				throw new Error("Expected session header");
			}
			const entries = manager.getNormalizedBranch();
			const chunks =
				format === "json"
					? generateJsonSessionChunks({ header, entries, leafId: manager.getLeafId() })
					: generateJsonlChunks([header, ...entries]);
			const unbatched = [...chunks];
			const unbatchedBytes = await countExportStreamBytes(unbatched, compression);
			const maxSizeBytes = await countExportStreamBytes(batchJsonChunks(unbatched), compression);
			expect(maxSizeBytes).toBeLessThanOrEqual(unbatchedBytes);
			await exportSessionToDataFile(manager, output, { maxSizeBytes });
			const compressed = readFileSync(output);
			expect(compressed.byteLength).toBe(maxSizeBytes);
			const decoded = compression === "gzip" ? gunzipSync(compressed) : zstdDecompressSync(compressed);
			expect(decoded.equals(Buffer.from(unbatched.join("")))).toBe(true);
			await expect(exportSessionToDataFile(manager, output, { maxSizeBytes: maxSizeBytes - 1 })).rejects.toThrow(
				"Cannot fit export within",
			);
		},
	);

	it("keeps lossless output under --max-size, shrinks largest images only when needed, and fails clearly when impossible", async () => {
		initTheme("dark");
		const dir = mkdtempSync(join(tmpdir(), "pi-export-max-size-"));
		tempDirs.push(dir);

		const bigNoisy = await makeNoisyPng(1200, 1200, 1);
		const smallUi = await makeScreenshotPng(120, 120, 2);
		const sessionPath = join(dir, "big.jsonl");
		writeSessionJsonl(sessionPath, dir, [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-30T00:00:01.000Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "Big noisy photo + small UI shot" },
						{ type: "image", data: bigNoisy.toString("base64"), mimeType: "image/png" },
						{ type: "image", data: smallUi.toString("base64"), mimeType: "image/png" },
					],
					timestamp: 1,
				},
			},
		]);

		// Lossless export first
		const losslessPath = await exportFromFile(sessionPath, join(dir, "lossless.json"));
		const losslessSize = readFileSync(losslessPath).byteLength;
		expect(losslessSize).toBeGreaterThan(200_000);

		// Generous --max-size keeps lossless output untouched (byte-identical)
		const generousPath = await exportFromFile(sessionPath, {
			outputPath: join(dir, "generous.json"),
			maxSizeBytes: losslessSize + 1024,
		});
		expect(readFileSync(generousPath).byteLength).toBe(losslessSize);

		// Near-cap --max-size (>1 MiB budget below lossless size) uses base64 units and stays close
		// to the cap instead of dropping to the 1 MiB fixed tier or over-shrinking by ~31%
		const nearCap = Math.floor(losslessSize * 0.5);
		const nearCapPath = await exportFromFile(sessionPath, {
			outputPath: join(dir, "near-cap.json"),
			maxSizeBytes: nearCap,
		});
		const nearCapSize = readFileSync(nearCapPath).byteLength;
		expect(nearCapSize).toBeLessThanOrEqual(nearCap);
		expect(nearCapSize).toBeGreaterThan(Math.floor(nearCap * 0.75));

		// Compressed `.json.gz` near-cap --max-size converts output bytes via measured ratio so it
		// fits cleanly without falling back to the 1 MiB fixed tier
		const losslessGzSize = readFileSync(await exportFromFile(sessionPath, join(dir, "lossless.json.gz"))).byteLength;
		const nearCapGz = Math.floor(losslessGzSize * 0.55);
		const nearCapGzPath = await exportFromFile(sessionPath, {
			outputPath: join(dir, "near-cap.json.gz"),
			maxSizeBytes: nearCapGz,
		});
		const nearCapGzSize = readFileSync(nearCapGzPath).byteLength;
		expect(nearCapGzSize).toBeLessThanOrEqual(nearCapGz);
		expect(nearCapGzSize).toBeGreaterThan(Math.floor(nearCapGz * 0.75));

		// Tight --max-size shrinks the large noisy image while fitting under budget
		const tightCap = 120_000;
		const tightPath = await exportFromFile(sessionPath, {
			outputPath: join(dir, "tight.json"),
			maxSizeBytes: tightCap,
		});
		const tightBytes = readFileSync(tightPath);
		expect(tightBytes.byteLength).toBeLessThanOrEqual(tightCap);
		const tightDoc = parseJsonRecord(tightBytes.toString("utf8"));
		const tightEntries = expectArray(tightDoc.entries, "tightDoc.entries");
		const tightSmallImage = expectRecord(
			expectArray(
				expectRecord(expectRecord(tightEntries[0], "tightEntries[0]").message, "message").content,
				"content",
			)[2],
			"tightSmallImage",
		);
		// Small UI image stayed lossless WebP while big noisy image shrunk to fit.
		expect(tightSmallImage.mimeType).toBe("image/webp");

		// Impossible --max-size throws a clear actionable error rather than corrupting text
		await expect(
			exportFromFile(sessionPath, {
				outputPath: join(dir, "impossible.json"),
				maxSizeBytes: 50,
			}),
		).rejects.toThrow(/Cannot fit export within/);
	}, 30_000);

	it("optimizes, deduplicates, hydrates, and caps context_edit replacement images across exports", async () => {
		initTheme("dark");
		const dir = mkdtempSync(join(tmpdir(), "pi-export-context-edit-images-"));
		tempDirs.push(dir);
		const sharp = requireSharp();

		const legacyPng = await makeScreenshotPng(320, 240, 9);
		const pngBase64 = legacyPng.toString("base64");
		const sessionPath = join(dir, "context-edit.jsonl");
		writeSessionJsonl(sessionPath, dir, [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-30T00:00:01.000Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "Original message" },
						{ type: "image", data: pngBase64, mimeType: "image/png" },
					],
					timestamp: 1,
				},
			},
			{
				type: "context_edit",
				id: "e1",
				parentId: "m1",
				timestamp: "2026-11-30T00:00:02.000Z",
				targetId: "m1",
				replacement: {
					content: [
						{ type: "text", text: "Edited context with same screenshot" },
						{ type: "image", data: pngBase64, mimeType: "image/png" },
					],
				},
			},
		]);

		// 1. JSON export losslessly converts PNG inside context_edit.replacement.content to WebP.
		const jsonPath = await exportFromFile(sessionPath, join(dir, "out.json"));
		const jsonDoc = parseJsonRecord(readFileSync(jsonPath, "utf8"));
		const jsonEntries = expectArray(jsonDoc.entries, "jsonDoc.entries");
		const editImage = expectRecord(
			expectArray(
				expectRecord(expectRecord(jsonEntries[1], "jsonEntries[1]").replacement, "replacement").content,
				"content",
			)[1],
			"editImage",
		);
		const editImageData = expectString(editImage.data, "editImage.data");
		expect(editImage.mimeType).toBe("image/webp");
		const [origPixels, exportedPixels] = await Promise.all([
			sharp(legacyPng).ensureAlpha().raw().toBuffer(),
			sharp(Buffer.from(editImageData, "base64")).ensureAlpha().raw().toBuffer(),
		]);
		expect(exportedPixels.equals(origPixels)).toBe(true);

		// 2. HTML export deduplicates message + context_edit images into one table entry and hydrates in template.js.
		const htmlPath = await exportFromFile(sessionPath, join(dir, "out.html"));
		const html = readFileSync(htmlPath, "utf8");
		const dataMatch = html.match(
			/<script id="session-data" type="application\/json"(?: data-encoding="(gzip)")?>([^<]+)<\/script>/,
		);
		const encodedData = expectMatchGroup(dataMatch, 2, "session-data");
		const dataEncoding = dataMatch?.[1];
		const rawData = Buffer.from(encodedData, "base64");
		const decodedSession = parseJsonRecord(
			(dataEncoding === "gzip" ? gunzipSync(rawData) : rawData).toString("utf8"),
		);
		const decodedEntries = expectArray(decodedSession.entries, "decodedSession.entries");
		const decodedEditImage = expectRecord(
			expectArray(
				expectRecord(expectRecord(decodedEntries[1], "decodedEntries[1]").replacement, "replacement").content,
				"content",
			)[1],
			"decodedEditImage",
		);
		expect(decodedEditImage.imageRef).toBe("i0");
		expect(decodedEditImage.data).toBeUndefined();

		const imagesMatch = html.match(/<script id="session-images" type="application\/json">([^<]+)<\/script>/);
		const rawImages = expectMatchGroup(imagesMatch, 1, "session-images");
		const imageTable = expectImageTable(rawImages);
		expect(Object.keys(imageTable)).toEqual(["i0"]);

		const { scripts, viewerScript } = expectViewerScript(html);
		const vmContext = createContext({
			atob,
			Blob,
			TextDecoder,
			URLSearchParams,
			DecompressionStream,
			Response,
			document: {
				getElementById: (id: string) => {
					if (id === "session-data") {
						return {
							textContent: encodedData,
							getAttribute: (name: string) => (name === "data-encoding" ? (dataEncoding ?? null) : null),
						};
					}
					if (id === "session-images") {
						return { textContent: rawImages };
					}
					return null;
				},
				querySelector: () => null,
			},
			window: { location: { search: "" } },
		});
		for (const vendor of scripts) {
			runInContext(vendor, vmContext);
		}
		const viewer = expectRecord(
			await runInContext(
				viewerScript.replace("let treeNodeMap = null;", "let treeNodeMap = null; return { entries };"),
				vmContext,
			),
			"viewer",
		);
		const viewerEntries = expectArray(viewer.entries, "viewer.entries");
		const hydratedEditImage = expectRecord(
			expectArray(
				expectRecord(expectRecord(viewerEntries[1], "viewerEntries[1]").replacement, "replacement").content,
				"content",
			)[1],
			"hydratedEditImage",
		);
		expect(hydratedEditImage.data).toBe(imageTable.i0.data);

		// 3. --max-size shrinks a large image that exists ONLY in a context_edit replacement.
		const bigNoisy = await makeNoisyPng(800, 800, 11);
		const onlyEditSessionPath = join(dir, "only-edit.jsonl");
		writeSessionJsonl(onlyEditSessionPath, dir, [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-30T00:00:01.000Z",
				message: { role: "user", content: "placeholder", timestamp: 1 },
			},
			{
				type: "context_edit",
				id: "e1",
				parentId: "m1",
				timestamp: "2026-11-30T00:00:02.000Z",
				targetId: "m1",
				replacement: {
					content: [
						{ type: "text", text: "Replaced with big image" },
						{ type: "image", data: bigNoisy.toString("base64"), mimeType: "image/png" },
					],
				},
			},
		]);
		const cappedPath = await exportFromFile(onlyEditSessionPath, {
			outputPath: join(dir, "only-edit-capped.json"),
			maxSizeBytes: 80_000,
		});
		expect(readFileSync(cappedPath).byteLength).toBeLessThanOrEqual(80_000);
	});

	it("fits feasible --max-size budgets when per-image fair share is below 24 KiB", async () => {
		initTheme("dark");
		const dir = mkdtempSync(join(tmpdir(), "pi-export-sub-24k-"));
		tempDirs.push(dir);

		const noisy1 = await makeNoisyPng(600, 600, 21);
		const noisy2 = await makeNoisyPng(600, 600, 22);
		const noisy3 = await makeNoisyPng(600, 600, 23);
		const noisy4 = await makeNoisyPng(600, 600, 24);

		const singlePath = join(dir, "single.jsonl");
		writeSessionJsonl(singlePath, dir, [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-30T00:00:01.000Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "Single noisy image" },
						{ type: "image", data: noisy1.toString("base64"), mimeType: "image/png" },
					],
					timestamp: 1,
				},
			},
		]);
		const singleCapped = await exportFromFile(singlePath, {
			outputPath: join(dir, "single-14k.json"),
			maxSizeBytes: 14_000,
		});
		expect(readFileSync(singleCapped).byteLength).toBeLessThanOrEqual(14_000);

		const multiPath = join(dir, "multi.jsonl");
		writeSessionJsonl(multiPath, dir, [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-30T00:00:01.000Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "Four noisy images" },
						{ type: "image", data: noisy1.toString("base64"), mimeType: "image/png" },
						{ type: "image", data: noisy2.toString("base64"), mimeType: "image/png" },
						{ type: "image", data: noisy3.toString("base64"), mimeType: "image/png" },
						{ type: "image", data: noisy4.toString("base64"), mimeType: "image/png" },
					],
					timestamp: 1,
				},
			},
		]);
		const multiCapped = await exportFromFile(multiPath, {
			outputPath: join(dir, "multi-48k.json"),
			maxSizeBytes: 48_000,
		});
		expect(readFileSync(multiCapped).byteLength).toBeLessThanOrEqual(48_000);

		const multiGzCapped = await exportFromFile(multiPath, {
			outputPath: join(dir, "multi-36k.json.gz"),
			maxSizeBytes: 36_000,
		});
		expect(readFileSync(multiGzCapped).byteLength).toBeLessThanOrEqual(36_000);
	});

	it("hydrates multi-chunk session-data and session-images scripts in template.js and round-trips >128 MiB JSON/JSONL archives without MAX_STRING_LENGTH overflow", async () => {
		initTheme("dark");
		const dir = mkdtempSync(join(tmpdir(), "pi-export-large-chunks-"));
		tempDirs.push(dir);

		// 1. Verify template.js merges multiple data-session-images and data-session-data-chunk scripts
		const baseHtmlPath = join(dir, "base.html");
		const baseJsonlPath = join(dir, "base.jsonl");
		writeSessionJsonl(baseJsonlPath, dir, [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-12-10T00:00:01.000Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "first chunk entry" },
						{ type: "image", data: Buffer.from("img0").toString("base64"), mimeType: "image/jpeg" },
					],
					timestamp: 1,
				},
			},
		]);
		await exportFromFile(baseJsonlPath, baseHtmlPath);
		const html = readFileSync(baseHtmlPath, "utf8");
		const { scripts, viewerScript } = expectViewerScript(html);

		const primarySession = {
			header: { type: "session", version: 3, id: "chunked", timestamp: "2026-12-10T00:00:00.000Z", cwd: dir },
			entries: [
				{
					type: "message",
					id: "e1",
					parentId: null,
					timestamp: "2026-12-10T00:00:01.000Z",
					message: {
						role: "user",
						content: [{ type: "image", imageRef: "i0", mimeType: "image/jpeg" }],
						timestamp: 1,
					},
				},
			],
			leafId: "e2",
			renderedTools: { tc1: { callHtml: "<div>call1</div>" } },
		};
		const overflowSession = {
			entries: [
				{
					type: "message",
					id: "e2",
					parentId: "e1",
					timestamp: "2026-12-10T00:00:02.000Z",
					message: {
						role: "user",
						content: [{ type: "image", imageRef: "i1", mimeType: "image/webp" }],
						timestamp: 2,
					},
				},
			],
			renderedTools: { tc2: { callHtml: "<div>call2</div>" } },
		};
		const primaryGzB64 = gzipSync(Buffer.from(JSON.stringify(primarySession), "utf8")).toString("base64");
		const overflowGzB64 = gzipSync(Buffer.from(JSON.stringify(overflowSession), "utf8")).toString("base64");

		const vmContext = createContext({
			atob,
			Blob,
			TextDecoder,
			URLSearchParams,
			DecompressionStream,
			Response,
			document: {
				getElementById: (id: string) => {
					if (id === "session-data") {
						return {
							textContent: primaryGzB64,
							getAttribute: (name: string) => (name === "data-encoding" ? "gzip" : null),
						};
					}
					if (id === "session-images") {
						return { textContent: JSON.stringify({ i0: { mimeType: "image/jpeg", data: "QUFB" } }) };
					}
					return null;
				},
				querySelector: () => null,
				querySelectorAll: (selector: string) => {
					if (selector === "script[data-session-images]") {
						return [{ textContent: JSON.stringify({ i1: { mimeType: "image/webp", data: "QkJC" } }) }];
					}
					if (selector === "script[data-session-data-chunk]") {
						return [
							{
								textContent: overflowGzB64,
								getAttribute: (name: string) => (name === "data-encoding" ? "gzip" : null),
							},
						];
					}
					return [];
				},
			},
			window: { location: { search: "" } },
		});
		for (const vendor of scripts) {
			runInContext(vendor, vmContext);
		}
		const viewer = expectRecord(
			await runInContext(
				viewerScript.replace(
					"let treeNodeMap = null;",
					"let treeNodeMap = null; return { entries, renderedTools };",
				),
				vmContext,
			),
			"viewer",
		);
		const viewerEntries = expectArray(viewer.entries, "viewer.entries");
		const entry0 = expectRecord(viewerEntries[0], "viewerEntries[0]");
		const entry1 = expectRecord(viewerEntries[1], "viewerEntries[1]");
		expect(viewerEntries.map((entry) => expectRecord(entry, "viewerEntry").id)).toEqual(["e1", "e2"]);
		expect(
			expectRecord(expectArray(expectRecord(entry0.message, "entry0.message").content, "content")[0], "img0").data,
		).toBe("QUFB");
		expect(
			expectRecord(expectArray(expectRecord(entry1.message, "entry1.message").content, "content")[0], "img1").data,
		).toBe("QkJC");
		expect(Object.keys(isRecord(viewer.renderedTools) ? viewer.renderedTools : {})).toEqual(["tc1", "tc2"]);

		// 2. Verify streaming JSONL export + parseExportedSessionFileAsync round-trips past V8's
		// exact MAX_STRING_LENGTH (536,870,888 chars) without ERR_STRING_TOO_LONG, while single-object
		// .json export fails fast past MAX_V8_STRING_LENGTH directing users to .jsonl / .html.
		const chunkLen = 16 * 1024 * 1024;
		const entryCount = Math.floor(MAX_V8_STRING_LENGTH / chunkLen) + 2; // >544 MiB > MAX_V8_STRING_LENGTH
		const bigChunk = "A".repeat(chunkLen);
		const header = {
			type: "session" as const,
			version: 3,
			id: "large-stream-test",
			timestamp: "2026-12-10T00:00:00.000Z",
			cwd: dir,
		};
		const largeEntries = Array.from({ length: entryCount }, (_, idx) => ({
			type: "message" as const,
			id: `le-${idx}`,
			parentId: idx === 0 ? null : `le-${idx - 1}`,
			timestamp: "2026-12-10T00:00:01.000Z",
			message: {
				role: "user" as const,
				content: `日本語 🚀 "quoted" \\backslash\\ ${idx} ${bigChunk}`,
				timestamp: idx + 1,
			},
		}));

		const oversizedJsonlGzPath = join(dir, "oversized.jsonl.gz");
		await writeExportStream(oversizedJsonlGzPath, generateJsonlChunks([header, ...largeEntries]), "gzip");
		const parsedJsonl = await parseExportedSessionFileAsync(oversizedJsonlGzPath);
		expect(parsedJsonl).toHaveLength(entryCount + 1);
		expect(parsedJsonl[0]).toEqual(header);
		const lastParsed = parsedJsonl[entryCount];
		expect(lastParsed.type === "message" ? lastParsed.id : undefined).toBe(`le-${entryCount - 1}`);
		const firstMessage = parsedJsonl[1];
		expect(
			firstMessage.type === "message" &&
				firstMessage.message.role === "user" &&
				typeof firstMessage.message.content === "string"
				? firstMessage.message.content.startsWith('日本語 🚀 "quoted" \\backslash\\ 0 ')
				: false,
		).toBe(true);

		// Single-object .json rejects payloads past V8's single-string JSON.parse limit with a clear error.
		expect(() => {
			for (const _chunk of generateJsonSessionChunks({
				header,
				entries: largeEntries,
				leafId: `le-${entryCount - 1}`,
			})) {
				// consume generator until size guard throws
			}
		}).toThrow(/export as \.jsonl/);
	}, 30_000);
});
