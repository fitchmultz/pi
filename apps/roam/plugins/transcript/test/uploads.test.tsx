// A draft's uploads (`uploads.ts`) in a page: a send holding an upload chip whose upload this code doesn't run
// (the code before a reload of the plugin started it: the slot keeps its state, the new code has no job for it) sends
// nothing and says so, never the chip's name as the file. Held files (a composer outside a session) stay pending until a
// send hands them over to another draft (`Deferred.handOver`, `adopt`); a file over `ATTACH_MAX` is left out; one whose
// chip left the draft goes; handed over, they upload there as a send waiting on them (its progress that draft's) and land
// as their mentions; one failing fails there, said and retried there; a send that goes back before its handover holds
// them again, and the next send takes them; a held chip, or a failed one, the code before a reload had is said at once
// by its name (never an internal id) as a file to attach again, and a send of it stops; closing that notice hides only
// the files it named. The notices are read from the uploads' data alone, never the draft (no sent draft kept). A failed
// upload's Retry goes through its part's current `Attach` (the part of that name the same plugin gives), once; it keeps
// the failure as it was while that part loads, and says so where the part is gone, attaches nowhere or another plugin
// gives a part of that name; failed jobs keep no `Attach`, though it hung a listener on their tries' signals (GC).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Host } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { plugin, type SlotValue, slotOf, useHost } from "@earendil-works/pi-roam/v1/web";
import { fireEvent, waitFor } from "@testing-library/dom";
import { ChipPlaceContext, type Message, renderChip, type UploadChip } from "../chips.tsx";
import type { Attach, AttachReport } from "../contract.web.ts";
import { type DraftStore, draftStoreOf, useDraftStore } from "../draft.ts";
import { ChipsProvider } from "../mention-chip.tsx";
import { messages } from "../messages.ts";
import { UploadNotices } from "../upload-notices.tsx";
import {
	ATTACH_MAX,
	type AttachPartName,
	type AttachPartNow,
	type Deferred,
	type DraftUploads,
	draftUploadsOf,
	normalizePastedFiles,
	useDraftUploads,
} from "../uploads.ts";
import { attachStandIn } from "./attach-stand-in.ts";

let page: ComponentPage;

/** The uploads' slot as the code before a reload declared it, and its part for the reader's draft `notes`. */
const Uploads = plugin("pi.transcript").pageSlot<SlotValue>("uploads", { initial: undefined });
const part = () => `pi.transcript.uploads:${page.person}:notes`;

/** The `attach` part the cases' uploads go through. */
const FILES = { part: "files", plugin: "pi.files" } as const;

/** How the parts attach now where part `part` reports `report` and no other is there. */
function partsNow(part: AttachPartName, report: AttachReport): AttachPartNow {
	return (asked) => (asked.part === part.part && asked.plugin === part.plugin ? report : undefined);
}

/** An upload chip in the draft. */
const CHIP = { kind: "upload", id: "chip-1", label: "crash.log" } as const;

/** What a failed `crash.log` says once its part attaches no more. */
const GONE = messages.message("uploadGone", "crash.log");

let uploads: DraftUploads | undefined;
let store: DraftStore | undefined;
let host: Host | undefined;

/** Renders the reader's draft `notes`, keeping its store and uploads. */
function Probe() {
	host = useHost();
	store = useDraftStore(page.person, "notes");
	uploads = useDraftUploads(page.person, "notes", store);
	return null;
}

