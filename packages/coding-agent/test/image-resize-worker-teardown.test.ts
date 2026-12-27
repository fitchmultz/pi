import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeDisplayImageInWorker, resizeImage } from "../src/utils/image-resize.ts";
import { loadSharp } from "../src/utils/sharp.ts";

// Small 1x1 red PNG image (base64) - same fixture as image-resize-callers.test.ts.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

describe("image resize worker teardown", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("PIF-455: unreferences display workers and waits for shutdown between bursts", async () => {
		const request = {
			op: "encode-sixel",
			base64Data: TINY_PNG_BASE64,
			mimeType: "image/png",
			widthPx: 1,
			heightPx: 1,
		} as const;
		const ref = vi.spyOn(Worker.prototype, "ref");
		const unref = vi.spyOn(Worker.prototype, "unref");
		const post = vi.spyOn(Worker.prototype, "postMessage");
		const terminate = Worker.prototype.terminate;
		const held = Promise.withResolvers<number>();
		const stop = vi.spyOn(Worker.prototype, "terminate").mockReturnValueOnce(held.promise);
		await encodeDisplayImageInWorker(request);
		const next = encodeDisplayImageInWorker(request);
		await Promise.resolve();
		expect.soft(post).toHaveBeenCalledTimes(1);
		expect.soft(ref.mock.contexts).toContain(post.mock.contexts[0]);
		expect.soft(ref.mock.invocationCallOrder[0]).toBeLessThan(unref.mock.invocationCallOrder[0]);
		expect.soft(unref.mock.contexts).toContain(post.mock.contexts[0]);
		held.resolve(terminate.call(stop.mock.contexts[0]));
		await next;
		expect(post.mock.contexts[1]).not.toBe(post.mock.contexts[0]);
		await stop.mock.results.at(-1)!.value;
	});

	// Issue #10695: the resize wrapper did not await terminate(), so serial image reads
	// could start a new worker while the previous one was still shutting down, which
	// aborted the process on macOS with Node 24. resizeImage must not resolve while a
	// worker it started is still terminating.
	it("reuses a decoder within a burst but waits for idle teardown before the next burst", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const posts = vi.spyOn(Worker.prototype, "postMessage");
		const terminate = Worker.prototype.terminate;
		const held = Promise.withResolvers<number>();
		const stop = vi.spyOn(Worker.prototype, "terminate").mockReturnValueOnce(held.promise);
		const bytes = new Uint8Array(Buffer.from(TINY_PNG_BASE64, "base64"));
		const first = await resizeImage(bytes, "image/png");
		expect(first?.data).toBe(TINY_PNG_BASE64);
		expect(await resizeImage(bytes, "image/png")).toEqual(first);
		expect(posts.mock.contexts[0]).toBe(posts.mock.contexts[1]);
		expect(stop).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1000);
		expect(stop).toHaveBeenCalledOnce();
		const next = resizeImage(bytes, "image/png");
		await Promise.resolve();
		expect(posts).toHaveBeenCalledTimes(2);
		held.resolve(terminate.call(stop.mock.contexts[0]));
		expect(await next).toEqual(first);
		expect(posts.mock.contexts[2]).not.toBe(posts.mock.contexts[0]);
		vi.advanceTimersByTime(1000);
		await stop.mock.results.at(-1)!.value;
	});

	it("cancels an active decode without retrying it in-process", async () => {
		const stop = vi.spyOn(Worker.prototype, "terminate");
		const controller = new AbortController();
		const pending = resizeImage(Buffer.from(TINY_PNG_BASE64, "base64"), "image/png", undefined, controller.signal);
		await Promise.resolve();
		controller.abort();
		await expect(pending).rejects.toBe(controller.signal.reason);
		expect(stop).toHaveBeenCalledOnce();
	});

	it.skipIf(!loadSharp())("releases an oversized Photon heap immediately", async () => {
		const sharp = loadSharp()!;
		const bytes = await sharp({ create: { width: 2150, height: 2150, channels: 4, background: "black" } })
			.png()
			.toBuffer();
		const stop = vi.spyOn(Worker.prototype, "terminate");
		const result = await resizeImage(bytes, "image/png", { maxWidth: 2400, maxHeight: 2400 });
		expect(result?.wasResized).toBe(false);
		expect(stop).toHaveBeenCalledOnce();
	});
});
