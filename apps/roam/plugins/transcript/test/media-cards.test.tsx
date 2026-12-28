// The transcript's file cards before and after opening a native player.
import assert from "node:assert/strict";
import { it } from "node:test";
import { ImageViewer } from "@earendil-works/elanor-react";
import type { MediaReference } from "@earendil-works/pi-roam/v1/sessions";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { AudioFileIcon, DescriptionIcon, PictureAsPdfIcon, VideoFileIcon } from "@earendil-works/pi-roam/v1/web";
import { waitFor, within } from "@testing-library/dom";
import { PictureUrls } from "../picture-urls.ts";
import { type PictureItem, PictureViewer } from "../picture-viewer.tsx";
import { Images } from "../rows/images.tsx";
import { Attachments } from "../rows/media.tsx";
import { TranscriptContext } from "../transcript-context.ts";
import { frame, silence } from "./media-samples.ts";
import { rowContext } from "./transcript-page.tsx";

const audio: MediaReference = {
	type: "audio",
	mimeType: "audio/wav",
	filename: "Voice memo.wav",
	ref: { kind: "queued", item: 1, part: 0 },
};
const video: MediaReference = {
	type: "video",
	mimeType: "video/webm",
	filename: "Walkthrough.webm",
	durationSec: 65.9,
	size: 1_250_000,
	ref: { kind: "queued", item: 1, part: 1 },
};

await it("shows distinct file icons and compact metadata on a narrow screen before requesting any media", async () => {
	const page = await componentPage({ builtIns: [], viewport: { width: 320, height: 680, phone: true } });
	const pdf: MediaReference = {
		type: "document",
		mimeType: "application/pdf",
		filename: "Quarterly planning report.pdf",
		pageCount: 11,
		size: 25_000,
		ref: { kind: "queued", item: 1, part: 2 },
	};
	const zip: MediaReference = {
		type: "document",
		mimeType: "application/zip",
		filename: "Archive.zip",
		ref: { kind: "queued", item: 1, part: 3 },
	};
	page.render(
		<TranscriptContext value={rowContext({ pictureUrls: new PictureUrls(null) })}>
			<Attachments items={[{ ...audio, durationSec: 8 }, video, pdf, zip]} />
			<div hidden>
				<AudioFileIcon />
				<VideoFileIcon />
				<PictureAsPdfIcon />
				<DescriptionIcon />
			</div>
		</TranscriptContext>,
	);
	const cards = await page.screen.findAllByRole("article");
	const expected = document.querySelectorAll("div[hidden] > svg > path");
	assert.equal(cards.length, 4);
	for (const [index, card] of cards.entries()) {
		assert.equal(card.querySelector("svg path")?.getAttribute("d"), expected[index].getAttribute("d"));
		assert.equal(card.scrollWidth, card.clientWidth);
	}
	assert.deepEqual(
		cards.map((card) => Array.from(card.querySelectorAll('[data-variant="soft"]'), (chip) => chip.textContent)),
		[["0:08"], ["1:05", "1.3 MB"], ["11 pages", "25 kB"], []],
	);
	assert.ok(document.querySelector("audio, video, iframe") === null);
});

await it("offers Retry when the browser cannot decode a picture with known dimensions", async () => {
	const page = await componentPage({ builtIns: [] });
	const canvas = document.createElement("canvas");
	const image = {
		type: "image",
		mimeType: "image/png",
		width: canvas.width,
		height: canvas.height,
		ref: { kind: "queued", item: 1, part: 0 },
	} as const;
	let attempts = 0;
	const urls = new PictureUrls({
		open: async () => ({
			state: "present",
			url: ++attempts === 1 ? "data:image/png;base64,AA==" : canvas.toDataURL(),
		}),
	});
	page.render(
		<TranscriptContext value={{ ...rowContext({ pictureUrls: urls }), pictures: ImageViewer.createHandle() }}>
			<Images images={[image]} />
		</TranscriptContext>,
	);
	await page.user.click(await page.screen.findByRole("button", { name: "Retry" }));
	await waitFor(() => {
		const picture = document.querySelector<HTMLImageElement>('[data-transcript-image="loaded"]');
		assert.equal(picture?.naturalWidth, canvas.width);
	});
	assert.equal(attempts, 2);
	assert.ok(document.querySelector("[data-transcript-image-failed]") === null);
});

