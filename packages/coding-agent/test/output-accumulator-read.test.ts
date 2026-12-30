import { rmSync, truncateSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

let shortReadMaxChunk: number | undefined;
let fakeStatSize: number | undefined;

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof FsPromises>();
	return {
		...actual,
		open: async (...args: Parameters<typeof actual.open>): Promise<FsPromises.FileHandle> => {
			const handle = await actual.open(...args);
			if (shortReadMaxChunk === undefined && fakeStatSize === undefined) {
				return handle;
			}
			const maxChunk = shortReadMaxChunk;
			const statSizeOverride = fakeStatSize;
			const originalRead = handle.read.bind(handle);
			const originalStat = handle.stat.bind(handle);
			const wrapped = new Proxy(handle, {
				get(target, prop, receiver): unknown {
					if (prop === "read" && maxChunk !== undefined) {
						return (buffer: Buffer, offset?: number | null, length?: number | null, position?: number | null) => {
							const cappedLength = typeof length === "number" ? Math.min(length, maxChunk) : length;
							return originalRead(buffer, offset, cappedLength, position);
						};
					}
					if (prop === "stat" && statSizeOverride !== undefined) {
						return async () => {
							const stats = await originalStat();
							return new Proxy(stats, {
								get(statTarget, statProp, statReceiver): unknown {
									if (statProp === "size") {
										return statSizeOverride;
									}
									const statVal: unknown = Reflect.get(statTarget, statProp, statReceiver);
									if (typeof statVal === "function") {
										return statVal.bind(statTarget) as unknown;
									}
									return statVal;
								},
							});
						};
					}
					const value: unknown = Reflect.get(target, prop, receiver);
					if (typeof value === "function") {
						return value.bind(target) as unknown;
					}
					return value;
				},
			});
			return wrapped;
		},
	};
});

import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";

describe("OutputAccumulator.readFullOutput exact span reading (IMP-150)", () => {
	const cleanupFiles: string[] = [];

	afterEach(() => {
		shortReadMaxChunk = undefined;
		fakeStatSize = undefined;
		for (const file of cleanupFiles.splice(0)) {
			rmSync(file, { force: true });
		}
	});

	it("reassembles exact head and tail spans across short file.read() calls without NUL padding", async () => {
		const acc = new OutputAccumulator({ maxBytes: 16, maxLines: 100, tempFilePrefix: "pi-imp-150-short" });
		const headPart = "HEAD_0123456789_";
		const midPart = "M".repeat(64);
		const tailPart = "_TAIL_9876543210";
		const full = `${headPart}${midPart}${tailPart}`;
		await acc.append(Buffer.from(full, "utf8"));
		acc.finish();
		await acc.closeTempFile();
		const snapshot = acc.snapshot({ persistIfTruncated: true });
		expect(snapshot.fullOutputFile?.kind).toBe("saved");
		if (snapshot.fullOutputFile?.kind === "saved") {
			cleanupFiles.push(snapshot.fullOutputFile.path);
		}

		shortReadMaxChunk = 3;
		const result = await acc.readFullOutput(32);
		expect(result.truncated).toBe(true);
		expect(result.content).toBe(`${headPart}\n\n[... 64 bytes omitted ...]\n\n${tailPart}`);
		expect(result.content.includes("\0")).toBe(false);
	});

	it("does not emit zero-filled tails when the spill file shrinks after stat()", async () => {
		const acc = new OutputAccumulator({ maxBytes: 16, maxLines: 100, tempFilePrefix: "pi-imp-150-shrink" });
		const retainedPrefix = "ABCDEFGHIJKLMNOPQRSTUVWX"; // 24 bytes left after shrink
		await acc.append(Buffer.from(`${retainedPrefix}${"Z".repeat(76)}`, "utf8")); // 100 bytes total (> maxBytes 60)
		acc.finish();
		await acc.closeTempFile();
		const snapshot = acc.snapshot({ persistIfTruncated: true });
		expect(snapshot.fullOutputFile?.kind).toBe("saved");
		if (snapshot.fullOutputFile?.kind !== "saved") {
			throw new Error("Expected saved temp file");
		}
		cleanupFiles.push(snapshot.fullOutputFile.path);
		// Truncate on disk while stat() still reports the pre-shrink size (100 bytes).
		truncateSync(snapshot.fullOutputFile.path, retainedPrefix.length);
		fakeStatSize = 100;

		const result = await acc.readFullOutput(60);
		expect(result.truncated).toBe(true);
		expect(result.content.includes("\0")).toBe(false);
		expect(result.content.startsWith(retainedPrefix)).toBe(true);
	});
});
