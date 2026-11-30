import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { createAgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { exportFromFile } from "../src/core/export-html/index.ts";
import {
	exportSessionToDataFile,
	optimizeEntriesImagesLossless,
	parseByteSize,
	parseExportCommandArgs,
	parseExportedSessionFile,
	parseExportTarget,
} from "../src/core/session-export.ts";
import { CURRENT_SESSION_VERSION, type SessionHeader, SessionManager } from "../src/core/session-manager.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { loadSharp } from "../src/utils/sharp.ts";

async function makeScreenshotPng(width: number, height: number, seed: number): Promise<Buffer> {
	const sharp = loadSharp()!;
	const rgba = Buffer.alloc(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			const block = (Math.floor(x / 16) + Math.floor(y / 16) + seed) % 4;
			rgba[i] = block === 0 ? 28 : block === 1 ? 64 + ((x + seed * 7) % 80) : 236;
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
	const sharp = loadSharp()!;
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
		const sharp = loadSharp()!;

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
		expect(dataMatch?.[1]).toBeDefined();
		const decodedSession = JSON.parse(gunzipSync(Buffer.from(dataMatch![1]!, "base64")).toString("utf8")) as {
			entries: Array<{ message?: { content: Array<{ type: string; imageRef?: string; data?: string }> } }>;
		};
		// Image blocks inside session-data reference the deduplicated table instead of repeating base64 bytes.
		const ref0 = decodedSession.entries[0]!.message!.content[1]!;
		const ref1 = decodedSession.entries[1]!.message!.content[1]!;
		expect(ref0.imageRef).toBe("i0");
		expect(ref1.imageRef).toBe("i0");
		expect(ref0.data).toBeUndefined();

		// 2. <script id="session-images"> holds exactly ONE deduplicated, losslessly compressed WebP entry.
		const imagesMatch = html.match(/<script id="session-images" type="application\/json">([^<]+)<\/script>/);
		expect(imagesMatch?.[1]).toBeDefined();
		const imageTable = JSON.parse(imagesMatch![1]!) as Record<string, { mimeType: string; data: string }>;
		expect(Object.keys(imageTable)).toEqual(["i0"]);
		expect(imageTable.i0!.mimeType).toBe("image/webp");
		const exportedBytes = Buffer.from(imageTable.i0!.data, "base64");
		expect(exportedBytes.byteLength).toBeLessThan(legacyPng.byteLength);

		// Pixel-exact lossless verification
		const [origPixels, exportedPixels] = await Promise.all([
			sharp(legacyPng).ensureAlpha().raw().toBuffer(),
			sharp(exportedBytes).ensureAlpha().raw().toBuffer(),
		]);
		expect(exportedPixels.equals(origPixels)).toBe(true);

		// 3. Real template.js execution with WHATWG DecompressionStream('gzip') decompresses and hydrates images
		const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
		const viewerScript = scripts.pop()!;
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
							textContent: dataMatch![1]!,
							getAttribute: (name: string) => (name === "data-encoding" ? "gzip" : null),
						};
					}
					if (id === "session-images") {
						return { textContent: imagesMatch![1]! };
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
		const viewer = (await runInContext(
			viewerScript.replace(
				"let treeNodeMap = null;",
				"let treeNodeMap = null; return { entries, renderMessageImages };",
			),
			vmContext,
		)) as {
			entries: Array<{ message: { content: Array<{ type: string; data?: string; mimeType?: string }> } }>;
			renderMessageImages: (content: unknown) => string;
		};
		expect(viewer.entries[0]!.message.content[1]!.data).toBe(imageTable.i0!.data);
		expect(viewer.entries[1]!.message.content[1]!.data).toBe(imageTable.i0!.data);
		expect(viewer.renderMessageImages(viewer.entries[0]!.message.content)).toContain(
			`data:image/webp;base64,${imageTable.i0!.data}`,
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
		const parsedJson = JSON.parse(readFileSync(jsonPath, "utf8")) as {
			header: SessionHeader;
			entries: Array<{ message?: { content: Array<{ type: string; mimeType?: string }> } }>;
			leafId: string | null;
		};
		expect(parsedJson.header.type).toBe("session");
		expect(parsedJson.entries).toHaveLength(2);
		expect(parsedJson.entries[0]!.message!.content[1]!.mimeType).toBe("image/webp");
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
			expect(entries[0]!.type).toBe("session");
		}

		// Re-exporting a compressed `.json.zst` archive to `.json` preserves the archived header cwd and id
		const reexportedPath = await exportFromFile(jsonZstPath, join(dir, "roundtrip.json"));
		const reexportedDoc = JSON.parse(readFileSync(reexportedPath, "utf8")) as { header: SessionHeader };
		expect(reexportedDoc.header.cwd).toBe(parsedJson.header.cwd);
		expect(reexportedDoc.header.id).toBe(parsedJson.header.id);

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
		const forkedDoc = JSON.parse(readFileSync(forkedOut, "utf8")) as { header: SessionHeader };
		expect(forkedDoc.header.parentSession).toBe("/tmp/parent-session.jsonl");
		expect(forkedDoc.header.cacheSessionId).toBe("cache-affinity-123");

		// Multi-line JSONL content stored in a `.json`-named file remains readable
		const jsonlNamedJson = join(dir, "renamed-jsonl.json");
		writeFileSync(jsonlNamedJson, readFileSync(forkedJsonl, "utf8"), "utf8");
		expect(parseExportedSessionFile(jsonlNamedJson)).toHaveLength(2);
		const exportedFromRenamed = await exportFromFile(jsonlNamedJson, join(dir, "from-renamed.html"));
		expect(readFileSync(exportedFromRenamed, "utf8")).toContain("<!DOCTYPE html>");

		// Non-PNG assets are not decoded into retained Buffers on the default optimization path
		const webpEntry = parsedJson.entries[0]!;
		const opt = await optimizeEntriesImagesLossless([webpEntry as never]);
		expect(opt.assets).toHaveLength(1);
		expect("sourceBytes" in opt.assets[0]!).toBe(false);
		expect(typeof opt.assets[0]!.sourceData).toBe("string");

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
					model: getModel("anthropic", "claude-sonnet-4-5")!,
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
		const tightDoc = JSON.parse(tightBytes.toString("utf8")) as {
			entries: Array<{ message: { content: Array<{ type: string; mimeType?: string }> } }>;
		};
		// Small UI image stayed lossless WebP while big noisy image shrunk to fit.
		expect(tightDoc.entries[0]!.message.content[2]!.mimeType).toBe("image/webp");

		// Impossible --max-size throws a clear actionable error rather than corrupting text
		await expect(
			exportFromFile(sessionPath, {
				outputPath: join(dir, "impossible.json"),
				maxSizeBytes: 50,
			}),
		).rejects.toThrow(/Cannot fit export within/);
	});
});