await it("downloads a picture read by blob reference under its own filename", async (t) => {
	const page = await componentPage({ builtIns: [] });
	const canvas = document.createElement("canvas");
	const image = {
		type: "image",
		mimeType: "image/png",
		filename: "diagram.png",
		width: canvas.width,
		height: canvas.height,
		ref: { kind: "queued", item: 1, part: 0 },
	} as const;
	const downloads: string[] = [];
	t.mock.method(HTMLAnchorElement.prototype, "click", function (this: HTMLAnchorElement) {
		downloads.push(this.download);
	});
	const urls = new PictureUrls({
		open: async () => ({ state: "present", url: canvas.toDataURL() }),
	});
	const handle = ImageViewer.createHandle<PictureItem>();
	page.render(
		<TranscriptContext value={{ ...rowContext({ pictureUrls: urls }), pictures: handle }}>
			<PictureViewer handle={handle} urls={urls} />
			<Images images={[image]} />
		</TranscriptContext>,
	);
	const cell = await waitFor(() => {
		const button = document.querySelector<HTMLButtonElement>("[data-transcript-images] button");
		assert.ok(button);
		return button;
	});
	await page.user.click(cell);
	await page.user.click(await page.screen.findByRole("button", { name: "Download" }));
	await waitFor(() => assert.deepEqual(downloads, ["diagram.png"]));
	assert.deepEqual(page.errors, []);
});

await it("recovers a withdrawn playback address without losing the position, speed, or download", async (t) => {
	const page = await componentPage({ builtIns: [] });
	t.mock.method(HTMLMediaElement.prototype, "play", async () => {});
	const duplicate: MediaReference = { ...audio, ref: { kind: "queued", item: 2, part: 0 }, sharedWith: audio.ref };
	const wav = `data:audio/wav;base64,${btoa(String.fromCharCode(...silence()))}`;
	const urls = new PictureUrls({
		open: async (ref) => ({ state: "present", url: `${wav}#${ref === audio.ref ? "first" : "second"}` }),
	});
	page.render(
		<TranscriptContext value={rowContext({ pictureUrls: urls })}>
			<Attachments items={[audio, duplicate]} />
		</TranscriptContext>,
	);
	for (const play of await page.screen.findAllByRole("button", { name: "Play" })) {
		await page.user.click(play);
	}
	const player = await waitFor(() => {
		const players = document.querySelectorAll("audio");
		assert.equal(players.length, 2);
		assert.equal(players[1].duration, 1);
		return players[1];
	});
	assert.ok(player.src.endsWith("#first"));
	player.currentTime = 0.5;
	player.playbackRate = 1.5;
	player.dispatchEvent(new Event("error"));
	await waitFor(() => {
		assert.ok(player.src.endsWith("#second"));
		assert.equal(player.duration, 1);
		assert.equal(player.currentTime, 0.5);
		assert.equal(player.playbackRate, 1.5);
		assert.ok(
			[...document.querySelectorAll<HTMLAnchorElement>("a[download]")].every((link) => link.href === player.src),
		);
	});
});

await it("reads browser duration and controls each player's speed with the keyboard and pointer", async () => {
	const page = await componentPage({ builtIns: [], viewport: { width: 320, height: 680, phone: true } });
	const wav = `data:audio/wav;base64,${btoa(String.fromCharCode(...silence()))}`;
	const webm = `data:video/webm;base64,${btoa(String.fromCharCode(...frame))}`;
	const pictureUrls = new PictureUrls({
		open: async (ref) => ({ state: "present", url: ref.part === 0 ? wav : webm }),
	});
	page.render(
		<TranscriptContext value={rowContext({ pictureUrls })}>
			<Attachments items={[audio, video]} />
		</TranscriptContext>,
	);
	for (const play of await page.screen.findAllByRole("button", { name: "Play" })) {
		await page.user.click(play);
	}
	await page.screen.findByText("0:01");
	for (const type of ["audio", "video"] as const) {
		const card = document.querySelector<HTMLElement>(`[data-transcript-attachment="${type}"]`);
		assert.ok(card);
		const speeds = within(await within(card).findByRole("group", { name: "Playback speed" }));
		const player = card.querySelector(type);
		assert.ok(player);
		player.preservesPitch = false;
		speeds.getByRole("button", { name: "1x", pressed: true }).focus();
		await page.user.keyboard("{ArrowRight}{Enter}");
		await waitFor(() => assert.equal(player.playbackRate, 1.25));
		assert.equal(player.preservesPitch, true);
		await page.user.click(speeds.getByRole("button", { name: "1.5x" }));
		assert.equal(player.playbackRate, 1.5);
		await page.user.click(speeds.getByRole("button", { name: "2x" }));
		assert.equal(player.playbackRate, 2);
		await speeds.findByRole("button", { name: "2x", pressed: true });
		assert.equal(card.scrollWidth, card.clientWidth);
		player.playbackRate = 1;
		await speeds.findByRole("button", { name: "1x", pressed: true });
		speeds.getByRole("button", { name: "1x" }).focus();
		player.dispatchEvent(new Event("error"));
		await waitFor(() => assert.ok(document.activeElement === card.querySelector("a[download]")));
		assert.ok(within(card).queryByRole("group", { name: "Playback speed" }) === null);
	}
	assert.deepEqual(page.errors, []);
});
