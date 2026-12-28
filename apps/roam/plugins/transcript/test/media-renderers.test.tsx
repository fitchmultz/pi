// Attachment rows, tool output, and the browser addresses opened on demand in Chromium.
// roam-test: plugins test/plugins/transcript-probe
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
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
import { frame, reportPdf, silence } from "./media-samples.ts";
import { rowEntry as entry, rowContext, transcriptPage } from "./transcript-page.tsx";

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

await it("previews and downloads one signed PDF, including a seek across the worker's chunk boundary", async () => {
	const world = await transcriptPage({ name: "Attachment" }, async () => ({}));
	const probe = await world.probe();
	const documentText = reportPdf();
	await probe.say({ text: "Report", pdf: btoa(documentText), from: world.reader }, context);
	world.show();
	const preview = await waitFor(() => {
		const button = document.querySelector<HTMLButtonElement>('[data-media-action="preview"]');
		assert.ok(button);
		return button;
	});
	await world.page.user.click(preview);
	const url = await waitFor(() => {
		const link = document.querySelector<HTMLAnchorElement>('a[download="report.pdf"]');
		assert.ok(link);
		assert.equal(document.querySelector<HTMLIFrameElement>('iframe[title="report.pdf"]')?.src, link.href);
		return link.href;
	});
	assert.equal(new URL(url).origin, location.origin);
	assert.ok(new URL(url).pathname.startsWith("/x/pi.sessions/media/"));
	const start = MEDIA_CHUNK_BYTES - 3;
	const seek = await fetch(url, { headers: { Range: `bytes=${start}-${start + 9}` } });
	assert.equal(seek.status, 206);
	assert.equal(await seek.text(), "0123456789");
	const download = await fetch(url);
	assert.equal(download.status, 200);
	assert.equal(download.headers.get("Content-Type"), "application/pdf");
	assert.deepEqual(new Uint8Array(await download.arrayBuffer()), new TextEncoder().encode(documentText));
	await waitFor(() => {
		const viewer = document.querySelector<HTMLIFrameElement>('iframe[title="report.pdf"]');
		assert.ok(viewer?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) === true);
		assert.equal(viewer.contentDocument?.contentType, "application/pdf");
	});
	assert.deepEqual(world.page.errors, []);
});

