// The view's drop zone (`attach-drop.tsx`) in a page: files dragged over it while its composer can attach
// show the scrim; the composer ceasing to attach mid-drag takes the scrim away at the next drag event. Mentions
// dragged from this page's origin (`dragMentions`) show the mentions' scrim and go to the composer as chips, also when
// dropped on what the zone covers (the field, whose own capturing drop never sees them); mentions it can't read (from
// another origin) insert nothing and are left to the field. What a drag's data reads as is `mention-drag.test.tsx`'s.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { MentionPart, MentionTypeName } from "@earendil-works/pi-roam/v1/mentions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { dragMentions } from "@earendil-works/pi-roam/v1/web/mentions";
import { waitFor } from "@testing-library/dom";
import { type DragData, drag, dragData } from "../../../test/drag-data.ts";
import { pasteKeys } from "../../../test/platform.ts";
import { AttachDropZone } from "../attach-drop.tsx";
import type { ComposerHandle, ComposerSegment } from "../contract.web.ts";

/** A drag of files over `element`. */
const dragFiles = (element: Element) => drag(element, "dragover", dragData([new File(["a"], "a.txt")]));

/** A file's mention as the Files pane's rows drag it. */
const FILE: MentionPart = {
	kind: "mention",
	type: "pi.files.file" as MentionTypeName,
	subject: { machine: "m1", path: "/w/a.txt" },
	label: "a.txt",
};

/** A folder's mention as the Files pane's rows drag it. */
const FOLDER: MentionPart = { ...FILE, subject: { machine: "m1", path: "/w/src" }, label: "src/" };

/** No quote is made here. */
const NOTHING = () => {};

