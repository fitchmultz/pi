// The steps view's run (`steps-view.tsx`, `Steps`) in a page, counting renders: with 20 settled steps, a later
// run's start and end render none of them (each step a memo, a settled call's status its result's), and a step
// appended to a going run renders that step alone. While a run goes on its newest running call is open until the reader
// opens or closes a step. A run the loaded entries don't hold is further back, with Load earlier and Retry on failure,
// never "Press a run…".

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ImageViewer } from "@earendil-works/elanor-react";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import type { EntryRecord, TranscriptItem } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { LiveStore } from "../live-store.ts";
import { PictureUrls } from "../picture-urls.ts";
import { type PictureItem, PictureViewer } from "../picture-viewer.tsx";
import { Steps } from "../steps-view.tsx";
import { TranscriptContext, type TranscriptShared, useLiveSlice } from "../transcript-context.ts";
import { frame, silence } from "./media-samples.ts";

/** A live store flushed by the test, not by frames. */
function liveStore(): { readonly live: LiveStore; readonly flush: () => void } {
	let frame: (() => void) | undefined;
	const live = new LiveStore((flush) => {
		frame = flush;
		return () => {
			frame = undefined;
		};
	});
	return {
		live,
		flush: () => {
			const run = frame;
			frame = undefined;
			run?.();
		},
	};
}

let id = 0;

/** A committed entry of `kind` with its model message. */
function entry(kind: string, model: object): TranscriptItem {
	// Only the fields the rows read, as `rows.test.ts` builds them.
	return { kind: "entry", entry: { id: ++id, conversationId: 1, kind, model: [model] } as unknown as EntryRecord };
}

/** An answer calling `calls`, by id. */
function calling(calls: readonly string[]): TranscriptItem {
	return entry("pi.assistant", {
		role: "assistant",
		content: calls.map((call) => ({ type: "toolCall", id: call, name: "bash", arguments: { command: call } })),
		stopReason: "toolUse",
		timestamp: 1000 + id,
	});
}

/** Call `call`'s result. */
function result(call: string): TranscriptItem {
	return entry("pi.tool-result", {
		role: "toolResult",
		toolCallId: call,
		toolName: "bash",
		content: [{ type: "text", text: "ok" }],
		isError: false,
	});
}

/** A conversation's items as the model gives them, set by the test. */
function items(first: readonly TranscriptItem[]) {
	let now = first;
	const listeners = new Set<() => void>();
	return {
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		items: () => now,
		set: (next: readonly TranscriptItem[]) => {
			now = next;
			for (const listener of listeners) listener();
		},
	};
}

/** Whether a run goes on, shown: the change has reached the page once it shows. */
function Busy() {
	return <output data-busy="">{String(useLiveSlice("busy"))}</output>;
}