await it("loads only on intent, carries out the chosen action, keeps downloads on decode errors, and drops addresses", async (t) => {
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
	const addresses = new Map([
		[audio.ref, `data:audio/wav;base64,${btoa(String.fromCharCode(...silence()))}`],
		[video.ref, `data:video/webm;base64,${btoa(String.fromCharCode(...frame))}`],
		[pdf.ref, "about:blank#report"],
	]);
	let opens = 0;
	const urls = new PictureUrls({
		open: async (ref) => {
			opens++;
			if (ref === missing.ref) {
				return { state: "missing", placeholder };
			}
			const url = addresses.get(ref);
			assert.ok(url !== undefined);
			return { state: "present", url };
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
	assert.equal(opens, 0);
	for (const button of document.querySelectorAll<HTMLButtonElement>('[data-media-action="play"]')) {
		button.click();
	}
	const [preview, save] = document.querySelectorAll('[data-transcript-attachment="document"]');
	preview.querySelector<HTMLButtonElement>('[data-media-action="preview"]')?.click();
	save.querySelector<HTMLButtonElement>('[data-media-action="download"]')?.click();
	await waitFor(() => assert.ok(document.body.textContent.includes(placeholder)));
	await waitFor(() => assert.ok(document.querySelector('a[download="report.pdf"]')));
	assert.equal(opens, 4);
	const link = document.querySelector<HTMLAnchorElement>('a[download="report.pdf"]');
	assert.ok(link);
	await waitFor(() => assert.deepEqual(downloads, [link.href]));
	assert.equal(document.querySelector<HTMLIFrameElement>('iframe[title="report.pdf"]')?.src, link.href);
	document
		.querySelector<HTMLButtonElement>('[data-transcript-media="document"] [data-media-action="preview"]')
		?.click();
	await waitFor(() => assert.equal(document.querySelectorAll('iframe[title="report.pdf"]').length, 2));
	assert.equal(opens, 4, "preview after download reuses the PDF address");
	assert.equal(downloads.length, 1);
	assert.equal(link.href, addresses.get(pdf.ref));
	assert.equal(document.querySelector<HTMLAnchorElement>('a[target="_blank"]')?.href, link.href);
	for (const type of ["audio", "video"] as const) {
		const selector = `[data-transcript-media="${type}"] ${type}[controls]`;
		await waitFor(() => assert.ok(document.querySelector(selector)));
		const player = document.querySelector<HTMLMediaElement>(selector);
		assert.ok(player);
		const src = player.src;
		assert.equal(src, addresses.get(type === "audio" ? audio.ref : video.ref));
		assert.ok(plays.includes(src));
		const saved = document.querySelector<HTMLAnchorElement>(`a[download][href="${src}"]`);
		assert.ok(saved);
		const focused: HTMLElement = type === "audio" ? player : link;
		focused.focus();
		assert.ok(document.activeElement === focused);
		player.dispatchEvent(new Event("error"));
		await waitFor(() => assert.ok(document.querySelector(selector) === null));
		await waitFor(() => assert.ok(document.activeElement === (type === "audio" ? saved : link)));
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

await it("keeps the PDF viewer unmounted until a stale download address has been renewed", async (t) => {
	const page = await componentPage({ builtIns: [] });
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const download = t.mock.method(HTMLAnchorElement.prototype, "click", () => undefined);
	const refreshed = Promise.withResolvers<undefined>();
	let opens = 0;
	const urls = new PictureUrls({
		open: async () => {
			if (++opens > 1) {
				await refreshed.promise;
			}
			return { state: "present", url: `about:blank#${opens}` };
		},
	});
	page.render(
		<TranscriptContext value={rowContext({ pictureUrls: urls })}>
			<Attachments items={[pdf]} />
		</TranscriptContext>,
	);
	await page.user.click(await page.screen.findByRole("button", { name: "Download" }));
	await waitFor(() => assert.equal(download.mock.callCount(), 1));
	now += 60 * 60_000;
	await page.user.click(await page.screen.findByRole("button", { name: "Preview" }));
	assert.equal(opens, 2);
	assert.ok(document.querySelector("iframe") === null);
	refreshed.resolve(undefined);
	await waitFor(() => assert.equal(document.querySelector("iframe")?.src, "about:blank#2"));
});

await it("renews expired PDF links before downloading or navigating a new tab", async (t) => {
	const page = await componentPage({ builtIns: [] });
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	let opens = 0;
	const urls = new PictureUrls({
		open: async () => ({ state: "present", url: `about:blank#${++opens}` }),
	});
	const tab = document.body.appendChild(document.createElement("iframe"));
	t.after(() => tab.remove());
	const opened = t.mock.method(window, "open", () => tab.contentWindow);
	const downloads: string[] = [];
	const intercept = (event: MouseEvent) => {
		const link = event.target instanceof Element ? event.target.closest("a") : null;
		if (!link || event.defaultPrevented) {
			return;
		}
		event.preventDefault();
		if (link.hasAttribute("download")) {
			downloads.push(link.href);
		}
	};
	document.addEventListener("click", intercept);
	t.after(() => document.removeEventListener("click", intercept));
	page.render(
		<TranscriptContext value={rowContext({ pictureUrls: urls })}>
			<Attachments items={[pdf]} />
		</TranscriptContext>,
	);
	await page.user.click(await page.screen.findByRole("button", { name: "Preview" }));
	const download = await page.screen.findByRole("link", { name: "Download" });
	await page.user.click(download);
	assert.deepEqual(downloads, ["about:blank#1"]);
	now += 60 * 60_000;
	await page.user.click(download);
	assert.equal(opens, 2);
	await waitFor(() => assert.deepEqual(downloads, ["about:blank#1", "about:blank#2"]));
	now += 60 * 60_000;
	await page.user.click(await page.screen.findByRole("link", { name: "Open in tab" }));
	assert.equal(opened.mock.callCount(), 1);
	await waitFor(() => assert.equal(tab.contentWindow?.location.href, "about:blank#3"));
	assert.equal(opens, 3);
});

await it("keeps the active playback rate when tapped again", async (t) => {
	const page = await componentPage({ builtIns: [] });
	t.mock.method(HTMLMediaElement.prototype, "play", async () => {});
	const url = `data:audio/wav;base64,${btoa(String.fromCharCode(...silence()))}`;
	const urls = new PictureUrls({ open: async () => ({ state: "present", url }) });
	page.render(
		<TranscriptContext value={rowContext({ pictureUrls: urls })}>
			<Attachments items={[audio]} />
		</TranscriptContext>,
	);
	await page.user.click(await page.screen.findByRole("button", { name: "Play" }));
	const speed = await page.screen.findByText("1.5x");
	await page.user.click(speed);
	await waitFor(() => assert.equal(document.querySelector("audio")?.playbackRate, 1.5));
	await page.user.click(speed);
	assert.equal(document.querySelector("audio")?.playbackRate, 1.5);
	assert.deepEqual(page.errors, []);
});

await it("gives each attachment action a 48px touch target before and after loading", async (t) => {
	const page = await componentPage({ builtIns: [], viewport: { width: 400, height: 800, phone: true } });
	assert.ok(matchMedia("(pointer: coarse)").matches);
	t.mock.method(HTMLAnchorElement.prototype, "click", () => undefined);
	const urls = new PictureUrls({
		open: async (ref) =>
			ref === missing.ref ? { state: "missing", placeholder } : { state: "present", url: "about:blank#report" },
	});
	page.render(
		<TranscriptContext value={rowContext({ pictureUrls: urls })}>
			<Attachments items={[missing, pdf]} />
		</TranscriptContext>,
	);
	const target = (element: Element) => {
		const { width, height } = element.getBoundingClientRect();
		assert.ok(width >= 48 && height >= 48, `${element.outerHTML}: ${width}x${height}`);
	};
	const play = await page.screen.findByRole("button", { name: "Play" });
	target(play);
	target(await page.screen.findByRole("button", { name: "Preview" }));
	const downloads = await page.screen.findAllByRole("button", { name: "Download" });
	downloads.forEach(target);
	await page.user.click(downloads[1]);
	await page.user.click(play);
	target(await page.screen.findByRole("button", { name: "Retry" }));
	target(await page.screen.findByRole("link", { name: "Download" }));
	target(await page.screen.findByRole("button", { name: "Preview" }));
});

await it("keeps the seek position and speed when a player renews its expired address", async (t) => {
	const page = await componentPage({ builtIns: [] });
	t.mock.method(HTMLMediaElement.prototype, "play", async () => {});
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const wav = `data:audio/wav;base64,${btoa(String.fromCharCode(...silence()))}`;
	let opens = 0;
	const urls = new PictureUrls({
		open: async () => ({ state: "present", url: `${wav}#${++opens}` }),
	});
	page.render(
		<TranscriptContext value={rowContext({ pictureUrls: urls })}>
			<Attachments items={[audio]} />
		</TranscriptContext>,
	);
	await page.user.click(await page.screen.findByRole("button", { name: "Play" }));
	const player = await waitFor(() => {
		const element = document.querySelector("audio");
		assert.ok(element !== null);
		assert.equal(element.duration, 1);
		return element;
	});
	player.currentTime = 0.5;
	player.playbackRate = 1.5;
	now += 60 * 60_000;
	player.dispatchEvent(new Event("error"));
	await waitFor(() => {
		assert.ok(player.src.endsWith("#2"));
		assert.equal(player.duration, 1);
		assert.equal(player.currentTime, 0.5);
		assert.equal(player.playbackRate, 1.5);
		assert.equal(document.querySelector<HTMLAnchorElement>("a[download]")?.href, player.src);
	});
	assert.equal(opens, 2);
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
		open: async (ref) => {
			await transfer.promise;
			return { state: "present", url: ref.kind === "queued" ? "about:blank#archive" : "about:blank#pdf" };
		},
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
	assert.ok(document.activeElement === buttons[0]);
	const card = buttons[0].closest("article");
	assert.ok(card);
	await page.user.keyboard("{Enter}");
	assert.ok(document.activeElement === card);
	transfer.resolve(undefined);
	await waitFor(() => assert.ok(document.activeElement === card.querySelector("a[download]")));
	await page.user.click(buttons[1]);
	await waitFor(() => assert.equal(clicked.mock.callCount(), 2));
	assert.equal(opened.mock.callCount(), 0);
	assert.ok(document.querySelector('iframe, a[target="_blank"], [data-media-action="preview"]') === null);
	page.render(null);
	await waitFor(() => assert.equal(urls.state(pdf).kind, "loading"));
});

await it("hands an in-flight preview to its committed row, sharing bytes but not actions with a duplicate", async () => {
	const page = await componentPage({ builtIns: [] });
	const pending = Promise.withResolvers<undefined>();
	let reads = 0;
	const urls = new PictureUrls({
		open: async () => {
			reads++;
			await pending.promise;
			return { state: "present", url: "about:blank#report" };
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
	assert.ok(document.querySelector('iframe[title="duplicate.pdf"]') === null);
	await page.user.click(previews()[0]);
	await waitFor(() => assert.ok(document.querySelector('iframe[title="duplicate.pdf"]')));
	assert.equal(reads, 1);
	assert.equal(urls.state(duplicate), urls.state(placed));
	const sharedState = urls.state(duplicate);
	assert.ok(sharedState.kind === "loaded" || sharedState.kind === "media");
	assert.equal(document.querySelector<HTMLAnchorElement>('a[download="duplicate.pdf"]')?.href, sharedState.src);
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