describe("the view's drop zone", () => {
	let page: ComponentPage;
	/** What the composer was given to insert, in order. */
	let inserted: (string | readonly ComposerSegment[])[];
	/** Files attached through the composer handle, in order. */
	let attached: (readonly File[])[];
	let handle: { current: ComposerHandle | null };

	beforeEach(async () => {
		inserted = [];
		attached = [];
		handle = {
			current: {
				quote: NOTHING,
				attach: (files) => void attached.push(files),
				insert: (value) => void inserted.push(value),
				fill: NOTHING,
			},
		};
		page = await componentPage({ builtIns: [] });
	});

	/** The zone drawn around a stand-in of the composer's field, which takes every drop it sees, as Elanor's does. */
	const drawn = async (): Promise<{
		readonly zone: Element;
		readonly field: Element;
		readonly fieldDrops: () => number;
	}> => {
		let drops = 0;
		page.render(
			<AttachDropZone to={handle}>
				<p data-inside="">transcript</p>
				<div
					data-field=""
					ref={(field) =>
						field?.addEventListener(
							"drop",
							() => {
								drops += 1;
							},
							{ capture: true },
						)
					}
				/>
			</AttachDropZone>,
		);
		const zone = await waitFor(() => {
			const found = document.querySelector("[data-attach-drop]");
			assert.ok(found !== null);
			return found;
		});
		const field = document.querySelector("[data-field]");
		assert.ok(field !== null);
		return { zone, field, fieldDrops: () => drops };
	};

	/** What the scrim shows: `undefined` when hidden, else what it takes. */
	const scrim = () => {
		const shown = document.querySelector("[data-attach-drop-scrim]");
		return shown?.hasAttribute("data-shown") ? shown.getAttribute("data-attach-drop-scrim") : undefined;
	};

	/** A drag carrying `mentions` as a row of this page puts them on it. */
	const carrying = (...mentions: MentionPart[]): DragData => {
		const data = dragData();
		dragMentions(data as DataTransfer, { from: ids.workspace("s1"), mentions }, "/w/a.txt");
		return data;
	};

	// Page audit round 2 (transcript-a P8): losing the attach part mid-drag left the scrim until a leave or a drop.
	it("drops its scrim once the composer no longer attaches", async () => {
		const { zone } = await drawn();
		dragFiles(zone);
		await waitFor(() => assert.equal(scrim(), "files"));
		handle.current = { quote: NOTHING, attach: undefined, insert: NOTHING, fill: NOTHING };
		dragFiles(zone);
		await waitFor(() => assert.equal(scrim(), undefined));
	});

	it("shows the mentions' scrim while mentions are dragged over, also where the composer can't attach", async () => {
		const { zone } = await drawn();
		handle.current = { quote: NOTHING, attach: undefined, insert: NOTHING, fill: NOTHING };
		drag(zone, "dragover", carrying(FILE));
		await waitFor(() => assert.equal(scrim(), "mentions"));
		assert.match(zone.textContent ?? "", /Drop to mention/);
		handle.current = null;
		drag(zone, "dragover", carrying(FILE));
		await waitFor(() => assert.equal(scrim(), undefined));
	});

	it("inserts dropped mentions as chips, a space between them, before the field sees the drop", async () => {
		const { field, fieldDrops } = await drawn();
		const data = carrying(FILE, FOLDER);
		drag(field, "dragover", data);
		await waitFor(() => assert.equal(scrim(), "mentions"));
		drag(field, "drop", data);
		await waitFor(() => assert.equal(scrim(), undefined));
		assert.equal(fieldDrops(), 0, "the field never saw the drop");
		assert.equal(inserted.length, 1);
		const value = inserted[0];
		assert.ok(value !== undefined && typeof value !== "string", "chips, not words");
		const [first, space, second] = value;
		assert.equal(space, " ");
		for (const [chip, mention] of [
			[first, FILE],
			[second, FOLDER],
		] as const) {
			assert.ok(typeof chip === "object", "a chip");
			assert.deepEqual({ kind: chip.kind, type: chip.type, subject: chip.subject, label: chip.label }, mention);
		}
		assert.notEqual(typeof first === "object" ? first.id : "", typeof second === "object" ? second.id : "");
	});

	it("leaves mentions dragged from another origin to the field, which inserts the drag's text", async () => {
		const { field, fieldDrops } = await drawn();
		const data = dragData();
		// The wire's type and shape (`mention-drag.ts`), as another Pi's page writes them.
		data.setData(
			"application/x-pi-mentions+json",
			JSON.stringify({ origin: "https://other.example", from: ids.workspace("s1"), mentions: [FILE] }),
		);
		drag(field, "drop", data);
		assert.equal(fieldDrops(), 1);
		assert.deepEqual(inserted, []);
	});

	/** Dispatches a synthetic clipboard paste event with `files` on `target` and returns whether default was prevented. */
	function pasteOn(target: EventTarget, files: readonly File[]): boolean {
		const event = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(event, "clipboardData", {
			value: {
				files,
				items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
			},
		});
		return !target.dispatchEvent(event);
	}

	it("attaches a screenshot from the native paste shortcut with focus outside the composer", async () => {
		await drawn();
		await page.user.click(page.screen.getByText("transcript"));
		const canvas = document.createElement("canvas");
		const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
		assert.ok(png);
		await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
		await page.user.keyboard(pasteKeys());
		await waitFor(() => assert.equal(attached.length, 1));
		assert.match(attached[0]![0]!.name, /^screenshot-\d{4}-\d{2}-\d{2}-\d{6}\.png$/);
	});

	it("attaches pasted files and timestamped screenshots from anywhere in the view without overriding editable inputs", async () => {
		page.render(
			<AttachDropZone to={handle}>
				<p data-inside="">transcript</p>
				<input data-other-input="" type="text" />
				<textarea data-other-textarea="" />
				<div contentEditable data-other-editable="" suppressContentEditableWarning />
			</AttachDropZone>,
		);
		const inside = await waitFor(() => {
			const found = document.querySelector("[data-inside]");
			assert.ok(found !== null);
			return found;
		});
		const input = document.querySelector("[data-other-input]")!;
		const textarea = document.querySelector("[data-other-textarea]")!;
		const editable = document.querySelector("[data-other-editable]")!;

		// View-level paste of an unnamed screenshot on the transcript attaches with a timestamped filename.
		const screenshot = new File(["png"], "image.png", { type: "image/png" });
		assert.equal(pasteOn(inside, [screenshot]), true, "view-level file paste prevented default");
		assert.equal(attached.length, 1);
		assert.match(attached[0]![0]!.name, /^screenshot-\d{4}-\d{2}-\d{2}-\d{6}\.png$/);

		// Document body paste attaches named media preserving its filename.
		const clip = new File(["mp4"], "demo.mp4", { type: "video/mp4" });
		assert.equal(pasteOn(document.body, [clip]), true, "document body paste attached");
		assert.equal(attached.length, 2);
		assert.equal(attached[1]![0]!.name, "demo.mp4");

		// Text-only paste (no files) is left alone.
		assert.equal(pasteOn(inside, []), false, "text-only paste not intercepted");
		assert.equal(attached.length, 2);

		// Editable controls keep their own paste behavior.
		for (const target of [input, textarea, editable]) {
			assert.equal(pasteOn(target, [clip]), false, "editable control paste not intercepted");
		}
		assert.equal(attached.length, 2);

		// When the composer cannot attach, view-level paste does nothing.
		handle.current = { quote: NOTHING, attach: undefined, insert: NOTHING, fill: NOTHING };
		assert.equal(pasteOn(inside, [clip]), false, "unattachable composer leaves paste alone");
		assert.equal(attached.length, 2);
	});

	it("routes document-level paste to the most recently interacted split pane and ignores ambiguous multi-pane body paste", async () => {
		const attachedA: (readonly File[])[] = [];
		const attachedB: (readonly File[])[] = [];
		const handleA: { current: ComposerHandle | null } = {
			current: { quote: NOTHING, attach: (files) => void attachedA.push(files), insert: NOTHING, fill: NOTHING },
		};
		const handleB: { current: ComposerHandle | null } = {
			current: { quote: NOTHING, attach: (files) => void attachedB.push(files), insert: NOTHING, fill: NOTHING },
		};
		page.render(
			<div>
				<AttachDropZone to={handleA}>
					<p data-pane="a">pane A</p>
				</AttachDropZone>
				<AttachDropZone to={handleB}>
					<p data-pane="b">pane B</p>
				</AttachDropZone>
			</div>,
		);
		const paneA = await waitFor(() => {
			const found = document.querySelector('[data-pane="a"]');
			assert.ok(found !== null);
			return found;
		});
		const paneB = document.querySelector('[data-pane="b"]')!;
		const shot = new File(["png"], "image.png", { type: "image/png" });

		// Two attachable panes mounted with no prior interaction: document.body paste is ambiguous and ignored.
		assert.equal(pasteOn(document.body, [shot]), false, "ambiguous multi-pane body paste not dumped arbitrarily");
		assert.equal(attachedA.length, 0);
		assert.equal(attachedB.length, 0);

		// Interacting with pane B makes it the active target for subsequent document.body pastes.
		paneB.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		assert.equal(pasteOn(document.body, [shot]), true, "body paste routed to last-interacted pane B");
		assert.equal(attachedA.length, 0);
		assert.equal(attachedB.length, 1);
		assert.match(attachedB[0]![0]!.name, /^screenshot-\d{4}-\d{2}-\d{2}-\d{6}\.png$/);

		// Focusing inside pane A shifts the active target to pane A.
		paneA.dispatchEvent(new Event("focusin", { bubbles: true }));
		const clip = new File(["mp4"], "clip.mp4", { type: "video/mp4" });
		assert.equal(pasteOn(document.body, [clip]), true, "body paste routed to newly focused pane A");
		assert.equal(attachedA.length, 1);
		assert.equal(attachedA[0]![0]!.name, "clip.mp4");
		assert.equal(attachedB.length, 1);

		// When the most recently active pane (A) becomes non-attachable, body paste falls back to eligible pane B.
		handleA.current = { quote: NOTHING, attach: undefined, insert: NOTHING, fill: NOTHING };
		const doc = new File(["pdf"], "notes.pdf", { type: "application/pdf" });
		assert.equal(
			pasteOn(document.body, [doc]),
			true,
			"body paste falls back to eligible pane B when A is ineligible",
		);
		assert.equal(attachedA.length, 1);
		assert.equal(attachedB.length, 2);
		assert.equal(attachedB[1]![0]!.name, "notes.pdf");

		// When pane B is hidden via CSS (`display: none`) and pane A is attachable again, body paste routes to visible pane A.
		handleA.current = {
			quote: NOTHING,
			attach: (files) => void attachedA.push(files),
			insert: NOTHING,
			fill: NOTHING,
		};
		paneB.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		const zoneB = paneB.closest<HTMLElement>("[data-attach-drop]")!;
		zoneB.style.display = "none";
		const wav = new File(["wav"], "note.wav", { type: "audio/wav" });
		assert.equal(
			pasteOn(document.body, [wav]),
			true,
			"body paste skips CSS-hidden pane B and routes to visible pane A",
		);
		assert.equal(attachedA.length, 2);
		assert.equal(attachedA[1]![0]!.name, "note.wav");
		assert.equal(attachedB.length, 2);
	});
});
