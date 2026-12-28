import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	activateVisibleScrollComponents,
	isImageLine,
	isSixelImageLine,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	setSixelEncoder,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initTheme } from "../src/core/theme/theme.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import {
	extractLocalImagePaths,
	loadLocalImage,
	MessageImagesContainer,
} from "../src/modes/interactive/components/message-images.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";

// Valid 1x1 red PNG
const PNG_1X1_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const PNG_1X1_BYTES = Buffer.from(PNG_1X1_BASE64, "base64");

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("extractLocalImagePaths", () => {
	it("extracts Markdown, backtick, quoted, file://, drag-dropped, and spaced macOS screenshot paths while ignoring fences and URLs", () => {
		const text = [
			"Look at ![home](<./shots/Home Page.png>) and ![dup](./shots/Home%20Page.png)",
			'Saved to `/tmp/pi-codemode-1.png` and "/Users/test/My Folder/chart.webp"',
			"Finder drop: /Users/test/Desktop/Screenshot\\ 2026-11-26\\ at\\ 1.23.45\\ PM.png",
			"Clipboard paste: /Users/test/Desktop/Screenshot 2026-11-26 at 2.00.00 PM.png",
			"Mention: @assets/logo.jpg and file:///tmp/from-url.gif",
			"Ignore https://example.com/remote.png and data:image/png;base64,AAAA",
			"```ts",
			'const ignored = "/tmp/inside-code-fence.png";',
			"```",
		].join("\n");

		const extracted = extractLocalImagePaths(text);
		expect(extracted).toContain("./shots/Home Page.png");
		expect(extracted).toContain("/tmp/pi-codemode-1.png");
		expect(extracted).toContain("/Users/test/My Folder/chart.webp");
		expect(extracted).toContain("/Users/test/Desktop/Screenshot 2026-11-26 at 1.23.45 PM.png");
		expect(extracted).toContain("/Users/test/Desktop/Screenshot 2026-11-26 at 2.00.00 PM.png");
		expect(extracted).toContain("@assets/logo.jpg");
		expect(extracted).toContain("/tmp/from-url.gif");
		expect(extracted.some((p) => p.includes("example.com"))).toBe(false);
		expect(extracted.some((p) => p.includes("inside-code-fence"))).toBe(false);
	});

	it("extracts bare image paths inside prose containing contractions and quotes", () => {
		expect(extractLocalImagePaths("It's at /tmp/shot.png, let's see.")).toEqual(["/tmp/shot.png"]);
		expect(extractLocalImagePaths("I've saved the screenshot to /tmp/frame.png, isn't that better?")).toEqual([
			"/tmp/frame.png",
		]);
		expect(extractLocalImagePaths('He said "check /tmp/quoted.png" earlier.')).toEqual(["/tmp/quoted.png"]);
		// Spaced quoted and unquoted paths must not also extract bare relative suffixes like shot.png or PM.png.
		expect(extractLocalImagePaths('see "/Users/me/Desktop/final shot.png"')).toEqual([
			"/Users/me/Desktop/final shot.png",
		]);
		expect(extractLocalImagePaths('Saved to "/Users/test/My Folder/chart.webp"')).toEqual([
			"/Users/test/My Folder/chart.webp",
		]);
		expect(extractLocalImagePaths("Paste: /Users/test/Desktop/Screenshot 2026-11-26 at 2.00.00 PM.png")).toEqual([
			"/Users/test/Desktop/Screenshot 2026-11-26 at 2.00.00 PM.png",
		]);
		expect(
			extractLocalImagePaths(
				"Compare /Users/me/Desktop/Capture d'écran 2026-11-26 à 12.00.00.png with 'relative/quoted.png'.",
			),
		).toEqual(["/Users/me/Desktop/Capture d'écran 2026-11-26 à 12.00.00.png", "relative/quoted.png"]);
		expect(
			extractLocalImagePaths(
				"Open '/Users/me/Desktop/Capture d'écran 2026-11-26 à 12.00.00.png' and 'not an image' then '/Users/me/Desktop/Capture d'écran.png' please.",
			),
		).toEqual([
			"/Users/me/Desktop/Capture d'écran 2026-11-26 à 12.00.00.png",
			"/Users/me/Desktop/Capture d'écran.png",
		]);
		expect(
			extractLocalImagePaths('<img src="/tmp/hero.png"> <img src=\'/tmp/alt.png\'> "/tmp/glued.png"please'),
		).toEqual(["/tmp/hero.png", "/tmp/alt.png", "/tmp/glued.png"]);
		expect(
			extractLocalImagePaths(
				"Paste: /Users/me/Desktop/Screenshot 2026-11-26 at 1.23.45 PM (2).png, ![shot](/tmp/a(1).png), /tmp/a(b) c.png, (/tmp/dir(v2)/img(1).png), a(1).png, and /tmp/notes (see /tmp/b.png).",
			),
		).toEqual([
			"/Users/me/Desktop/Screenshot 2026-11-26 at 1.23.45 PM (2).png",
			"/tmp/a(1).png",
			"/tmp/a(b) c.png",
			"/tmp/dir(v2)/img(1).png",
			"a(1).png",
			"/tmp/b.png",
		]);
		expect(extractLocalImagePaths("Compare /tmp/before.png and /tmp/after.png")).toEqual([
			"/tmp/before.png",
			"/tmp/after.png",
		]);
	});
});

