// The transcript's picture viewer (`picture-viewer.tsx`): saving a picture whose signed address renews waits for
// that picture's new address even after the viewer steps to another picture.

import assert from "node:assert/strict";
import { it } from "node:test";
import { ImageViewer } from "@earendil-works/elanor-react";
import type { ImageReference } from "@earendil-works/pi-roam/v1/sessions";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { PictureUrls } from "../picture-urls.ts";
import { type PictureItem, PictureViewer } from "../picture-viewer.tsx";
import { Images } from "../rows/images.tsx";
import { TranscriptContext } from "../transcript-context.ts";
import { rowContext } from "./transcript-page.tsx";

function pngDataUrl(color: string): string {
	const canvas = document.createElement("canvas");
	canvas.width = 1;
	canvas.height = 1;
	const context = canvas.getContext("2d");
	assert.ok(context);
	context.fillStyle = color;
	context.fillRect(0, 0, 1, 1);
	return canvas.toDataURL("image/png");
}

await it("downloads a renewed picture after the viewer steps to the next picture", async (t) => {
	const page = await componentPage({ builtIns: [] });
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const downloads: { href: string; download: string }[] = [];
	t.mock.method(HTMLAnchorElement.prototype, "click", function (this: HTMLAnchorElement) {
		downloads.push({ href: this.href, download: this.download });
	});
	const first: ImageReference = {
		type: "image",
		mimeType: "image/png",
		filename: "first.png",
		width: 1,
		height: 1,
		ref: { kind: "queued", item: 1, part: 0 },
	};
	const second: ImageReference = {
		type: "image",
		mimeType: "image/png",
		filename: "second.png",
		width: 1,
		height: 1,
		ref: { kind: "queued", item: 2, part: 0 },
	};
	const [firstOriginal, firstRenewed, secondOriginal, secondRenewed] = [
		pngDataUrl("black"),
		pngDataUrl("white"),
		pngDataUrl("red"),
		pngDataUrl("blue"),
	];
	const firstRenewal = Promise.withResolvers<undefined>();
	let firstOpens = 0;
	let secondOpens = 0;
	const urls = new PictureUrls({
		open: async (ref) => {
			if (ref === first.ref) {
				firstOpens++;
				if (firstOpens > 1) {
					await firstRenewal.promise;
				}
				return { state: "present", url: firstOpens === 1 ? firstOriginal : firstRenewed };
			}
			assert.equal(ref, second.ref);
			secondOpens++;
			return { state: "present", url: secondOpens === 1 ? secondOriginal : secondRenewed };
		},
	});
	const handle = ImageViewer.createHandle<PictureItem>();
	page.render(
		<TranscriptContext value={{ ...rowContext({ pictureUrls: urls }), pictures: handle }}>
			<PictureViewer handle={handle} urls={urls} />
			<Images images={[first, second]} />
		</TranscriptContext>,
	);
	const cells = () => document.querySelectorAll<HTMLButtonElement>("[data-transcript-images] button");
	const viewerText = () => document.querySelector("[data-transcript-viewer]")?.textContent ?? "";
	await waitFor(() => assert.equal(cells().length, 2));
	const firstCell = await waitFor(() => {
		const button = document.querySelector<HTMLButtonElement>("[data-transcript-images] button");
		assert.ok(button);
		return button;
	});
	await page.user.click(firstCell);
	await waitFor(() => assert.ok(viewerText().includes("1 of 2")));
	now += 60 * 60_000;
	await page.user.click(await page.screen.findByRole("button", { name: "Download" }));
	await waitFor(() => assert.equal(firstOpens, 2));
	assert.deepEqual(downloads, [], "waits for the renewed address");
	await page.user.click(await page.screen.findByRole("button", { name: "Next image" }));
	await waitFor(() => assert.ok(viewerText().includes("2 of 2")));
	assert.deepEqual(downloads, [], "stepping to another picture keeps waiting for the requested one");
	firstRenewal.resolve(undefined);
	await waitFor(() => assert.equal(downloads.length, 1));
	assert.deepEqual(downloads, [{ href: firstRenewed, download: "first.png" }]);
	assert.deepEqual(page.errors, []);
});
