import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { estimateMediaTokens } from "@earendil-works/pi-ai/utils/estimate";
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
import {
	createReadTool,
	createReadToolDefinition,
	type ReadOperations,
	type ReadToolInput,
} from "../src/core/tools/read.ts";
import { matchesMediaFile, mediaFileSource } from "../src/utils/media-file.ts";
import { detectSupportedMediaMimeType } from "../src/utils/mime.ts";

const mp4 = Buffer.from("000000186674797069736f6d0000020069736f6d69736f320000000866726565000000086d646174", "hex");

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

describe("native video input", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-read-video-"));
	afterAll(() => rmSync(cwd, { recursive: true, force: true }));

	it.skipIf(["ffmpeg", "ffprobe"].some((program) => spawnSync(program, ["-version"]).status !== 0))(
		"clamps an explicit clip end to the actual local video duration",
		async () => {
			const path = join(cwd, "short.mp4");
			execFileSync("ffmpeg", [
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"color=blue:s=16x16:r=24:d=3",
				"-c:v",
				"mpeg4",
				path,
			]);
			const { content } = await createReadTool(cwd).execute("read", {
				path,
				video: { end: 600, fps: 24, layers: ["frames"] },
			});
			const block = content[1];
			if (block.type !== "video") {
				throw new Error("Expected video");
			}
			expect(block.durationSec).toBe(3);
			expect(estimateMediaTokens(block, getBuiltinModel("google", "gemini-4-carbon"))).toBe(3 * 24 * 280);
		},
	);

	it("keeps a large local clip file-backed in both CLI and read results, including through a symlink", async () => {
		const path = join(cwd, "clip.mp4");
		const link = join(cwd, "link");
		writeFileSync(path, mp4);
		truncateSync(path, 1024 * 1024);
		symlinkSync(path, link);
		const { size, mtimeMs } = statSync(path);
		const source = { kind: "file", path: realpathSync(path), size, mtimeMs };
		const video = { type: "video", mimeType: "video/mp4", source };
		const args = await processFileArguments([link]);
		expect(args.attachments).toStrictEqual([video]);
		expect(args.images).toEqual([]);
		expect(args.text).toBe(`<file name="${link}"></file>\n`);
		const tool = createReadToolDefinition(cwd);
		const ctx = await createToolContext(cwd, {
			...getBuiltinModel("google", "gemini-4-carbon"),
			id: "text-only",
			input: ["text"],
		});
		const result = await tool.execute("read", { path: "link" }, undefined, undefined, ctx);
		const note = "Read video file [video/mp4]";
		expect(result.content).toStrictEqual([{ type: "text", text: note }, video]);
		expect(result.structuredContent).toStrictEqual({ ...video, note });
		expect(result.details).toEqual({ videoUnsupportedByModel: "text-only" });
		expect(tool.outputSchema && Check(tool.outputSchema, result.structuredContent)).toBe(true);
		const identity = await mediaFileSource(link);
		expect(matchesMediaFile(identity, statSync(path))).toBe(true);
		truncateSync(path, mp4.length);
		expect(matchesMediaFile(identity, statSync(path))).toBe(false);
	});

	it("preserves explicit video options, normalizes timestamps, and allows native high frame rates", async () => {
		const path = join(cwd, "options.mp4");
		writeFileSync(path, mp4);
		const tool = createReadTool(cwd);
		const video: ReadToolInput["video"] = {
			start: "01:02.25",
			end: "1:02:03.125",
			fps: 120,
			layers: ["frames", "audio", "frames"],
			resolution: "high",
			processing: "static",
		};
		const input = { path, video };
		expect(Check(tool.parameters, input)).toBe(true);
		expect(Check(tool.parameters, { path, video: { model: "override" } })).toBe(false);
		const result = await tool.execute("read", input);
		expect(result.content[1]).toMatchObject({
			type: "video",
			options: {
				startSec: 62.25,
				endSec: 3723.125,
				fps: 120,
				layers: ["frames", "audio"],
				resolution: "high",
				processing: "static",
			},
		});
		const empty = await tool.execute("read", { path, video: {} });
		expect(empty.content[1]).not.toHaveProperty("options");
	});

	it("sniffs custom operations once and attaches inline data rather than a local path", async () => {
		const bytes = Buffer.concat([mp4, Buffer.alloc(70_000, 35)]);
		const ops: ReadOperations = { access: async () => undefined, readFile: async () => bytes };
		const stream: ReadOperations = {
			...ops,
			readFile: async () => {
				throw new Error("unexpected second read");
			},
			async *createReadStream() {
				yield bytes.subarray(0, 3);
				yield bytes.subarray(3);
			},
		};
		for (const operations of [ops, stream]) {
			const tool = createReadTool(cwd, { operations });
			const result = await tool.execute("read", { path: "remote", video: { start: 1, end: "2.5s" } });
			expect(result.content[1]).toStrictEqual({
				type: "video",
				mimeType: "video/mp4",
				data: bytes.toString("base64"),
				options: { startSec: 1, endSec: 2.5 },
			});
		}
		await expect(
			createReadTool(cwd, { operations: ops }).execute("json", { path: "remote", json: {} }),
		).rejects.toThrow(/JSON selection.*video/);
	});

	it("stops a custom stream as soon as the encoded video exceeds its inline request limit", async () => {
		const operations: ReadOperations = {
			access: async () => undefined,
			readFile: async () => {
				throw new Error("unexpected second read");
			},
			async *createReadStream() {
				yield Buffer.concat([mp4, Buffer.alloc(65536 - mp4.length)]);
				yield Buffer.alloc(3);
				throw new Error("read past the inline byte limit");
			},
		};
		const tool = createReadToolDefinition(cwd, { operations });
		// 87,384 base64 characters can hold 65,538 bytes.
		const ctx = await createToolContext(cwd, {
			...getBuiltinModel("google", "gemini-4-carbon"),
			api: "openai-completions",
			input: ["video"],
			inputLimits: { maxRequestBytes: 87384 },
		});
		await expect(tool.execute("read", { path: "remote" }, undefined, undefined, ctx)).rejects.toThrow(
			/inline size limit/,
		);
	});

	it("rejects malformed or incompatible selections rather than silently ignoring them", async () => {
		const path = join(cwd, "test.mp4");
		writeFileSync(path, mp4);
		const tool = createReadTool(cwd);
		await expect(tool.execute("read", { path, json: {} })).rejects.toThrow(/JSON selection.*video/);
		await expect(tool.execute("read", { path, video: { start: "0:65" } })).rejects.toThrow(/start/);
		await expect(tool.execute("read", { path, video: { start: 6, end: 6 } })).rejects.toThrow(/earlier/);
		await expect(tool.execute("read", { path, video: { fps: 0 } })).rejects.toThrow(/fps/);
		await expect(tool.execute("read", { path, video: { layers: [] } })).rejects.toThrow(/layers/);
		await expect(tool.execute("read", { path, video: { fps: 2, processing: "auto" } })).rejects.toThrow(/processing/);
		writeFileSync(path, "not a video");
		await expect(tool.execute("read", { path, video: { fps: 2 } })).rejects.toThrow(/video/);
	});

	it("identifies container signatures, not filename extensions or unrelated ISO formats", async () => {
		const fixtures: [string, string | null][] = [
			["0000001466747970717420200000000071742020", "video/quicktime"],
			["0000001466747970336770350000000033677035", "video/3gpp"],
			["00000014667479704d345620000000004d345620", "video/mp4"],
			["000000146674797061766966000000006d696631", null],
			["1a45dfa38b4282886d6174726f736b6118538067ff1654ae6b85ae83838101", "video/x-matroska"],
			["464c5601050000000900000000", "video/x-flv"],
			["464c5601040000000900000000", null],
			["000001ba440004000401", "video/mpeg"],
			["3026b2758e66cf11a6d900aa0062ce6cc0ef19bc4d5bcf11a8fd00805f5c442b", "video/x-ms-wmv"],
		];
		for (const [header, expected] of fixtures) {
			expect(await detectSupportedMediaMimeType(Buffer.from(header, "hex"), "input.mp4")).toBe(expected);
		}
		expect(await detectSupportedMediaMimeType(Buffer.from("0000000877696465", "hex"), "old.mov")).toBe(
			"video/quicktime",
		);
		expect(await detectSupportedMediaMimeType(Buffer.from("text"), "test.mov")).toBeNull();
	});

	it.skipIf(process.platform === "win32")(
		"caches authoritative ffprobe results without negatively caching transient failures",
		async () => {
			const path = join(cwd, "probe-cache.mp4");
			writeFileSync(path, mp4);
			const binDir = mkdtempSync(join(tmpdir(), "pi-ffprobe-shim-"));
			const countFile = join(binDir, "count");
			const shim = join(binDir, "ffprobe");
			writeFileSync(
				shim,
				`#!/bin/sh
n=$(cat "${countFile}" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "${countFile}"
if [ "$n" -eq 1 ]; then
  exit 1
fi
echo "4.5"
`,
			);
			chmodSync(shim, 0o755);
			const originalPath = process.env.PATH;
			process.env.PATH = `${binDir}:${originalPath ?? ""}`;
			try {
				const tool = createReadTool(cwd);
				const first = await tool.execute("read", { path });
				expect(first.content[1]).not.toHaveProperty("durationSec");
				expect(readFileSync(countFile, "utf8").trim()).toBe("1");

				const second = await tool.execute("read", { path });
				expect(second.content[1]).toMatchObject({ durationSec: 4.5 });
				expect(readFileSync(countFile, "utf8").trim()).toBe("2");

				const third = await tool.execute("read", { path });
				expect(third.content[1]).toMatchObject({ durationSec: 4.5 });
				expect(readFileSync(countFile, "utf8").trim()).toBe("2");
			} finally {
				process.env.PATH = originalPath;
				rmSync(binDir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"does not negatively cache ffprobe timeouts",
		{ timeout: 10000 },
		async () => {
			const path = join(cwd, "probe-timeout.mp4");
			writeFileSync(path, mp4);
			const binDir = mkdtempSync(join(tmpdir(), "pi-ffprobe-timeout-"));
			const countFile = join(binDir, "count");
			const shim = join(binDir, "ffprobe");
			writeFileSync(
				shim,
				`#!/bin/sh
n=$(cat "${countFile}" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "${countFile}"
if [ "$n" -eq 1 ]; then
  sleep 5
fi
echo "6.25"
`,
			);
			chmodSync(shim, 0o755);
			const originalPath = process.env.PATH;
			process.env.PATH = `${binDir}:${originalPath ?? ""}`;
			try {
				const tool = createReadTool(cwd);
				const first = await tool.execute("read", { path });
				expect(first.content[1]).not.toHaveProperty("durationSec");
				expect(readFileSync(countFile, "utf8").trim()).toBe("1");

				const second = await tool.execute("read", { path });
				expect(second.content[1]).toMatchObject({ durationSec: 6.25 });
				expect(readFileSync(countFile, "utf8").trim()).toBe("2");

				const third = await tool.execute("read", { path });
				expect(third.content[1]).toMatchObject({ durationSec: 6.25 });
				expect(readFileSync(countFile, "utf8").trim()).toBe("2");
			} finally {
				process.env.PATH = originalPath;
				rmSync(binDir, { recursive: true, force: true });
			}
		},
	);
});