describe("inline images in UserMessageComponent and AssistantMessageComponent", () => {
	let tempDir: string;

	beforeEach(() => {
		initTheme("dark");
		tempDir = mkdtempSync(join(tmpdir(), "pi-msg-images-"));
	});

	afterEach(() => {
		setSixelEncoder(undefined);
		setCellDimensions({ widthPx: 9, heightPx: 18 });
		resetCapabilitiesCache();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("loadLocalImage resolves macOS narrow-space screenshot paths and rejects fake non-image files", async () => {
		const realShot = join(tempDir, "Screenshot 2026-11-26 at 1.23.45\u202fPM.png");
		const fakePng = join(tempDir, "fake.png");
		writeFileSync(realShot, PNG_1X1_BYTES);
		writeFileSync(fakePng, "not actually a png");

		const loaded = await loadLocalImage(join(tempDir, "Screenshot 2026-11-26 at 1.23.45 PM.png"), tempDir);
		expect(loaded).not.toBeNull();
		if (!loaded) {
			throw new Error("Expected loaded image");
		}
		expect(loaded.mimeType).toBe("image/png");
		expect(loaded.data).toBe(PNG_1X1_BASE64);
		// Percent-encoded CommonMark destination loads the real spaced file while literal %20 names still work first.
		const spacedPath = join(tempDir, "Home Page.png");
		writeFileSync(spacedPath, PNG_1X1_BYTES);
		const encodedLoaded = await loadLocalImage("./Home%20Page.png", tempDir);
		expect(encodedLoaded).not.toBeNull();
		if (!encodedLoaded) {
			throw new Error("Expected encoded loaded image");
		}
		expect(encodedLoaded.filename).toBe(spacedPath);
		expect(encodedLoaded.data).toBe(PNG_1X1_BASE64);
		expect(await loadLocalImage(fakePng, tempDir)).toBeNull();
		expect(await loadLocalImage(join(tempDir, "missing.png"), tempDir)).toBeNull();
		// Unquoted duplicate screenshot names and CommonMark links with balanced parentheses extract & load cleanly.
		const dupShot = join(tempDir, "Screenshot (1).png");
		const mdParenShot = join(tempDir, "a(1).png");
		writeFileSync(dupShot, PNG_1X1_BYTES);
		writeFileSync(mdParenShot, PNG_1X1_BYTES);
		const extracted = extractLocalImagePaths(`Paste: ${dupShot} and ![alt](${mdParenShot})`);
		expect(extracted).toEqual([dupShot, mdParenShot]);
		expect((await loadLocalImage(extracted[0], tempDir))?.filename).toBe(dupShot);
		expect((await loadLocalImage(extracted[1], tempDir))?.filename).toBe(mdParenShot);
	});

	it("renders local path images inline in UserMessageComponent under Sixel, supports live toggle, and keeps OSC 133 off image rows", async () => {
		const shotPath = join(tempDir, "shot.png");
		writeFileSync(shotPath, PNG_1X1_BYTES);

		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 18 });
		setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;100;0;0#0~~~\x1b\\`);

		let resolveLoaded!: () => void;
		const loadedPromise = new Promise<void>((resolve) => {
			resolveLoaded = resolve;
		});

		const component = new UserMessageComponent(`Check ${shotPath}`, undefined, 1, [], undefined, undefined, {
			cwd: tempDir,
			showImages: true,
			imageWidthCells: 4,
			onImageLoaded: () => resolveLoaded(),
		});

		await loadedPromise;
		const withImages = component.render(80);
		const imageRowIndex = withImages.findIndex((line) => isSixelImageLine(line));
		expect(imageRowIndex).toBeGreaterThan(0);
		// OSC 133 end marker must remain on the last text row, never on trailing Sixel or reservation rows.
		expect(withImages[imageRowIndex - 2]).toContain("\x1b]133;B\x07\x1b]133;C\x07");
		expect(withImages.slice(imageRowIndex).some((line) => line.includes("\x1b]133;"))).toBe(false);

		// Turning showImages off restores exact plain text rendering.
		component.setShowImages(false);
		const plain = component.render(80);
		expect(plain.some((line) => isImageLine(line))).toBe(false);
		expect(plain).toEqual(new UserMessageComponent(`Check ${shotPath}`).render(80));
	});

	it("renders attached UserMessage ImageContent and deduplicates identical local file references", async () => {
		const shotPath = join(tempDir, "attached.png");
		writeFileSync(shotPath, PNG_1X1_BYTES);

		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		let resolveLoaded!: () => void;
		const loadedPromise = new Promise<void>((resolve) => {
			resolveLoaded = resolve;
		});

		const component = new UserMessageComponent(`See ${shotPath}`, undefined, 1, [], undefined, undefined, {
			cwd: tempDir,
			showImages: true,
			imageWidthCells: 10,
			images: [{ type: "image", data: PNG_1X1_BASE64, mimeType: "image/png" }],
			onImageLoaded: () => resolveLoaded(),
		});

		await loadedPromise;
		const lines = component.render(80);
		const imageLines = lines.filter((line) => isImageLine(line));
		expect(imageLines).toHaveLength(1);
	});

	it("does not render a resized @file image attachment twice from its <file name> tag while keeping extra paths", async () => {
		const attachedPath = join(tempDir, "large-shot.png");
		const extraPath = join(tempDir, "extra.png");
		// Different valid 1x1 PNG bytes on disk vs resized attached ImageContent payload
		const otherPngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		writeFileSync(attachedPath, PNG_1X1_BYTES);
		writeFileSync(extraPath, Buffer.from(otherPngBase64, "base64"));

		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });

		// Case 1: only `<file name="...">` tag + resized attachment -> must render exactly 1 image (no disk reload).
		const singleComponent = new UserMessageComponent(
			`<file name="${attachedPath}">[Image resized to 1000x1000]</file>\nDescribe this`,
			undefined,
			1,
			[],
			undefined,
			undefined,
			{
				cwd: tempDir,
				showImages: true,
				imageWidthCells: 10,
				images: [{ type: "image", data: otherPngBase64, mimeType: "image/png" }],
			},
		);
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 25);
		});
		expect(singleComponent.render(80).filter((line) => isImageLine(line))).toHaveLength(1);

		// Case 2: `<file name="...">` tag + separate referenced local path -> renders both without duplicating the @file image.
		let resolveExtra!: () => void;
		const extraLoaded = new Promise<void>((resolve) => {
			resolveExtra = resolve;
		});
		const combinedComponent = new UserMessageComponent(
			`<file name="${attachedPath}"></file>\nCompare with ${extraPath}`,
			undefined,
			1,
			[],
			undefined,
			undefined,
			{
				cwd: tempDir,
				showImages: true,
				imageWidthCells: 10,
				images: [{ type: "image", data: PNG_1X1_BASE64, mimeType: "image/png" }],
				onImageLoaded: () => resolveExtra(),
			},
		);
		await extraLoaded;
		expect(combinedComponent.render(80).filter((line) => isImageLine(line))).toHaveLength(2);
	});

	it("renders Markdown and local-path images inline in AssistantMessageComponent once streaming finishes", async () => {
		const shotPath = join(tempDir, "capture.png");
		writeFileSync(shotPath, PNG_1X1_BYTES);

		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		let loadCount = 0;
		let resolveLoaded!: () => void;
		const loadedPromise = new Promise<void>((resolve) => {
			resolveLoaded = resolve;
		});

		const message = createAssistantMessage(`Here is the screenshot:\n\n![Captured](${shotPath})`);
		const component = new AssistantMessageComponent(
			undefined,
			false,
			undefined,
			"Thinking...",
			1,
			[],
			undefined,
			undefined,
			false,
			{
				cwd: tempDir,
				showImages: true,
				imageWidthCells: 12,
				onImageLoaded: () => {
					loadCount++;
					resolveLoaded();
				},
			},
		);

		// While streaming, local paths are not loaded from disk yet.
		component.updateContent(message, true);
		expect(component.render(80).some((line) => isImageLine(line))).toBe(false);
		expect(loadCount).toBe(0);

		// Toggling showImages off -> on mid-stream must still respect the streaming gate (no premature disk load).
		component.setShowImages(false);
		component.setShowImages(true);
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 25);
		});
		expect(component.render(80).some((line) => isImageLine(line))).toBe(false);
		expect(loadCount).toBe(0);

		// Once streaming completes, the image loads and renders inline.
		component.updateContent(message, false);
		await loadedPromise;
		const rendered = component.render(80);
		const imageRow = rendered.findIndex((line) => isImageLine(line));
		expect(imageRow).toBeGreaterThan(0);
		expect(rendered.slice(imageRow).some((line) => line.includes("\x1b]133;"))).toBe(false);

		// Live toggle hides the inline image cleanly.
		component.setShowImages(false);
		expect(component.render(80).some((line) => isImageLine(line))).toBe(false);
	});

	it("reuses Image instances across AssistantMessageComponent invalidate() so Kitty image IDs stay stable", async () => {
		const shotPath = join(tempDir, "stable.png");
		writeFileSync(shotPath, PNG_1X1_BYTES);

		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		let resolveLoaded!: () => void;
		const loadedPromise = new Promise<void>((resolve) => {
			resolveLoaded = resolve;
		});

		const message = createAssistantMessage(`Preview:\n\n![Stable](${shotPath})`);
		const component = new AssistantMessageComponent(
			undefined,
			false,
			undefined,
			"Thinking...",
			1,
			[],
			undefined,
			undefined,
			false,
			{
				cwd: tempDir,
				showImages: true,
				imageWidthCells: 12,
				onImageLoaded: () => resolveLoaded(),
			},
		);

		component.updateContent(message, false);
		await loadedPromise;
		const firstImageLine = component.render(80).find((line) => isImageLine(line));
		expect(firstImageLine).toBeDefined();

		// Routine invalidations (theme preview, output pad, compact view) must keep the exact same Kitty image ID.
		component.invalidate();
		component.setHideThinkingBlock(true);
		const secondImageLine = component.render(80).find((line) => isImageLine(line));
		expect(secondImageLine).toBe(firstImageLine);
	});

	it("defers local file loading with deferFileLoad until activateInViewport({ visible: true })", async () => {
		const shotPath = join(tempDir, "deferred.png");
		writeFileSync(shotPath, PNG_1X1_BYTES);

		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		let loadCount = 0;

		const component = new UserMessageComponent(`Check ${shotPath}`, undefined, 1, [], undefined, undefined, {
			cwd: tempDir,
			showImages: true,
			imageWidthCells: 10,
			deferFileLoad: true,
			onImageLoaded: () => {
				loadCount++;
			},
		});

		// Render to establish child layout, then give time for any async operations.
		component.render(80);
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 50);
		});
		expect(loadCount).toBe(0);
		expect(component.render(80).some((line) => isImageLine(line))).toBe(false);

		// Preload buffer activation (visible: false) traverses CHILD_LAYOUT to
		// MessageImagesContainer but should NOT trigger file loading.
		activateVisibleScrollComponents(component, 0, 0, 100);
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 50);
		});
		expect(loadCount).toBe(0);

		// Visible activation triggers the deferred file load through the layout walk.
		activateVisibleScrollComponents(component, 0, 100);
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 100);
		});
		expect(loadCount).toBe(1);
		expect(component.render(80).some((line) => isImageLine(line))).toBe(true);
	});

	it("loads deferred local images on flush or when resynced after leaving fullscreen", async () => {
		const shotPath = join(tempDir, "flush.png");
		writeFileSync(shotPath, PNG_1X1_BYTES);
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		let isFullscreen = true;
		let resolveResynced!: () => void;
		const resyncLoaded = new Promise<void>((resolve) => {
			resolveResynced = resolve;
		});
		const create = (onImageLoaded?: () => void) =>
			new MessageImagesContainer(String, {
				cwd: tempDir,
				showImages: true,
				deferFileLoad: () => isFullscreen,
				onImageLoaded,
			});
		const flushed = create();
		const resynced = create(resolveResynced);
		flushed.sync(shotPath, [], true);
		resynced.sync(shotPath, [], true);
		expect(flushed.hasImages()).toBe(false);
		expect(resynced.hasImages()).toBe(false);

		await flushed.flushPendingFileLoad();
		expect(flushed.render(80).some(isImageLine)).toBe(true);
		isFullscreen = false;
		resynced.sync(shotPath, [], true);
		await resyncLoaded;
		expect(resynced.render(80).some(isImageLine)).toBe(true);
	});

	it("re-syncs local file images when terminal image capabilities change dynamically", async () => {
		const shotPath = join(tempDir, "dynamic-cap.png");
		writeFileSync(shotPath, PNG_1X1_BYTES);

		// Start detached (no image protocol): plain text stays clean with no images loaded.
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		let resolveLoaded!: () => void;
		const loadedPromise = new Promise<void>((resolve) => {
			resolveLoaded = resolve;
		});
		const container = new MessageImagesContainer(String, {
			cwd: tempDir,
			showImages: true,
			onImageLoaded: () => resolveLoaded(),
		});
		container.sync(`See [plan](file://${shotPath})`, [], true);
		expect(container.hasImages()).toBe(false);
		expect(container.render(80)).toEqual([]);

		// Attach from Ghostty (Kitty Unicode placeholders): invalidate/render triggers image load.
		setCapabilities({
			images: "kitty",
			kittyPlaceholders: true,
			tmuxPassthrough: true,
			trueColor: true,
			hyperlinks: true,
		});
		container.invalidate();
		await loadedPromise;
		expect(container.hasImages()).toBe(true);
		expect(container.render(80).some((line) => line.includes("\u{10eeee}"))).toBe(true);

		// Detach / switch to a text-only terminal: clears file-loaded images cleanly.
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		container.invalidate();
		expect(container.hasImages()).toBe(false);
		expect(container.render(80)).toEqual([]);
	});
});
