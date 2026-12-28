// Attachment rows, tool output, range continuation, and object URL lifetimes in Chromium.
import assert from "node:assert/strict";
import { it } from "node:test";
import { MEDIA_CHUNK_BYTES, type MediaReference } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { CallParts, OUTPUT_PART } from "../call-parts.tsx";
import { toolCallOf } from "../cards.ts";
import { transcriptFigures } from "../conversation-figures.ts";
import { LiveStore } from "../live-store.ts";
import { PictureUrls } from "../picture-urls.ts";
import { EntryRow } from "../rows/entry-row.tsx";
import { QueuedRow } from "../rows/live-rows.tsx";
import { Attachments } from "../rows/media.tsx";
import { UserRow } from "../rows/user-row.tsx";
import { TranscriptContext } from "../transcript-context.ts";
import { rowEntry as entry, rowContext } from "./transcript-page.tsx";

const session = ids.session("test");
const audio: MediaReference = {
	type: "audio",
	mimeType: "audio/wav",
	ref: { kind: "entry", entry: ids.entry(1), message: 0, part: 0 },
};
const video: MediaReference = { type: "video", mimeType: "video/webm", ref: { kind: "queued", item: 1, part: 0 } };
const pdf: MediaReference = {
	type: "document",
	mimeType: "application/pdf",
	filename: "report.pdf",
	ref: { kind: "entry", entry: ids.entry(2), message: 0, part: 0 },
};
const missing: MediaReference = { ...audio, ref: { kind: "entry", entry: ids.entry(3), message: 0, part: 0 } };
const placeholder = "[Audio unavailable: missing data]";

/** One black frame, WebM/VP8, for the native player. */
const frame = Uint8Array.from(
	atob(
		"GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIG7TbuMU6uEElTDZ1OsggEI7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmlSrXsYMPQkBNgIRMYXZmV0GETGF2ZhZUrmvIrgEAAAAAAAA/14EBc8WIAAAAAAAAAAGcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4Q7msoA4JCwgQi6gQiagQJVsIRVuYEBElTDZ6xzc6ljwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJEh4tMYXZjIGxpYnZweB9DtnWo54EAo6OBAACAEAIAnQEqCAAIAABHCIWFiJmEiAICAAwNYAD+/6tQgA==",
	),
	(ch) => ch.charCodeAt(0),
);

/** One second of 8-bit mono silence. */
function silence() {
	const bytes = new Uint8Array(8044).fill(128);
	bytes.set(
		Uint8Array.from(atob("UklGRmQfAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YUAfAAA="), (ch) => ch.charCodeAt(0)),
	);
	return bytes;
}