describe("the steps view's run", () => {
	it("names a cancellable call Canceled and a parked call Waiting without marking either failed", async () => {
		id = 0;
		const cancelled = {
			kind: "entry",
			entry: {
				id: ++id,
				conversationId: 1,
				kind: "pi.tool-result",
				data: { diagnostics: [{ severity: "error", code: "aborted", message: "" }] },
				model: [
					{
						role: "toolResult",
						toolCallId: "c0",
						toolName: "bash",
						content: [{ type: "text", text: "" }],
						isError: true,
					},
				],
			} as unknown as EntryRecord,
		} as TranscriptItem;
		const conversation = items([
			entry("pi.user", { role: "user", content: "go", timestamp: 1 }),
			calling(["c0", "c1"]),
			cancelled,
		]);
		const { live, flush } = liveStore();
		live.set({
			"pi.live": {
				run: { taskId: 1, inputs: [], turns: 1 },
				tools: [{ callId: "c1", name: "bash", status: "waiting" }],
			},
		});
		flush();
		const shared = {
			model: { live, subscribe: conversation.subscribe, items: conversation.items, earlier: () => "start" },
			session: ids.session("session"),
			conversation: ids.conversation("1"),
		} as unknown as TranscriptShared;
		const page = await componentPage({ builtIns: [] });
		page.render(
			<TranscriptContext value={shared}>
				<Steps spot={{ conversation: ids.conversation("1"), run: "c0" }} />
			</TranscriptContext>,
		);
		const step = (name: string) =>
			waitFor(() => {
				const found = document.querySelector<HTMLElement>(`[data-step="${name}"]`);
				assert.ok(found !== null);
				return found;
			});
		const stopped = await step("c0");
		await waitFor(() => assert.ok(stopped.textContent?.includes("Canceled")));
		assert.ok(stopped.querySelector("[data-step-ended]") !== null, "ended, not failed");
		assert.ok(stopped.querySelector("[data-step-failure]") === null, "not marked failed");
		const parked = await step("c1");
		await waitFor(() => assert.ok(parked.textContent?.includes("Waiting")));
		assert.ok(parked.querySelector("[data-step-ended]") !== null, "parked, not failed");
		assert.ok(parked.querySelector("[data-step-failure]") === null, "not marked failed");
		assert.deepEqual(page.errors, []);
	});

	it("opens all four media reads together, including the picture viewer, players, and PDF metadata", async () => {
		id = 0;
		const canvas = document.createElement("canvas");
		const media = [
			{
				type: "image",
				mimeType: "image/png",
				width: canvas.width,
				height: canvas.height,
				filename: "sample-image.png",
			},
			{ type: "audio", mimeType: "audio/wav", filename: "sample-audio.wav" },
			{ type: "video", mimeType: "video/webm", filename: "sample-video.webm" },
			{ type: "document", mimeType: "application/pdf", filename: "sample-doc.pdf", pageCount: 2, size: 890 },
		];
		const conversation = items([
			entry("pi.user", { role: "user", content: "read", timestamp: 1 }),
			entry("pi.assistant", {
				role: "assistant",
				content: media.map(({ type, filename }) => ({
					type: "toolCall",
					id: type,
					name: "read",
					arguments: { path: filename },
				})),
				stopReason: "toolUse",
				timestamp: 1000,
			}),
			...media.map((part, index) =>
				entry("pi.tool-result", {
					role: "toolResult",
					toolCallId: part.type,
					toolName: "read",
					content: [{ ...part, ref: { kind: "entry", entry: ids.entry(index + 3), message: 0, part: 0 } }],
					isError: false,
				}),
			),
		]);
		const urls = [
			canvas.toDataURL(),
			`data:audio/wav;base64,${btoa(String.fromCharCode(...silence()))}`,
			`data:video/webm;base64,${btoa(String.fromCharCode(...frame))}`,
		];
		const pictureUrls = new PictureUrls({
			open: async (ref) => {
				assert.ok(ref.kind === "entry");
				return { state: "present", url: urls[ref.entry - 3] };
			},
		});
		const pictures = ImageViewer.createHandle<PictureItem>();
		const shared = {
			model: {
				live: liveStore().live,
				subscribe: conversation.subscribe,
				items: conversation.items,
				earlier: () => "start",
			},
			session: ids.session("session"),
			conversation: ids.conversation("1"),
			pictures,
			pictureUrls,
		} as unknown as TranscriptShared;
		const page = await componentPage({ builtIns: [] });
		page.render(
			<TranscriptContext value={shared}>
				<PictureViewer handle={pictures} urls={pictureUrls} />
				<Steps spot={{ conversation: shared.conversation, run: "image" }} />
			</TranscriptContext>,
		);
		const triggers = () =>
			document.querySelectorAll<HTMLButtonElement>('[data-transcript-step="read"] button[aria-expanded]');
		await waitFor(() => assert.equal(triggers().length, 4));
		// Dispatch before the next render, just as a browser script opening every step does.
		for (const trigger of triggers()) trigger.click();
		await waitFor(() =>
			assert.deepEqual(
				Array.from(triggers(), (button) => button.getAttribute("aria-expanded")),
				["true", "true", "true", "true"],
			),
		);
		const pdf = document.querySelector('[data-step="document"] article');
		assert.ok(pdf !== null);
		assert.ok(pdf.textContent.includes("2 pages"));
		assert.ok(pdf.textContent.includes("890 bytes"));
		for (const kind of ["audio", "video"]) {
			const play = document.querySelector<HTMLButtonElement>(`[data-step="${kind}"] [data-media-action="play"]`);
			assert.ok(play);
			await page.user.click(play);
			await waitFor(() => assert.ok(document.querySelector(`[data-step="${kind}"] ${kind}`)));
		}
		const thumbnail = await waitFor(() => {
			const img = document.querySelector<HTMLImageElement>('[data-step="image"] [data-transcript-image="loaded"]');
			assert.equal(img?.naturalWidth, canvas.width);
			return img;
		});
		await page.user.click(thumbnail);
		await waitFor(() => assert.ok(document.querySelector("[data-transcript-viewer] img")));
		assert.deepEqual(page.errors, []);
	});

	it("renders no settled step at a later run's start or end; an appended step renders alone", async () => {
		id = 0;
		const calls = Array.from({ length: 20 }, (_, at) => `c${at}`);
		const first = [
			entry("pi.user", { role: "user", content: "go", timestamp: 1 }),
			calling(calls),
			...calls.map(result),
		];
		const { live, flush } = liveStore();
		const conversation = items(first);
		// The run reads the shared parts' model (items, where earlier entries stand, live slices) and session; no
		// pictures here.
		const shared = {
			model: { live, subscribe: conversation.subscribe, items: conversation.items, earlier: () => "start" },
			session: ids.session("session"),
			conversation: ids.conversation("1"),
		} as unknown as TranscriptShared;
		const page = await componentPage({ builtIns: [] });
		page.render(
			<TranscriptContext value={shared}>
				<Steps spot={{ conversation: ids.conversation("1"), run: "c0" }} />
				<Busy />
			</TranscriptContext>,
		);
		await waitFor(() => assert.equal(document.querySelectorAll("[data-transcript-step]").length, 20));
		page.rendered("CallStep");
		page.rendered("CallItem");
		live.set({ "pi.live": { run: { taskId: 1, inputs: [], turns: 1 } } });
		flush();
		await waitFor(() => assert.equal(document.querySelector("[data-busy]")?.textContent, "true"));
		assert.deepEqual(page.rendered("CallStep"), [], "no step at a run's start");
		assert.deepEqual(page.rendered("CallItem"), []);
		// The run goes on: its next answer calls a 21st step, settled.
		conversation.set([...first, calling(["c20"]), result("c20")]);
		await waitFor(() => assert.equal(document.querySelectorAll("[data-transcript-step]").length, 21));
		assert.deepEqual(page.rendered("CallStep"), ["c20"], "the appended step alone");
		live.set({ "pi.live": {} });
		flush();
		await waitFor(() => assert.equal(document.querySelector("[data-busy]")?.textContent, "false"));
		assert.deepEqual(page.rendered("CallStep"), [], "no step at its end");
		assert.deepEqual(page.errors, []);
	});

	it("describes a thought by its first line's plain words: markers out, snake_case and code spans kept", async () => {
		id = 0;
		const first = [
			entry("pi.user", { role: "user", content: "go", timestamp: 1 }),
			entry("pi.assistant", {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "I'll **check** `pi__things__workspace` and model_provider.\nMore." },
					{ type: "toolCall", id: "c0", name: "bash", arguments: { command: "ls" } },
				],
				stopReason: "toolUse",
				timestamp: 1000,
			}),
			result("c0"),
		];
		const { live } = liveStore();
		const conversation = items(first);
		const shared = {
			model: { live, subscribe: conversation.subscribe, items: conversation.items, earlier: () => "start" },
			session: ids.session("session"),
			conversation: ids.conversation("1"),
		} as unknown as TranscriptShared;
		const page = await componentPage({ builtIns: [] });
		page.render(
			<TranscriptContext value={shared}>
				<Steps spot={{ conversation: ids.conversation("1"), run: "c0" }} />
			</TranscriptContext>,
		);
		const thought = await waitFor(() => {
			const step = document.querySelector('[data-transcript-step="thought"]');
			assert.ok(step !== null);
			return step;
		});
		assert.match(thought.textContent ?? "", /I'll check pi__things__workspace and model_provider\./);
		assert.deepEqual(page.errors, []);
	});

	it("opens the newest running call as the run goes on, until the reader opens or closes a step", async () => {
		id = 0;
		const first = [entry("pi.user", { role: "user", content: "go", timestamp: 1 }), calling(["c0"])];
		const { live, flush } = liveStore();
		const conversation = items(first);
		const shared = {
			model: { live, subscribe: conversation.subscribe, items: conversation.items, earlier: () => "start" },
			session: ids.session("session"),
			conversation: ids.conversation("1"),
		} as unknown as TranscriptShared;
		const opened = () =>
			Array.from(document.querySelectorAll<HTMLElement>("[data-step][data-open]"), (step) => step.dataset.step);
		const page = await componentPage({ builtIns: [] });
		page.render(
			<TranscriptContext value={shared}>
				<Steps spot={{ conversation: ids.conversation("1"), run: "c0" }} />
			</TranscriptContext>,
		);
		live.set({ "pi.live": { run: { taskId: 1, inputs: [], turns: 1 } } });
		flush();
		await waitFor(() => assert.deepEqual(opened(), ["c0"]));
		// c0 ends and c1 starts: c1 opens, c0 closes.
		const second = [...first, result("c0"), calling(["c1"])];
		conversation.set(second);
		await waitFor(() => assert.deepEqual(opened(), ["c1"]));
		// The reader opens c0: the open steps are theirs from now on.
		await page.user.click(page.screen.getByRole("button", { name: /c0/ }));
		await waitFor(() => assert.deepEqual(opened(), ["c0", "c1"]));
		conversation.set([...second, result("c1"), calling(["c2"])]);
		await waitFor(() => assert.equal(document.querySelectorAll("[data-step]").length, 3));
		assert.deepEqual(opened(), ["c0", "c1"]);
		assert.deepEqual(page.errors, []);
	});

	// Page audit round 2 (transcript-b P2): after a reload the address's run is not in the newest page, and the view
	// told the reader to press a run.
	it("says a run not loaded is further back, and Load earlier loads the page before", async () => {
		id = 0;
		const { live } = liveStore();
		const conversation = items([
			{ kind: "earlier" },
			entry("pi.user", { role: "user", content: "go", timestamp: 1 }),
		]);
		let loads = 0;
		let retries = 0;
		const shared = {
			model: {
				live,
				subscribe: conversation.subscribe,
				items: conversation.items,
				earlier: () => (loads === 0 ? "more" : "failed"),
				loadEarlier: () => {
					loads++;
					conversation.set(conversation.items());
				},
				retryEarlier: () => retries++,
			},
			session: ids.session("session"),
			conversation: ids.conversation("1"),
		} as unknown as TranscriptShared;
		const page = await componentPage({ builtIns: [] });
		page.render(
			<TranscriptContext value={shared}>
				<Steps spot={{ conversation: ids.conversation("1"), run: "old" }} />
			</TranscriptContext>,
		);
		await page.screen.findByText("This run is further back in the conversation.");
		assert.ok(!document.body.textContent?.includes("Press a run"));
		const load = page.screen.getByRole("button", { name: "Load earlier messages" });
		assert.ok(load.querySelector("svg") !== null);
		await page.user.click(load);
		const retry = await page.screen.findByRole("button", { name: "Retry" });
		assert.ok(retry.querySelector("svg") === null);
		await page.user.click(retry);
		assert.equal(loads, 1);
		assert.equal(retries, 1);
		assert.deepEqual(page.errors, []);
	});

	it("shows a live Thinking… indicator before deltas arrive and auto-expands streaming thinking in real time", async () => {
		id = 0;
		const first = [entry("pi.user", { role: "user", content: "go", timestamp: 1 }), calling(["c0"]), result("c0")];
		const { live, flush } = liveStore();
		const conversation = items(first);
		const shared = {
			model: { live, subscribe: conversation.subscribe, items: conversation.items, earlier: () => "start" },
			session: ids.session("session"),
			conversation: ids.conversation("1"),
		} as unknown as TranscriptShared;
		const opened = () =>
			Array.from(document.querySelectorAll<HTMLElement>("[data-step][data-open]"), (step) => step.dataset.step);
		const page = await componentPage({ builtIns: [] });
		page.render(
			<TranscriptContext value={shared}>
				<Steps spot={{ conversation: ids.conversation("1"), run: "c0" }} />
			</TranscriptContext>,
		);
		// After c0 completes, run is still going while waiting for the model's next response.
		live.set({ "pi.live": { run: { taskId: 1, inputs: [], turns: 1 } } });
		flush();
		await waitFor(() =>
			assert.equal(document.querySelector("[data-transcript-steps-thinking]")?.textContent, "Thinking…"),
		);
		// Streaming thinking arrives: placeholder disappears and the streaming thought auto-expands!
		live.set({
			"pi.live": {
				run: { taskId: 1, inputs: [], turns: 1 },
				generation: {
					attempt: 1,
					message: { timestamp: 2000, content: [{ type: "thinking", thinking: "Inspecting the diff…" }] },
				},
			},
		});
		flush();
		await waitFor(() => assert.deepEqual(opened(), ["t:2000"]));
		assert.ok(document.querySelector("[data-transcript-steps-thinking]") === null);
		assert.match(document.querySelector('[data-step="t:2000"]')?.textContent ?? "", /Inspecting the diff…/);
		// Once answer text begins streaming (no active thought or call), do not show the waiting Thinking… indicator.
		live.set({
			"pi.live": {
				run: { taskId: 1, inputs: [], turns: 1 },
				generation: {
					attempt: 1,
					message: {
						timestamp: 2000,
						content: [
							{ type: "thinking", thinking: "Inspecting the diff…" },
							{ type: "text", text: "Here is the summary." },
						],
					},
				},
			},
		});
		flush();
		await waitFor(() => assert.deepEqual(opened(), []));
		assert.ok(document.querySelector("[data-transcript-steps-thinking]") === null);
		// A streaming tool call follows the thought: auto-open switches to the streaming call.
		live.set({
			"pi.live": {
				run: { taskId: 1, inputs: [], turns: 1 },
				generation: {
					attempt: 1,
					message: {
						timestamp: 2000,
						content: [
							{ type: "thinking", thinking: "Inspecting the diff…" },
							{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "git diff" } },
						],
					},
				},
			},
		});
		flush();
		await waitFor(() => assert.deepEqual(opened(), ["c1"]));
		assert.deepEqual(page.errors, []);
	});
});