describe("a draft's uploads", () => {
	// Page audit round 2 (transcript-a P7): a send after a reload took the chip with no job as landed: the filename
	// went as plain text and the draft cleared.
	it("sends nothing while a chip's upload is the code before a reload's, and says so", async () => {
		page = await componentPage({ as: "owner", builtIns: [] });
		// What the code before the reload left: the chip uploading, its job gone with that code.
		slotOf(page.host, Uploads, part()).set({
			states: { [CHIP.id]: { kind: "uploading", name: "crash.log", sent: 10, size: 100 } },
			leftOut: [],
			failedDismissed: false,
			notices: { failed: [], leftOut: [] },
		});
		page.render(<Probe />);
		await waitFor(() => assert.ok(uploads !== undefined));
		const message: Message = ["see ", CHIP];
		store!.edit(message);
		assert.equal(uploads!.sending(message).kind, "stranded");
		assert.deepEqual(uploads!.notices().stranded, ["crash.log"]);
		uploads!.dismissStranded();
		assert.equal(uploads!.notices().stranded?.length ?? 0, 0);
	});

	/** Opens the reader's draft `notes` on a fresh page. */
	async function opened(): Promise<{ readonly uploads: DraftUploads; readonly store: DraftStore }> {
		page = await componentPage({ as: "owner", builtIns: [] });
		page.render(<Probe />);
		await waitFor(() => assert.ok(uploads !== undefined && store !== undefined));
		return { uploads: uploads!, store: store! };
	}

	/** The deferred files of a send of `message` (which must hold held files). */
	function deferredOf(drafts: DraftUploads, message: Message): Deferred {
		const sending = drafts.sending(message);
		assert.equal(sending.kind, "deferred", "a send of held files hands them over to upload");
		return (sending as Extract<typeof sending, { kind: "deferred" }>).files;
	}

	/** The uploads of the reader's draft `target` on the case's page: where a send of held files is handed over. */
	function targetDraft(): { readonly uploads: DraftUploads; readonly store: DraftStore } {
		const target = draftStoreOf(host!, page.person, "target");
		return { uploads: draftUploadsOf(host!, page.person, "target", target), store: target };
	}

	it("holds a 2 GiB file and leaves out one byte more", async () => {
		const { uploads } = await opened();
		const max = 2 * 1024 * 1024 * 1024;
		const chips = uploads.hold([{ name: "fits.zip", size: max } as File, { name: "big.zip", size: max + 1 } as File]);
		assert.deepEqual(
			chips.map((chip) => chip.label),
			["fits.zip"],
		);
		assert.deepEqual(uploads.notices().leftOut, ["big.zip"]);
	});

	it("holds files until a send, leaving out one over the limit; handed over, they upload where they went and land as their mentions", async () => {
		const { uploads, store } = await opened();
		const big = { name: "big.zip", size: ATTACH_MAX + 1 } as File;
		const chips = uploads.hold([new File(["0123456789"], "notes.txt"), big]);
		assert.deepEqual(
			chips.map((chip) => chip.label),
			["notes.txt"],
			"the big one left out",
		);
		assert.deepEqual(uploads.notices().leftOut, ["big.zip"]);
		const chip = chips[0]!;
		assert.deepEqual(uploads.state(chip.id), { kind: "pending", name: "notes.txt", size: 10 });
		const message: Message = ["see ", chip];
		store.edit(message);
		const files = deferredOf(uploads, message);
		assert.deepEqual(uploads.waiting(), { files: 1, sent: 0, size: 10 }, "the send waits on its file");
		const handed = files.handOver();
		assert.equal(uploads.state(chip.id), undefined, "out of this draft once handed over");
		assert.equal(uploads.waiting(), undefined);
		const { attach, uploaded, land } = attachStandIn();
		const target = targetDraft();
		const sent = target.uploads.adopt(message, handed, { ...FILES, attach });
		assert.deepEqual(uploaded, ["notes.txt"], "uploaded once handed over, not before");
		land("notes.txt", 4);
		assert.deepEqual(target.uploads.waiting(), { files: 1, sent: 4, size: 10 }, "its progress the target's");
		land("notes.txt");
		const landed = await sent;
		assert.ok(landed !== undefined);
		assert.equal(landed[0], "see ");
		assert.equal((landed[1] as { readonly kind: string }).kind, "mention", "the file as its mention");
		assert.equal(target.uploads.state(chip.id), undefined, "ended once landed");
		assert.equal(target.uploads.waiting(), undefined);
	});

	it("drops a held file whose chip left the draft: a send of the rest holds none", async () => {
		const { uploads, store } = await opened();
		const stop = uploads.follow();
		const [chip] = uploads.hold([new File(["a"], "a.txt")]);
		store.edit(["see ", chip!]);
		assert.deepEqual(uploads.state(chip!.id), { kind: "pending", name: "a.txt", size: 1 });
		store.edit(["see "]);
		assert.equal(uploads.state(chip!.id), undefined, "its file gone with it");
		assert.equal(uploads.sending(["see "]).kind, "ready");
		stop();
	});

	it("holds a send's files again when it goes back before its handover; the next send takes them again", async () => {
		const { uploads } = await opened();
		const [first] = uploads.hold([new File(["a"], "a.txt")]);
		const message: Message = [first!];
		deferredOf(uploads, message).back();
		assert.deepEqual(uploads.state(first!.id), { kind: "pending", name: "a.txt", size: 1 }, "held again");
		assert.equal(uploads.waiting(), undefined);
		const again = deferredOf(uploads, message);
		assert.equal(again.handOver().length, 1, "the next send takes it");
		assert.deepEqual(again.handOver(), [], "only the first call counts");
	});

	it("fails a handed file where it went, said there, and retries it as that draft's own through its part", async () => {
		const { uploads } = await opened();
		const [chip] = uploads.hold([new File(["bb"], "b.txt")]);
		const message: Message = [chip!];
		const handed = deferredOf(uploads, message).handOver();
		const target = targetDraft();
		target.store.edit(message);
		const { attach, fail } = attachStandIn();
		const sent = target.uploads.adopt(message, handed, { ...FILES, attach });
		fail("b.txt", "connection lost");
		assert.equal(await sent, undefined, "nothing to send");
		target.store.returned(message, target.store.handedIn());
		assert.deepEqual(target.uploads.state(chip!.id), { kind: "failed", name: "b.txt", why: "connection lost" });
		assert.deepEqual(target.uploads.notices().failed, [{ name: "b.txt", why: "connection lost" }]);
		assert.deepEqual(uploads.notices().failed, [], "nothing said where it came from");
		const again = attachStandIn();
		target.uploads.retry(partsNow(FILES, { kind: "attach", attach: again.attach }));
		assert.deepEqual(again.uploaded, ["b.txt"], "retried through its part");
	});

	it("says at once, by its name, that a held chip the code before a reload had is to attach again; a send of it stops", async () => {
		page = await componentPage({ as: "owner", builtIns: [] });
		slotOf(page.host, Uploads, part()).set({
			states: { [CHIP.id]: { kind: "pending", name: "crash.log", size: 100 } },
			leftOut: [],
			failedDismissed: false,
			notices: { failed: [], leftOut: [] },
		});
		page.render(<Probe />);
		await waitFor(() => assert.ok(uploads !== undefined));
		// The draft doesn't hold its chip yet (a message on its way back): its name is the data's, never an internal id.
		assert.deepEqual(uploads!.notices().unheld, ["crash.log"], "said at once, by its name");
		const message: Message = ["see ", CHIP as UploadChip];
		store!.edit(message);
		assert.equal(uploads!.sending(message).kind, "stranded");
		assert.deepEqual(uploads!.notices().stranded, []);
	});

	it("says a failed upload the code before a reload started is to attach again, with no Retry", async () => {
		page = await componentPage({ as: "owner", builtIns: [] });
		slotOf(page.host, Uploads, part()).set({
			states: { [CHIP.id]: { kind: "failed", name: "crash.log", why: "connection lost" } },
			leftOut: [],
			failedDismissed: false,
			notices: { failed: [{ name: "crash.log", why: "connection lost" }], leftOut: [] },
		});
		page.render(<Probe />);
		await waitFor(() => assert.ok(uploads !== undefined));
		store!.edit(["see ", CHIP as UploadChip]);
		const stop = uploads!.follow();
		assert.deepEqual(uploads!.notices().unheld, ["crash.log"], "listed with the files this code never had");
		assert.deepEqual(uploads!.notices().failed, [], "no failure offering Retry");
		assert.equal(uploads!.sending(["see ", CHIP as UploadChip]).kind, "stranded");
		stop();
	});

	it("hides, once its notice is closed, only the files it named: a later one is said, a send stopped says them all", async () => {
		page = await componentPage({ as: "owner", builtIns: [] });
		const slot = slotOf(page.host, Uploads, part());
		slot.set({
			states: { [CHIP.id]: { kind: "pending", name: "crash.log", size: 100 } },
			leftOut: [],
			failedDismissed: false,
		});
		page.render(<Probe />);
		await waitFor(() => assert.ok(uploads !== undefined));
		assert.deepEqual(uploads!.notices().unheld, ["crash.log"]);
		uploads!.dismissUnheld();
		assert.deepEqual(uploads!.notices().unheld ?? [], [], "closed");
		// Another file this code never had (the code before a later reload held it).
		const before = slot.read() as { readonly states: object };
		slot.set({ ...before, states: { ...before.states, "chip-2": { kind: "pending", name: "new.txt", size: 1 } } });
		assert.deepEqual(uploads!.notices().unheld, ["new.txt"], "a file the closed notice didn't name is said");
		const message: Message = ["see ", CHIP as UploadChip];
		store!.edit(message);
		assert.equal(uploads!.sending(message).kind, "stranded");
		assert.deepEqual(uploads!.notices().unheld, ["crash.log", "new.txt"], "a send stopped at them says them all");
	});

	// Hot swap: a failed job kept the `Attach` it went through, so Retry called the code of the generation that made it
	// (every retired one, for files pasted across applies), and kept that code alive.
	it("retries a failed upload through its part's current Attach, once; with its part gone, says so", async () => {
		const { uploads } = await opened();
		const first = attachStandIn();
		const [chip] = uploads.attach([new File(["x"], "crash.log")], { ...FILES, attach: first.attach });
		first.fail("crash.log", "no machine");
		await waitFor(() => assert.equal(uploads.state(chip!.id)?.kind, "failed"));
		// Its part gone, or attaching nowhere: nothing retried, the failure says why.
		const other = attachStandIn();
		uploads.retry(partsNow({ part: "other", plugin: "pi.files" }, { kind: "attach", attach: other.attach }));
		assert.deepEqual(other.uploaded, [], "no other part takes it");
		assert.deepEqual(uploads.state(chip!.id), { kind: "failed", name: "crash.log", why: GONE });
		uploads.retry(partsNow(FILES, { kind: "none", why: "no machine" }));
		assert.deepEqual(uploads.state(chip!.id), { kind: "failed", name: "crash.log", why: GONE });
		// The part's current code: retried through it, once; never the first one.
		const current = attachStandIn();
		uploads.retry(partsNow(FILES, { kind: "attach", attach: current.attach }));
		assert.deepEqual(current.uploaded, ["crash.log"], "through the part's current Attach");
		assert.deepEqual(first.uploaded, ["crash.log"], "the first never again");
		assert.equal(uploads.state(chip!.id)?.kind, "uploading");
	});

	// Hot swap review (Astra): a plugin installed in place of the one that failed the file, giving a part of the same
	// name, got the file at Retry.
	it("retries nothing through a part of the same name another plugin gives, and says so", async () => {
		const { uploads } = await opened();
		const first = attachStandIn();
		const [chip] = uploads.attach([new File(["x"], "crash.log")], { ...FILES, attach: first.attach });
		first.fail("crash.log", "no machine");
		await waitFor(() => assert.equal(uploads.state(chip!.id)?.kind, "failed"));
		const another = attachStandIn();
		const now = partsNow({ part: FILES.part, plugin: "acme.files" }, { kind: "attach", attach: another.attach });
		uploads.retry(now);
		assert.deepEqual(another.uploaded, [], "another plugin never gets the file");
		assert.deepEqual(uploads.state(chip!.id), { kind: "failed", name: "crash.log", why: GONE });
	});

	// Hot swap review (Astra): Retry while the part's new generation loaded said the part was gone.
	it("keeps a failure as it was while its part loads, and retries it once the part attaches", async () => {
		const { uploads } = await opened();
		const first = attachStandIn();
		const [chip] = uploads.attach([new File(["x"], "crash.log")], { ...FILES, attach: first.attach });
		first.fail("crash.log", "no machine");
		await waitFor(() => assert.equal(uploads.state(chip!.id)?.kind, "failed"));
		uploads.retry(partsNow(FILES, { kind: "loading" }));
		assert.deepEqual(uploads.state(chip!.id), { kind: "failed", name: "crash.log", why: "no machine" });
		const current = attachStandIn();
		uploads.retry(partsNow(FILES, { kind: "attach", attach: current.attach }));
		assert.deepEqual(current.uploaded, ["crash.log"], "asked once it attaches");
	});

	// Hot swap review (Astra): a failed job kept its try's abort, whose signal kept what the `Attach` hung on it (files'
	// `putFile` adds an abort listener), so every failed upload kept the code it went through until a Retry.
	it("keeps no Attach of failed uploads, though they hung a listener on the signal", async () => {
		const { uploads } = await opened();
		const used = [0, 1, 2].map((each) => {
			const attach: Attach = {
				upload: async (_file, _progress, signal) => {
					signal.addEventListener("abort", () => attach, { once: true });
					return { kind: "failed", why: "no machine" };
				},
			};
			uploads.attach([new File(["x"], `crash-${each}.log`)], { ...FILES, attach });
			return new WeakRef(attach);
		});
		await waitFor(() => assert.equal(uploads.notices().failed.length, 3));
		await page.collectGarbage();
		assert.ok(
			used.every((ref) => ref.deref() === undefined),
			"each Attach collected while its failed job stays, with no Retry",
		);
		assert.equal(uploads.notices().failed.length, 3, "the failures stay");
	});

	it("keeps no draft sent: a message whose file left it before the send is let go", async () => {
		const { uploads, store } = await opened();
		const stop = uploads.follow();
		const stopReading = uploads.subscribe(() => {
			uploads.notices();
			uploads.waiting();
		});
		// A large message whose file left it before it was sent, then another message; the uploads' data unchanged since.
		const [chip] = uploads.hold([new File(["a"], "a.txt")]);
		let rest: Message | undefined = ["sample words".repeat(30_000)];
		store.edit([...rest, chip!]);
		store.edit(rest);
		assert.equal(uploads.state(chip!.id), undefined, "its file gone with its chip");
		assert.equal(uploads.sending(rest).kind, "ready");
		store.sent();
		store.edit(["later"]);
		store.sent();
		uploads.notices();
		const sent = new WeakRef(rest);
		rest = undefined;
		await page.collectGarbage();
		assert.equal(sent.deref(), undefined, "the sent message is let go");
		stopReading();
		stop();
	});

	it("makes its notices once per upload data: an edit of the draft makes none again", async () => {
		const { uploads, store } = await opened();
		uploads.hold([{ name: "big.zip", size: ATTACH_MAX + 1 } as File]);
		const notices = uploads.notices();
		assert.deepEqual(notices.leftOut, ["big.zip"]);
		store.edit(["later"]);
		assert.equal(uploads.notices(), notices, "an edit makes no notices again");
	});

	it("names unnamed and browser-generic pasted screenshots with timestamps while keeping named files untouched", () => {
		const now = new Date(2026, 11, 28, 5, 30, 12);
		const unnamedPng = new File(["png"], "", { type: "image/png", lastModified: 111 });
		const genericPng = new File(["png2"], "image.png", { type: "image/png", lastModified: 222 });
		const genericBlob = new File(["jpg"], "blob", { type: "image/jpeg", lastModified: 333 });
		const genericWebp = new File(["webp"], "IMAGE.WEBP", { type: "image/webp", lastModified: 444 });
		const namedPng = new File(["named"], "screen.png", { type: "image/png", lastModified: 555 });
		const namedPdf = new File(["pdf"], "report.pdf", { type: "application/pdf", lastModified: 666 });

		const normalized = normalizePastedFiles(
			[unnamedPng, genericPng, genericBlob, genericWebp, namedPng, namedPdf],
			now,
		);
		assert.deepEqual(
			normalized.map((file) => [file.name, file.type, file.lastModified]),
			[
				["screenshot-2026-12-28-053012.png", "image/png", 111],
				["screenshot-2026-12-28-053012-2.png", "image/png", 222],
				["screenshot-2026-12-28-053012-3.jpg", "image/jpeg", 333],
				["screenshot-2026-12-28-053012-4.webp", "image/webp", 444],
				["screen.png", "image/png", 555],
				["report.pdf", "application/pdf", 666],
			],
		);
		assert.equal(normalized[4], namedPng, "named image file kept untouched");
		assert.equal(normalized[5], namedPdf, "non-image file kept untouched");
	});

	it("exposes byte progress and per-chip/notice cancel affordances for active uploads", async () => {
		const { uploads, store } = await opened();
		const aborted: string[] = [];
		const progressByName = new Map<string, (sent: number) => void>();
		const attach: Attach = {
			upload: (file, progress, signal) =>
				new Promise(() => {
					progressByName.set(file.name, progress);
					signal.addEventListener("abort", () => aborted.push(file.name), { once: true });
				}),
		};
		const video = new File([new Uint8Array(1000)], "demo.mp4", { type: "video/mp4" });
		const audio = new File([new Uint8Array(2000)], "memo.wav", { type: "audio/wav" });
		const [videoChip, audioChip] = uploads.attach([video, audio], { ...FILES, attach });
		assert.ok(videoChip !== undefined && audioChip !== undefined);
		store.edit([videoChip, " ", audioChip]);

		let focusCount = 0;
		const place = {
			where: { workspace: ids.workspace("s1") },
			marks: { unavailable: new Set<string>() },
			uploads,
		};
		page.render(
			<ChipPlaceContext value={place}>
				<ChipsProvider>
					<UploadNotices
						focus={() => {
							focusCount += 1;
						}}
						retry={() => {}}
						uploads={uploads}
					/>
					<div data-chips="">
						{renderChip(videoChip)}
						{renderChip(audioChip)}
					</div>
				</ChipsProvider>
			</ChipPlaceContext>,
		);

		progressByName.get("demo.mp4")?.(400);
		progressByName.get("memo.wav")?.(500);

		await waitFor(() => {
			const notice = document.querySelector("[data-upload-active]");
			assert.ok(notice !== null, "active upload notice rendered");
			assert.match(notice.textContent ?? "", /Uploading 2 files/);
			assert.match(notice.querySelector("[data-upload-progress]")?.textContent ?? "", /900 bytes of 3 kB · 30%/);
		});

		// Chip preserves clean "Upload › name" textContent (progressbar removed) while exposing Chip.Remove cancel.
		const chips = [...document.querySelectorAll('[data-chip-kind="upload"][data-upload="uploading"]')];
		assert.equal(chips.length, 2);
		const clone = chips[0]!.cloneNode(true) as Element;
		clone.querySelector('[role="progressbar"]')?.remove();
		assert.equal(clone.textContent, "Uploaddemo.mp4");

		const cancelFirst = chips[0]!.querySelector<HTMLButtonElement>("[data-upload-cancel]");
		assert.ok(cancelFirst !== null, "uploading chip has cancel button");
		assert.equal(cancelFirst.getAttribute("aria-label"), "Cancel upload of demo.mp4");
		fireEvent.click(cancelFirst);

		assert.deepEqual(aborted, ["demo.mp4"], "clicking chip cancel aborted only demo.mp4");
		assert.equal(uploads.state(videoChip.id), undefined, "cancelled upload state cleared");
		assert.equal(
			store.read().value.some((segment) => typeof segment !== "string" && segment.id === videoChip.id),
			false,
		);
		assert.deepEqual(uploads.active(), [{ id: audioChip.id, name: "memo.wav", sent: 500, size: 2000 }]);

		await waitFor(() => {
			const notice = document.querySelector("[data-upload-active]");
			assert.ok(notice !== null);
			assert.match(notice.textContent ?? "", /Uploading memo\.wav/);
			assert.match(notice.querySelector("[data-upload-progress]")?.textContent ?? "", /500 bytes of 2 kB · 25%/);
		});

		const cancelAll = document.querySelector<HTMLButtonElement>("[data-upload-cancel-all]");
		assert.ok(cancelAll !== null, "active upload notice has Cancel action");
		fireEvent.click(cancelAll);

		assert.deepEqual(aborted, ["demo.mp4", "memo.wav"], "notice Cancel aborted remaining active upload");
		assert.equal(focusCount, 1, "notice Cancel returned focus to composer");
		assert.deepEqual(uploads.active(), []);
		await waitFor(() => assert.ok(document.querySelector("[data-upload-active]") === null));

		// Coexisting waiting send + new active draft upload: both notices show byte progress & Cancel, and waiting Cancel aborts cleanly.
		aborted.length = 0;
		progressByName.clear();
		const waitingFile = new File([new Uint8Array(4000)], "waiting.mp4", { type: "video/mp4" });
		const [waitingChip] = uploads.attach([waitingFile], { ...FILES, attach });
		assert.ok(waitingChip !== undefined);
		const waitingSend = uploads.sending(["see ", waitingChip]);
		assert.equal(waitingSend.kind, "waiting");
		progressByName.get("waiting.mp4")?.(1000);

		const nextFile = new File([new Uint8Array(2000)], "next.pdf", { type: "application/pdf" });
		const [nextChip] = uploads.attach([nextFile], { ...FILES, attach });
		assert.ok(nextChip !== undefined);
		store.edit([nextChip]);
		progressByName.get("next.pdf")?.(1000);

		await waitFor(() => {
			const waitingNotice = document.querySelector("[data-upload-waiting]");
			const activeNotice = document.querySelector("[data-upload-active]");
			assert.ok(waitingNotice !== null, "waiting send notice rendered");
			assert.ok(activeNotice !== null, "active draft upload notice stays visible alongside waiting send");
			assert.match(waitingNotice.querySelector("[data-upload-progress]")?.textContent ?? "", /1 kB of 4 kB · 25%/);
			assert.match(activeNotice.querySelector("[data-upload-progress]")?.textContent ?? "", /1 kB of 2 kB · 50%/);
			assert.ok(waitingNotice.querySelector("[data-upload-cancel-waiting]") !== null, "waiting send has Cancel");
		});

		const cancelWaiting = document.querySelector<HTMLButtonElement>("[data-upload-cancel-waiting]")!;
		fireEvent.click(cancelWaiting);
		assert.deepEqual(aborted, ["waiting.mp4"], "waiting Cancel aborted only the waiting send's upload");
		assert.equal(await waitingSend.landed, undefined, "cancelled waiting send resolves undefined");
		await waitFor(() => assert.ok(document.querySelector("[data-upload-waiting]") === null));
		assert.ok(document.querySelector("[data-upload-active]") !== null, "active draft upload unaffected");

		uploads.cancelActive();
		assert.deepEqual(aborted, ["waiting.mp4", "next.pdf"]);
	});
});