await it("loads only on intent, carries out the chosen action, keeps downloads on decode errors, and releases URLs", async (t) => {
	const page = await componentPage({ builtIns: [] });
	const plays: string[] = [];
	t.mock.method(HTMLMediaElement.prototype, "play", function (this: HTMLMediaElement) {
		plays.push(this.src);
		return Promise.reject(new DOMException("Gesture expired", "NotAllowedError"));
	});
	const downloads: string[] = [];
	const intercept = (event: MouseEvent) => {
		if (event.target instanceof HTMLAnchorElement && event.target.hasAttribute("download")) {
			event.preventDefault();
			downloads.push(event.target.href);
		}
	};
	document.addEventListener("click", intercept);
	t.after(() => {
		document.removeEventListener("click", intercept);
	});
	const doc = new Uint8Array(MEDIA_CHUNK_BYTES + 15);
	doc.set(new TextEncoder().encode("%PDF-1.7\n"));
	const payload = new Map([
		[audio.ref, silence()],
		[video.ref, frame],
		[pdf.ref, doc],
	]);
	const reads: number[] = [];
	let infoRequests = 0;
	const urls = new PictureUrls({
		mediaInfo: async (ref) => {
			infoRequests++;
			const item = [audio, video, pdf, missing].find((each) => each.ref === ref);
			assert.ok(item);
			const info = { kind: item.type, mimeType: item.mimeType, size: payload.get(ref)?.length ?? 0 };
			return item === missing ? { ...info, state: "missing", placeholder } : { ...info, state: "present" };
		},
		media: async ({ ref, offset, length }) => {
			const bytes = payload.get(ref);
			assert.ok(bytes);
			if (ref === pdf.ref) {
				reads.push(offset);
			}
			const chunk = bytes.slice(offset, offset + length);
			const next = offset + chunk.length;
			return { state: "present", bytes: chunk, offset, total: bytes.length, next, eof: next === bytes.length };
		},
	});
	const live = new LiveStore(() => () => {});
	live.set({ "pi.inbox": { items: [{ id: 1, mode: "followUp", content: [video] }] } });
	live.settle();
	const shared = rowContext({
		model: { live },
		pictureUrls: urls,
		session,
		conversation: ids.conversation("1"),
	});
	const user = entry(1, "pi.user", [audio]);
	const result = entry(2, "pi.tool-result", [pdf]);
	const tool = toolCallOf(
		{ kind: "call", toolCall: "read", name: "read_mcp_resource", entry: user, result, args: {} },
		undefined,
		undefined,
		"done",
		session,
	);
	page.render(
		<TranscriptContext value={shared}>
			<UserRow entry={user} />
			<QueuedRow item={1} />
			<EntryRow entry={entry(3, "custom.note", [missing])} />
			<EntryRow entry={entry(2, "custom.report", [pdf])} />
			<CallParts place="run" tool={tool} file={undefined} input={null} output={null} part={OUTPUT_PART} />
		</TranscriptContext>,
	);
	const buttons = () => document.querySelectorAll<HTMLButtonElement>("[data-media-action]");
	await waitFor(() => assert.equal(buttons().length, 10));
	assert.ok(document.body.textContent.includes("report.pdf"));
	assert.equal(infoRequests, 0);
	assert.deepEqual(reads, []);
	for (const button of document.querySelectorAll<HTMLButtonElement>('[data-media-action="play"]')) {
		button.click();
	}
	const [preview, save] = document.querySelectorAll('[data-transcript-attachment="document"]');
	preview.querySelector<HTMLButtonElement>('[data-media-action="preview"]')?.click();
	save.querySelector<HTMLButtonElement>('[data-media-action="download"]')?.click();
	await waitFor(() => assert.ok(document.body.textContent.includes(placeholder)));
	await waitFor(() => assert.ok(document.querySelector('a[download="report.pdf"]')));
	assert.deepEqual(reads, [0, MEDIA_CHUNK_BYTES]);
	const link = document.querySelector<HTMLAnchorElement>('a[download="report.pdf"]');
	assert.ok(link);
	await waitFor(() => assert.deepEqual(downloads, [link.href]));
	assert.equal(document.querySelector<HTMLIFrameElement>('iframe[title="report.pdf"]')?.src, link.href);
	document
		.querySelector<HTMLButtonElement>('[data-transcript-media="document"] [data-media-action="preview"]')
		?.click();
	await waitFor(() => assert.equal(document.querySelectorAll('iframe[title="report.pdf"]').length, 2));
	assert.deepEqual(reads, [0, MEDIA_CHUNK_BYTES], "preview after download reuses the loaded PDF");
	assert.equal(downloads.length, 1);
	assert.equal((await (await fetch(link.href)).arrayBuffer()).byteLength, doc.length);
	assert.equal(document.querySelector<HTMLAnchorElement>('a[target="_blank"]')?.href, link.href);
	for (const type of ["audio", "video"] as const) {
		const selector = `[data-transcript-media="${type}"] ${type}[controls]`;
		await waitFor(() => assert.ok(document.querySelector(selector)));
		const player = document.querySelector<HTMLMediaElement>(selector);
		assert.ok(player);
		const src = player.src;
		assert.match(src, /^blob:/);
		assert.ok(plays.includes(src));
		const saved = document.querySelector<HTMLAnchorElement>(`a[download][href="${src}"]`);
		assert.ok(saved);
		const focused: HTMLElement = type === "audio" ? player : link;
		focused.focus();
		assert.equal(document.activeElement, focused);
		player.dispatchEvent(new Event("error"));
		await waitFor(() => assert.equal(document.querySelector(selector), null));
		await waitFor(() => assert.equal(document.activeElement, type === "audio" ? saved : link));
		assert.ok(
			document.body.textContent.includes(`[${type === "audio" ? "Audio" : "Video"} unavailable: unable to decode]`),
		);
		assert.ok(
			[...document.querySelectorAll<HTMLAnchorElement>("a[download]")].some((download) => download.href === src),
		);
	}
	page.render(null);
	await waitFor(() => {
		for (const item of [audio, video, pdf, missing]) {
			assert.equal(urls.state(item).kind, "loading");
		}
	});
	assert.deepEqual(page.errors, []);
});

