// The transcript shares addresses across holds and preserves the open gallery as rows come and go.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { invalid } from "@earendil-works/pi-roam/v1";
import type { ImageReference, MediaRef } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { actionOverlap } from "../../../test/action-overlap.ts";
import { PictureUrls } from "../picture-urls.ts";

/** A picture's reference, `n` its part. */
function image(n: number): ImageReference {
	return {
		type: "image",
		mimeType: "image/png",
		ref: { kind: "entry", entry: ids.entry(1), message: 0, part: n },
		width: 4,
		height: 3,
	};
}

const src = "/x/pi.sessions/media/session/1/entry/1/0/0";
const present = { state: "present", url: src } as const;

function feed() {
	const waiting: { resolve: () => void; reject: (error: Error) => void }[] = [];
	let asked = 0;
	return {
		asked: () => asked,
		answer: () => waiting.shift()?.resolve(),
		fail: () => waiting.shift()?.reject(new Error("gone")),
		open: async () => {
			asked++;
			await new Promise<void>((resolve, reject) => waiting.push({ resolve, reject }));
			return present;
		},
	};
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("a transcript's pictures' URLs", () => {
	it("cancels a pending address on navigation", async () => {
		const pending = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		const urls = new PictureUrls({
			open: async (_ref, ctx) => {
				signal = ctx.abortSignal;
				await pending.promise;
				return present;
			},
		});
		const item = { type: "video" as const, mimeType: "video/webm", ref: image(0).ref };
		const release = urls.hold([item], actionOverlap);
		await settle();
		assert.equal(signal?.aborted, false);
		release();
		await settle();
		assert.equal(signal?.aborted, true);
		pending.resolve();
		await settle();
		assert.equal(urls.state(item).kind, "loading");
		urls.close();
	});

	it("opens through a surviving duplicate when the queued source is withdrawn", async () => {
		const queued: ImageReference = { ...image(0), ref: { kind: "queued", item: 7, part: 0 } };
		const gone: ImageReference = { ...queued, ref: { kind: "queued", item: 8, part: 0 }, sharedWith: queued.ref };
		const kept: ImageReference = { ...image(0), sharedWith: queued.ref };
		const reads: MediaRef[] = [];
		const waiting = Promise.withResolvers<void>();
		const urls = new PictureUrls({
			open: async (ref) => {
				reads.push(ref);
				if (ref.kind === "queued") {
					await waiting.promise;
					throw invalid("args", "sessions: no media there");
				}
				return present;
			},
		});
		const withdraw = urls.hold([queued], actionOverlap);
		await settle();
		assert.deepEqual(reads, [queued.ref]);
		const leave = urls.hold([gone], actionOverlap);
		const release = urls.hold([kept], actionOverlap);
		const closeViewer = urls.hold([kept], actionOverlap);
		leave();
		release();
		withdraw();
		waiting.resolve();
		await settle();
		assert.deepEqual(reads, [queued.ref, kept.ref]);
		assert.deepEqual(urls.state(kept), { kind: "loaded", src, width: 4, height: 3 });
		closeViewer();
		await settle();
		assert.equal(urls.state(kept).kind, "loading");
		urls.close();
	});

	it("refreshes a signed player address when its queued source leaves, even after the first open", async () => {
		const queued = { type: "audio", mimeType: "audio/wav", ref: { kind: "queued", item: 7, part: 0 } } as const;
		const surviving = { ...queued, ref: image(0).ref, sharedWith: queued.ref };
		const opened: MediaRef[] = [];
		const urls = new PictureUrls({
			open: async (ref) => {
				opened.push(ref);
				return { state: "present", url: ref.kind === "queued" ? "/queued" : "/entry" };
			},
		});
		const withdraw = urls.hold([queued], actionOverlap);
		await settle();
		const release = urls.hold([surviving], actionOverlap);
		assert.deepEqual(urls.state(surviving), { kind: "media", src: "/queued" });
		withdraw();
		await settle();
		assert.deepEqual(opened, [queued.ref, surviving.ref]);
		assert.deepEqual(urls.state(surviving), { kind: "media", src: "/entry" });
		release();
		urls.close();
	});

	for (const ref of [image(0).ref, { kind: "queued", item: 7, part: 0 } as const]) {
		it(`renews an expired ${ref.kind} address once per failure across all holders`, async (t) => {
			t.mock.timers.enable({ apis: ["Date"], now: 0 });
			const item = { type: "audio", mimeType: "audio/wav", ref } as const;
			let opens = 0;
			const urls = new PictureUrls({
				open: async () => ({ state: "present", url: `/signed/${++opens}` }),
			});
			urls.hold([item, item], actionOverlap);
			await settle();
			assert.equal(urls.recover(item, "/signed/1"), false, "fresh decode failures stay visible");
			t.mock.timers.tick(60 * 60_000);
			assert.equal(urls.recover(item, "/signed/1"), true);
			assert.equal(urls.recover(item, "/signed/1"), true);
			await settle();
			assert.deepEqual(urls.state(item), { kind: "media", src: "/signed/2" });
			assert.equal(urls.recover(item, "/signed/1"), true, "late error on the old address");
			assert.equal(urls.recover(item, "/signed/2"), false, "a fresh replacement cannot loop");
			assert.equal(opens, 2);
			t.mock.timers.tick(60 * 60_000);
			assert.equal(urls.recover(item, "/signed/2"), true);
			await settle();
			assert.deepEqual(urls.state(item), { kind: "media", src: "/signed/3" });
			urls.close();
		});
	}

	it("shares one viewer renewal with Download and leaves a failed renewal for Retry", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 0 });
		const bytes = feed();
		const urls = new PictureUrls(bytes);
		const item = image(0);
		urls.showing([item], actionOverlap);
		bytes.answer();
		await settle();
		t.mock.timers.tick(60 * 60_000);
		assert.ok(urls.refreshLink(item));
		assert.equal(urls.state(item).kind, "loading");
		assert.ok(urls.refreshLink(item));
		assert.equal(bytes.asked(), 2);
		bytes.fail();
		await settle();
		assert.equal(urls.state(item).kind, "failed");
		t.mock.timers.tick(60 * 60_000);
		assert.equal(urls.refreshLink(item), false);
		urls.retry(item, actionOverlap);
		bytes.answer();
		await settle();
		assert.equal(urls.state(item).kind, "loaded");
		urls.close();
	});

	it("keeps identical pictures with different filenames on separate signed addresses", async () => {
		const first: ImageReference = { ...image(0), filename: "first.png" };
		const second: ImageReference = { ...image(1), filename: "second.png", sharedWith: first.ref };
		const opened: MediaRef[] = [];
		const urls = new PictureUrls({
			open: async (ref) => {
				opened.push(ref);
				return { state: "present", url: `/x/pi.sessions/media/${ref.kind === "entry" ? ref.part : 0}` };
			},
		});
		urls.hold([first, second], actionOverlap);
		await settle();
		assert.deepEqual(opened, [first.ref, second.ref]);
		assert.deepEqual(urls.state(first), { kind: "loaded", src: "/x/pi.sessions/media/0", width: 4, height: 3 });
		assert.deepEqual(urls.state(second), { kind: "loaded", src: "/x/pi.sessions/media/1", width: 4, height: 3 });
		urls.close();
	});

	it("uses another queued holder when the first metadata lookup reports missing", async () => {
		const first: ImageReference = { ...image(0), ref: { kind: "queued", item: 7, part: 0 } };
		const second: ImageReference = { ...image(0), ref: { kind: "queued", item: 8, part: 0 }, sharedWith: first.ref };
		const reads: MediaRef[] = [];
		const urls = new PictureUrls({
			open: async (ref) => {
				reads.push(ref);
				return ref === first.ref ? { state: "missing", placeholder: "[Image unavailable: missing data]" } : present;
			},
		});
		urls.hold([first, second], actionOverlap);
		await settle();
		assert.deepEqual(reads, [first.ref, second.ref]);
		assert.equal(urls.state(first).kind, "loaded");
		assert.equal(urls.state(first), urls.state(second));
		urls.close();
	});

	for (const outcome of ["resolved", "rejected"]) {
		it(`ignores a withdrawn picture's ${outcome} decode after switching to a surviving holder`, async () => {
			const decode = Promise.withResolvers<void>();
			const previous = Object.getOwnPropertyDescriptor(globalThis, "Image");
			class Picture {
				src = "";
				naturalWidth = 4;
				naturalHeight = 3;
				async decode() {
					if (this.src === "/queued") await decode.promise;
				}
			}
			Object.defineProperty(globalThis, "Image", { configurable: true, value: Picture });
			const urls = new PictureUrls({
				open: async (ref) => ({ state: "present", url: ref.kind === "queued" ? "/queued" : "/entry" }),
			});
			try {
				const queued: ImageReference = {
					type: "image",
					mimeType: "image/png",
					ref: { kind: "queued", item: 7, part: 0 },
				};
				const kept: ImageReference = { ...image(0), sharedWith: queued.ref };
				const withdraw = urls.hold([queued], actionOverlap);
				await settle();
				urls.hold([kept], actionOverlap);
				withdraw();
				await settle();
				const loaded = urls.state(kept);
				assert.deepEqual(loaded, { kind: "loaded", src: "/entry", width: 4, height: 3 });
				if (outcome === "resolved") decode.resolve();
				else decode.reject(new Error("superseded decode"));
				await settle();
				assert.equal(urls.state(kept), loaded);
			} finally {
				urls.close();
				if (previous === undefined) Reflect.deleteProperty(globalThis, "Image");
				else Object.defineProperty(globalThis, "Image", previous);
			}
		});
	}

	it("asks for each picture once however many hold it, and tells each loaded one with its URL and size", async () => {
		const bytes = feed();
		const urls = new PictureUrls(bytes);
		const [a, b] = [image(0), image(1)];
		const grid = [a, b];
		let told = 0;
		urls.subscribe(() => told++);
		const release = urls.hold(grid, actionOverlap);
		urls.hold([a], actionOverlap);
		assert.equal(bytes.asked(), 2, "once per picture");
		const before = urls.statesOf(grid);
		assert.equal(urls.statesOf(grid), before, "the same array while nothing changed");
		bytes.answer();
		await settle();
		assert.equal(told, 1);
		const after = urls.statesOf(grid);
		assert.notEqual(after, before);
		assert.equal(after[0]?.kind === "loaded" ? after[0].src : "", src);
		assert.deepEqual(after[0]?.kind === "loaded" ? [after[0].width, after[0].height] : [], [4, 3]);
		assert.equal(after[1]?.kind, "loading");
		release();
		urls.close();
	});

	it("lets a picture go once no one holds it after the task, not when it is held again in the same task", async () => {
		const bytes = feed();
		const urls = new PictureUrls(bytes);
		const grid = [image(0)];
		const first = urls.hold(grid, actionOverlap);
		bytes.answer();
		await settle();
		const state = urls.state(grid[0]!);
		// A grid drawn again: released and held in one commit.
		first();
		const second = urls.hold(grid, actionOverlap);
		await settle();
		assert.equal(urls.state(grid[0]!), state, "kept");
		second();
		await settle();
		assert.equal(urls.state(grid[0]!).kind, "loading", "asked for again if held again");
		urls.close();
	});

	// Astra must 3: the list unmounting the grid of an open viewer's pictures released their URLs.
	it("keeps the open viewer's gallery after its grid left, until the viewer closes", async () => {
		const bytes = feed();
		const urls = new PictureUrls(bytes);
		const gallery = [image(0)];
		const grid = urls.hold(gallery, actionOverlap);
		bytes.answer();
		await settle();
		urls.showing(gallery, actionOverlap);
		grid();
		await settle();
		assert.equal(urls.state(gallery[0]!).kind, "loaded", "the viewer still holds it");
		urls.closeGallery();
		await settle();
		assert.equal(urls.state(gallery[0]!).kind, "loading", "let go once the viewer closed");
		urls.close();
	});

	it("an address failure marks the picture failed; close cancels pending loads and clears all addresses", async () => {
		const bytes = feed();
		const urls = new PictureUrls(bytes);
		const grid = [image(0), image(1), image(2)];
		urls.hold(grid, actionOverlap);
		bytes.answer();
		bytes.fail();
		await settle();
		assert.deepEqual(
			urls.statesOf(grid).map((state) => state.kind),
			["loaded", "failed", "loading"],
		);
		urls.close();
		assert.equal(urls.state(grid[0]!).kind, "loading");
		bytes.answer();
		await settle();
		assert.equal(urls.state(grid[2]!).kind, "loading", "the late address was discarded");
	});

	// Page audit round 2 (transcript-b P5): a failed picture stayed failed while its grid held it, with no way to try
	// again but scrolling it away and back.
	it("asks for a failed picture again on Retry, for the grid still holding it", async () => {
		const bytes = feed();
		const urls = new PictureUrls(bytes);
		const a = image(0);
		const release = urls.hold([a], actionOverlap);
		bytes.fail();
		await settle();
		assert.equal(urls.state(a).kind, "failed");
		let heard = 0;
		urls.subscribe(() => heard++);
		urls.retry(a, actionOverlap);
		assert.equal(urls.state(a).kind, "loading");
		assert.equal(heard, 1);
		assert.equal(bytes.asked(), 2);
		bytes.answer();
		await settle();
		assert.equal(urls.state(a).kind, "loaded");
		release();
		await settle();
		assert.equal(urls.state(a).kind, "loading", "let go: the grid's hold carried over");
		urls.close();
	});
});