await it("offers only Download for archives and for PDFs without a browser viewer", async (t) => {
	const page = await componentPage({
		builtIns: [],
		viewport: { width: 320, height: 680, phone: true },
		colorScheme: "dark",
	});
	Object.defineProperty(navigator, "pdfViewerEnabled", { value: false, configurable: true });
	t.after(() => {
		Reflect.deleteProperty(navigator, "pdfViewerEnabled");
	});
	const archive: MediaReference = {
		type: "document",
		mimeType: "application/zip",
		filename: `${"Quarterly-planning-".repeat(5)}archive.zip`,
		size: 3,
		ref: { kind: "queued", item: 2, part: 3 },
	};
	const transfer = Promise.withResolvers<undefined>();
	const urls = new PictureUrls({
		mediaInfo: async (ref) => {
			await transfer.promise;
			return {
				kind: "document",
				mimeType: ref.kind === "queued" ? archive.mimeType : pdf.mimeType,
				size: 3,
				state: "present",
			};
		},
		media: async () => ({ state: "present", offset: 0, next: 3, total: 3, eof: true, bytes: new Uint8Array(3) }),
	});
	const clicked = t.mock.method(HTMLAnchorElement.prototype, "click", () => undefined);
	const opened = t.mock.method(window, "open", () => null);
	page.render(
		<TranscriptContext value={rowContext({ pictureUrls: urls })}>
			<Attachments items={[pdf, archive]} />
		</TranscriptContext>,
	);
	await waitFor(() => assert.equal(document.querySelectorAll("[data-media-action]").length, 2));
	const buttons = document.querySelectorAll<HTMLButtonElement>('[data-media-action="download"]');
	assert.equal(buttons.length, 2);
	assert.equal(document.documentElement.scrollWidth, document.documentElement.clientWidth);
	assert.equal(window.matchMedia("(prefers-color-scheme: dark)").matches, true);
	await page.user.tab();
	assert.equal(document.activeElement, buttons[0]);
	const card = buttons[0].closest("article");
	assert.ok(card);
	await page.user.keyboard("{Enter}");
	assert.equal(document.activeElement, card);
	transfer.resolve(undefined);
	await waitFor(() => assert.equal(document.activeElement, card.querySelector("a[download]")));
	await page.user.click(buttons[1]);
	await waitFor(() => assert.equal(clicked.mock.callCount(), 2));
	assert.equal(opened.mock.callCount(), 0);
	assert.equal(document.querySelector('iframe, a[target="_blank"], [data-media-action="preview"]'), null);
	page.render(null);
	await waitFor(() => assert.equal(urls.state(pdf).kind, "loading"));
});

await it("hands an in-flight preview to its committed row, sharing bytes but not actions with a duplicate", async () => {
	const page = await componentPage({ builtIns: [] });
	const pending = Promise.withResolvers<undefined>();
	let reads = 0;
	const urls = new PictureUrls({
		mediaInfo: async () => ({ kind: "document", state: "present", mimeType: pdf.mimeType, size: 3 }),
		media: async () => {
			reads++;
			await pending.promise;
			return { state: "present", offset: 0, next: 3, eof: true, total: 3, bytes: new Uint8Array(3) };
		},
	});
	const queued: MediaReference = { ...pdf, ref: { kind: "queued", item: 7, part: 0 } };
	const placed: MediaReference = { ...pdf, queuedAs: 7, sharedWith: queued.ref };
	const duplicate: MediaReference = {
		...pdf,
		filename: "duplicate.pdf",
		sharedWith: queued.ref,
		ref: { kind: "entry", entry: ids.entry(4), message: 0, part: 0 },
	};
	const shared = rowContext({ pictureUrls: urls });
	const render = (item: MediaReference) =>
		page.render(
			<TranscriptContext value={shared}>
				<Attachments key={item.ref.kind} items={[item, duplicate]} />
			</TranscriptContext>,
		);
	render(queued);
	const previews = () => document.querySelectorAll<HTMLButtonElement>('[data-media-action="preview"]');
	await waitFor(() => assert.equal(previews().length, 2));
	await page.user.click(previews()[0]);
	await waitFor(() => assert.equal(reads, 1));
	const previous = previews()[0];
	render(placed);
	await waitFor(() => assert.equal(previous.isConnected, false));
	assert.equal(previews().length, 1);
	pending.resolve(undefined);
	await waitFor(() => assert.ok(document.querySelector('iframe[title="report.pdf"]')));
	assert.equal(document.querySelector('iframe[title="duplicate.pdf"]'), null);
	await page.user.click(previews()[0]);
	await waitFor(() => assert.ok(document.querySelector('iframe[title="duplicate.pdf"]')));
	assert.equal(reads, 1);
	assert.equal(urls.state(duplicate), urls.state(placed));
	page.render(null);
	await waitFor(() => assert.equal(urls.state(placed).kind, "loading"));
});

await it("uses the same modality hints for visible content and emptied mention blocks", () => {
	const tokens = (part: object) => transcriptFigures([{ kind: "entry", entry: entry(1, "pi.user", [part]) }]).context;
	for (const [part, count] of [
		[{ type: "image", width: 512, height: 384 }, 192],
		[{ type: "audio", durationSec: 12 }, 384],
		[{ type: "video", durationSec: 10, options: { layers: ["frames"], startSec: 2, endSec: 5, fps: 2 } }, 1548],
		[{ type: "document", pageCount: 5, options: { startPage: 2, endPage: 3 } }, 1120],
		[{ type: "document", size: 700 }, 200],
	] as const) {
		assert.equal(tokens(part), count);
		assert.equal(tokens({ type: "text", text: "", emptied: part }), count);
	}
});
