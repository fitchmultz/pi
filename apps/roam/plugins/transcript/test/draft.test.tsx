// A person's draft (`draft.ts`) in a page: its words in the transcript's stored page slot `draft` and the rest
// (failure, refused sends put back, send count) in the slot `drafts` beside it, by person and draft key, so a reload of
// the plugin (a new declaration of the slots) finds them; the words stored per person and device and read back at the
// first render once the person is known (a chip's JSON subject as it was), a stored draft the chips' schema refuses
// dropped; an upload's chip never stored (the draft holding it page state), an old record's dropped when read back, an
// upload alone writing nothing that could evict words; an emptied draft's record removed; the composer's "not saved"
// from the slot's answer; the words outlasting every layout when storage is full (`evict: "last"`); a refused send
// comes back before what was written since, in the order sent.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PersonId } from "@earendil-works/pi-roam/v1";
import type { MentionTypeName } from "@earendil-works/pi-roam/v1/mentions";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { plugin, type SlotValue, slotOf } from "@earendil-works/pi-roam/v1/web";
import type { MentionChip } from "@earendil-works/pi-roam/v1/web/mentions";
import { waitFor } from "@testing-library/dom";
import { useSyncExternalStore } from "react";
import { Known, storedPage, withFullStorage } from "../../../test/stored-slots.tsx";
import { editorWords, type Message, quotedValue, toParts, withAttachedQuotes } from "../chips.tsx";
import { type DraftStore, useDraftStore } from "../draft.ts";

/** The record of a draft's words, as the base names it. */
const key = (person: PersonId, draft = "notes") => `pi.page-slot:${person}:pi.transcript.draft:${person}:${draft}`;

/** A stored record of draft words `value`, last used at `lastUse`, as the slot writes it. */
const saved = (value: unknown, lastUse: number) => ({ version: 1, lastUse, value, evict: "last" });
const record = (value: unknown, lastUse = 1) => JSON.stringify(saved(value, lastUse));

/** The slots as a reload of the plugin declares them again. */
const Words = plugin("pi.transcript").pageSlot<Message>("draft", {
	initial: [],
	stored: { version: 1, parse: (value) => value as Message, evict: "last" },
});
const Drafts = plugin("pi.transcript").pageSlot<SlotValue>("drafts", { initial: undefined });

/** First render once the page knows its person: the draft can read their stored words right away. */
async function opened(seed: (person: PersonId) => Readonly<Record<string, string>> = () => ({})) {
	const page = await storedPage(seed);
	const rendered: Message[] = [];
	let store: DraftStore | undefined;
	function Shown() {
		const drafts = useDraftStore(page.person, "notes");
		store = drafts;
		const { value } = useSyncExternalStore(drafts.subscribe, drafts.read);
		rendered.push(value);
		return (
			<output data-draft="">{value.map((segment) => (typeof segment === "string" ? segment : "")).join("")}</output>
		);
	}
	page.render(
		<Known>
			<Shown />
		</Known>,
	);
	await waitFor(() => assert.ok(store !== undefined));
	return { page, rendered, drafts: store!, name: key(page.person) };
}

// A fresh page is a separate case. Match the entire record the next case opens, except for its clock.
function assertStored(name: string, value: Message): void {
	const stored = JSON.parse(localStorage.getItem(name) ?? "null");
	assert.ok(stored?.lastUse > 0);
	assert.deepEqual(stored, saved(value, stored.lastUse));
}

const WITHOUT_UPLOAD: Message = ["see ", " here"];

const MENTION: MentionChip = {
	kind: "mention",
	id: "c1",
	label: "notes.md",
	type: "pi.files.file" as MentionTypeName,
	subject: { machine: "m1", path: "/code/notes.md", lines: [3, 20], from: null, whole: false },
};

const WITH_MENTION: Message = ["see ", MENTION];

const ATTACHED: Message = [
	{ kind: "quote", id: "quote1", label: "First. Second. Third.", text: "First.\nSecond.\nThird.", attached: true },
];

describe("a draft", () => {
	it("shows consecutive edits at once and writes only the final one when typing pauses", async () => {
		const { drafts, name } = await opened();
		const write = Storage.prototype.setItem;
		let writes = 0;
		Storage.prototype.setItem = function (this: Storage, key, value) {
			if (key === name) writes++;
			write.call(this, key, value);
		};
		try {
			drafts.edit(["a"]);
			drafts.edit(["ab"]);
			drafts.edit(["abc"]);
			assert.deepEqual(drafts.read().value, ["abc"]);
			assert.equal(writes, 0, "no synchronous storage on a keystroke");
			await waitFor(() => assert.equal(writes, 1));
			assertStored(name, ["abc"]);
		} finally {
			Storage.prototype.setItem = write;
		}
	});

	it("flushes immediately at pagehide and beforeunload", async () => {
		const { drafts, name } = await opened();
		for (const event of ["pagehide", "beforeunload"]) {
			drafts.edit([event]);
			window.dispatchEvent(new Event(event));
			assertStored(name, [event]);
		}
	});

	it("keeps the submitted edit in its sync recovery record instead of writing it back later", async () => {
		const { drafts, name } = await opened();
		drafts.edit(["just typed"]);
		const start = drafts.sent(drafts.read().value);
		assert.deepEqual(JSON.parse(localStorage.getItem(name) ?? "null")?.value, {
			words: [],
			pending: [{ send: start.number, message: ["just typed"], requestId: start.requestId, how: start.how }],
		});
		window.dispatchEvent(new Event("pagehide"));
		assert.deepEqual(drafts.read().value, []);
	});

	it("keeps its words and state in page slots, where a new declaration of them finds them", async () => {
		const { page, drafts, name } = await opened();
		drafts.edit(["first"]);
		const one = drafts.sent();
		drafts.edit(["second"]);
		const two = drafts.sent();
		drafts.edit(["later"]);
		// Answered out of order: each comes back where it was sent, before what was written since.
		drafts.refused(["second"] satisfies Message, "full", two.number);
		drafts.refused(["first"] satisfies Message, "full", one.number);
		await waitFor(() => assert.equal(page.screen.getByText(/later/).textContent, "first\nsecond\nlater"));
		const words = slotOf(page.host, Words, `${page.person}:notes`).read();
		assert.deepEqual(words, ["first", "\n", "second", "\n", "later"]);
		const state = slotOf(page.host, Drafts, `${page.person}:notes`).read() as {
			readonly failure: string;
			readonly sends: number;
			readonly restored: readonly unknown[];
		};
		assert.equal(state.failure, "full");
		assert.equal(state.sends, 2);
		assert.equal(state.restored.length, 2);
		assert.deepEqual(JSON.parse(localStorage.getItem(name) ?? "null")?.value, words, "the words stored");
		assert.equal(JSON.parse(localStorage.getItem(name) ?? "null")?.evict, "last", "given up last");
	});

	it("reads its stored words at its first render", async () => {
		const { rendered } = await opened((person) => ({ [key(person)]: record(["kept"]) }));
		assert.deepEqual(rendered[0], ["kept"], "the first render shows the stored words");
	});

	it("stores attached quotes in the draft and normalizes line endings before sending", async () => {
		const { drafts, name } = await opened();
		const attached = quotedValue({ kind: "text", markdown: "First.\r\nSecond.\rThird." }, []);
		const chip = attached[0];
		assert.ok(chip !== undefined && typeof chip !== "string");
		const value = [{ ...chip, id: "quote1" }, "My reply."];
		drafts.edit(value);
		drafts.flush();
		assertStored(name, [...ATTACHED, "My reply."]);
		assert.deepEqual(toParts(drafts.read().value), ["> First.\n> Second.\n> Third.\n\nMy reply."]);
	});

	it("reloads the attached quote without putting it back inside the field", async () => {
		const value = [...ATTACHED, "My reply."];
		const { rendered } = await opened((person) => ({ [key(person)]: record(value) }));
		assert.deepEqual(rendered[0], value);
		assert.deepEqual(editorWords(rendered[0]!), ["My reply."]);
	});

	it("restores out-of-order refusals around the newer draft after the editor merges its text", async () => {
		const { drafts } = await opened();
		const quote = (text: string) => quotedValue({ kind: "text", markdown: text }, []);
		const earlier = quote("First quote.");
		const middle = quote("Second quote.");
		const later = quote("Later quote.");
		const one = drafts.sent([...earlier, "First reply."]);
		const two = drafts.sent([...middle, "Second reply."]);
		drafts.edit([...later, "Later"]);
		drafts.refused(two.message, "Refused", two.number);
		drafts.edit(withAttachedQuotes(["Second reply.\nLater draft."], drafts.read().value));
		drafts.refused(one.message, "Refused", one.number);
		assert.deepEqual(drafts.read().value, [
			...earlier,
			...middle,
			...later,
			"First reply.",
			"\n",
			"Second reply.",
			"\n",
			"Later draft.",
		]);
	});

	it("drops a stored draft the chips' schema refuses", async () => {
		const { drafts } = await opened((person) => ({
			[key(person)]: record([{ kind: "unknown" }]),
		}));
		assert.deepEqual(drafts.read().value, []);
	});

	it("never stores an upload's chip: the words are stored without it, the draft keeps it for the page", async () => {
		const { drafts, name } = await opened();
		const upload = { kind: "upload", id: "u1", label: "photo.png" } as const;
		drafts.edit(["see ", upload, " here"]);
		assert.deepEqual(drafts.read().value, ["see ", upload, " here"], "the draft shows the chip");
		drafts.flush();
		assert.deepEqual(
			JSON.parse(localStorage.getItem(name) ?? "null")?.value,
			["see ", " here"],
			"the record holds no upload chip",
		);
		assertStored(name, WITHOUT_UPLOAD);
	});

	it("reads back just the words around an upload", async () => {
		const { drafts } = await opened((person) => ({ [key(person)]: record(WITHOUT_UPLOAD) }));
		assert.deepEqual(drafts.read().value, ["see ", " here"]);
	});

	// The editor is given the draft at each change: a value between the two slots' changes (the new words without the
	// chip) dropped the chip just attached, so nothing uploaded (attach.test.ts).
	it("shows its readers only whole drafts as a chip comes and goes, never the words without it", async () => {
		const { drafts } = await opened();
		const upload = { kind: "upload", id: "u1", label: "photo.png" } as const;
		const before: Message = ["see "];
		const withChip: Message = ["see ", upload];
		const after: Message = ["see ", "it"];
		drafts.edit(before);
		const seen: Message[] = [];
		const stop = drafts.subscribe(() => seen.push(drafts.read().value));
		drafts.edit(withChip);
		drafts.edit(after);
		stop();
		const whole = [before, withChip, after];
		assert.deepEqual(
			seen.filter((value) => !whole.includes(value)).length,
			0,
			"every value read between changes is a whole draft",
		);
	});

	it("drops an old record's upload chips as it is read back, keeping the words around them", async () => {
		const upload = { kind: "upload", id: "u1", label: "photo.png" };
		const { drafts } = await opened((person) => ({ [key(person)]: record(["before ", upload, " after"]) }));
		assert.deepEqual(drafts.read().value, ["before ", " after"], "the upload's chip left out");
	});

	// Astra, milestone 2 review: an upload-only edit on a full storage evicted another draft's words for a record that
	// can't be read back.
	it("writes nothing for a draft of uploads and their spaces alone, so a full storage gives up no other draft", async () => {
		const words = record(["real draft words ".repeat(30)], 1);
		const { page, drafts, name } = await opened((person) => ({ [key(person, "other")]: words }));
		const other = key(page.person, "other");
		await withFullStorage(async (tried) => {
			const upload = { kind: "upload", id: "u1", label: "photo.png" } as const;
			const second = { kind: "upload", id: "u2", label: "notes.txt" } as const;
			// An upload alone, and as a paste leaves them in the browser: each chip with the space the editor puts after it.
			for (const value of [[upload], [upload, " "], [upload, " ", second, " "]] satisfies Message[]) {
				drafts.edit(value);
				drafts.flush();
				assert.deepEqual(drafts.read().value, value);
				assert.equal(localStorage.getItem(other), words, "the other draft kept");
				assert.equal(localStorage.getItem(name), null, "no record for the chips and their spaces");
			}
			assert.equal(tried.size, 0);
		});
		// Without a chip a space is the person's: stored as typed.
		drafts.edit([" "]);
		drafts.flush();
		assert.deepEqual(JSON.parse(localStorage.getItem(name) ?? "null")?.value, [" "], "a typed space kept");
	});

	it("removes an emptied draft's record", async () => {
		const { drafts, name } = await opened((person) => ({ [key(person)]: record(["kept"]) }));
		drafts.sent();
		assert.equal(localStorage.getItem(name), null, "the emptied draft's record removed");
		assert.deepEqual(drafts.read().value, []);
	});

	it("says it isn't saved while storage can't keep it, and no longer once it can", async () => {
		const { drafts } = await opened();
		const { thrown } = await withFullStorage(async () => {
			drafts.edit(["words"]);
			drafts.flush();
			assert.equal(drafts.read().unsaved, true, "not saved while storage is full");
		});
		assert.equal(thrown.length, 0);
		drafts.edit(["words", " more"]);
		drafts.flush();
		assert.equal(drafts.read().unsaved, false);
	});

	it("outlasts every layout when storage is full: the layouts go, an older draft stays", async () => {
		// A layout taking over half of Chromium's storage and a draft older than it.
		const layoutKey = (person: PersonId) => `pi.page-slot:${person}:pi.coding.area:s1`;
		const { page, drafts, name } = await opened((person) => ({
			[key(person, "other")]: record(["older words"], 1),
			[layoutKey(person)]: JSON.stringify({ version: 1, lastUse: 5, value: "x".repeat(2_900_000) }),
		}));
		const layout = layoutKey(page.person);
		const other = key(page.person, "other");
		// A paste that fits only once the layout went. Make the real write in a second realm: its quota error
		// isn't an instance of this window's DOMException, so the slot must recognize it by name.
		const frame = document.body.appendChild(document.createElement("iframe"));
		const storage = frame.contentWindow!.localStorage;
		const write = Storage.prototype.setItem;
		Storage.prototype.setItem = storage.setItem.bind(storage);
		try {
			drafts.edit(["y".repeat(2_600_000)]);
			drafts.flush();
		} finally {
			Storage.prototype.setItem = write;
			frame.remove();
		}
		assert.equal(drafts.read().unsaved, false, "the paste saved once the layout went");
		assert.equal(localStorage.getItem(layout), null, "the layout given up");
		assert.notEqual(localStorage.getItem(other), null, "the older draft kept");
		assert.equal(JSON.parse(localStorage.getItem(name) ?? "null")?.value?.[0]?.length, 2_600_000);
	});

	// Page audit round 2 (transcript-a P6): two sends whose uploads failed came back as messages taken back, each before
	// the others (the later send first) and each taking the focus as the transcript's Edit does.
	it("puts sends that couldn't go back in the order sent, with no failure and no focus request", async () => {
		const { page, drafts } = await opened();
		let focused = 0;
		const stop = drafts.onFocus(() => focused++);
		drafts.edit(["first"]);
		const one = drafts.sent();
		drafts.edit(["second"]);
		const two = drafts.sent();
		drafts.edit(["later"]);
		drafts.returned(["second"] satisfies Message, two.number);
		drafts.returned(["first"] satisfies Message, one.number);
		await waitFor(() => assert.equal(page.screen.getByText(/later/).textContent, "first\nsecond\nlater"));
		assert.equal(drafts.read().failure, undefined);
		assert.equal(focused, 0);
		stop();
	});

	it("keeps a pending send across a page load as its own recovery action; a retry carries its identity and edits stay", async () => {
		const requestId = "req-pending";
		const pending = {
			send: 1,
			message: ["first"],
			requestId,
			how: { whenBusy: "followUp", to: "agent" },
		};
		const { drafts } = await opened((person) => ({
			[key(person)]: record({ words: ["second"], pending: [pending] }),
		}));
		const read = drafts.read();
		assert.deepEqual(read.value, ["second"], "the newer draft stays in the editor");
		assert.equal(read.unsent.length, 1);
		assert.equal(read.unsent[0]!.requestId, requestId);
		assert.deepEqual(read.unsent[0]!.message, ["first"]);
		assert.deepEqual(read.unsent[0]!.how, { whenBusy: "followUp", to: "agent" });
		drafts.resume(1);
		assert.equal(drafts.read().unsent[0]!.sending, true, "a retry shows while it is out");
		drafts.unresolved(1);
		assert.equal(drafts.read().unsent[0]!.sending, false, "an unknown outcome stays recovery");
		drafts.acknowledged(requestId);
		assert.deepEqual(drafts.read().unsent, []);
		assert.deepEqual(drafts.read().value, ["second"], "acknowledging leaves the newer draft alone");
	});

	it("acknowledges pending sends by request id, not the send number a later send reuses", async () => {
		const pending = {
			send: 1,
			message: ["first"],
			requestId: "req-old",
			how: { whenBusy: "steer", to: "agent" },
		};
		const { drafts } = await opened((person) => ({
			[key(person)]: record({ words: [], pending: [pending] }),
		}));
		drafts.dismissed(1);
		const start = drafts.sent(["second"] satisfies Message, { whenBusy: "steer", to: "agent" });
		assert.equal(start.number, 1, "the new page reuses the dismissed send's number");
		drafts.unresolved(start.number);
		drafts.acknowledged("req-old");
		assert.deepEqual(
			drafts.read().unsent.map((entry) => entry.requestId),
			[start.requestId],
			"the old acknowledgement leaves the new send pending",
		);
		drafts.acknowledged(start.requestId);
		assert.deepEqual(drafts.read().unsent, []);
	});

	it("keeps a send waiting on uploads separate from a later draft, by its names and words, never a retry", async () => {
		const pending = {
			send: 1,
			message: ["see ", " here"],
			requestId: "req-upload",
			how: { whenBusy: "steer", to: "agent" },
			attachments: [{ id: "u1", label: "photo.png", at: 1 }],
		};
		const { drafts, name } = await opened((person) => ({
			[key(person)]: record({ words: ["follow-up"], pending: [pending] }),
		}));
		const read = drafts.read();
		assert.deepEqual(read.value, ["follow-up"], "the later draft stays its own, independently sendable");
		assert.equal(read.unsent.length, 1);
		assert.equal(read.unsent[0]!.requestId, "req-upload");
		assert.deepEqual(read.unsent[0]!.message, ["see ", " here"]);
		assert.deepEqual(
			read.unsent[0]!.attachments,
			[{ id: "u1", label: "photo.png" }],
			"named for the upload notice, with no file",
		);
		const saved = JSON.parse(localStorage.getItem(name) ?? "null")?.value as {
			readonly pending: readonly {
				readonly attachments?: readonly { readonly id: string; readonly label: string; readonly at: number }[];
			}[];
			readonly words: Message;
		};
		assert.deepEqual(saved.words, ["follow-up"]);
		assert.deepEqual(
			saved.pending[0]!.attachments,
			[{ id: "u1", label: "photo.png", at: 1 }],
			"only names and places kept",
		);
		// Sending the later draft makes its own new request id and leaves the interrupted send apart.
		const start = drafts.sent(["follow-up"] satisfies Message, { whenBusy: "steer", to: "agent" });
		assert.notEqual(start.requestId, "req-upload");
		assert.deepEqual(
			drafts.read().unsent.map((entry) => entry.requestId),
			["req-upload"],
		);
		drafts.acknowledged(start.requestId);
		assert.deepEqual(
			drafts.read().unsent.map((entry) => entry.requestId),
			["req-upload"],
		);
		drafts.dismissed(1);
		assert.deepEqual(drafts.read().unsent, []);
	});

	it("edits an upload-interrupted send back into an empty editor only, with its upload chip as a lost file", async () => {
		const pending = {
			send: 1,
			message: ["see ", " here"],
			requestId: "req-upload",
			how: { whenBusy: "steer", to: "agent" },
			attachments: [{ id: "u1", label: "photo.png", at: 1 }],
		};
		const { drafts, name } = await opened((person) => ({
			[key(person)]: record({ words: ["follow-up"], pending: [pending] }),
		}));
		assert.equal(drafts.editUnsent(1), false, "never clobbers or combines with a newer draft");
		assert.deepEqual(drafts.read().value, ["follow-up"]);
		assert.equal(drafts.read().unsent.length, 1, "the interrupted send stays its own action");
		drafts.edit([]);
		assert.equal(drafts.editUnsent(1), true, "recovers into an empty editor");
		assert.deepEqual(
			drafts.read().value,
			["see ", { kind: "upload", id: "u1", label: "photo.png" }, " here"],
			"its words and its upload chip come back, never its file",
		);
		assert.deepEqual(drafts.read().unsent, []);
		const stored = JSON.parse(localStorage.getItem(name) ?? "null")?.value as {
			readonly words: readonly unknown[];
			readonly lost: readonly { readonly id: string; readonly label: string; readonly at: number }[];
		};
		assert.deepEqual(stored.words, ["see ", " here"], "the upload chip is page state, never stored");
		assert.deepEqual(
			stored.lost,
			[{ id: "u1", label: "photo.png", at: 1 }],
			"the missing-file record stays durable until removed or reattached",
		);
	});

	it("rebuilds a missing upload chip across a page load until the person removes it", async () => {
		const { drafts, name } = await opened((person) => ({
			[key(person)]: record({
				words: ["see ", " here"],
				pending: [],
				lost: [{ id: "u1", label: "photo.png", at: 1 }],
			}),
		}));
		assert.deepEqual(
			drafts.read().value,
			["see ", { kind: "upload", id: "u1", label: "photo.png" }, " here"],
			"the lost file's chip returns with the words",
		);
		drafts.edit(["see ", " here"]);
		drafts.flush();
		assert.deepEqual(JSON.parse(localStorage.getItem(name) ?? "null")?.value, ["see ", " here"]);
	});

	it("edits a model-refused pending send back into an empty editor only, leaving a newer draft whole", async () => {
		const pending = {
			send: 1,
			message: ["first"],
			requestId: "req-model",
			how: { whenBusy: "steer", to: "agent" },
			modelRefused: true,
		};
		const { drafts } = await opened((person) => ({
			[key(person)]: record({ words: ["second"], pending: [pending] }),
		}));
		assert.equal(drafts.editUnsent(1), false, "never overwrites a newer draft");
		assert.deepEqual(drafts.read().value, ["second"]);
		assert.equal(drafts.read().unsent[0]!.modelRefused, true);
		assert.equal(drafts.read().unsent[0]!.attachments, undefined);
		drafts.edit([]);
		assert.equal(drafts.editUnsent(1), true);
		assert.deepEqual(drafts.read().value, ["first"]);
		assert.deepEqual(drafts.read().unsent, []);
	});

	it("keeps a send's model pick with its pending identity until the worker confirms it", async () => {
		const { drafts } = await opened();
		const model = {
			provider: ids.thing("m", ModelProvider),
			model: ids.model("x"),
			thinking: "high" as const,
		};
		const start = drafts.sent(["picked"] satisfies Message, { whenBusy: "steer", to: "agent" }, true, model);
		assert.deepEqual(start.expectedModel, model, "the pick is kept on the start right away");
		assert.deepEqual(drafts.pendingExpectedModel(start.requestId), model);
		assert.deepEqual(drafts.read().unsent, [], "still active on this page");
		const updated = { ...model, thinking: "low" as const };
		drafts.setExpectedModel(start.requestId, updated);
		assert.deepEqual(drafts.pendingExpectedModel(start.requestId), updated);
	});

	it("drops a model-refused send's refused pick so its retry uses the current choice", async () => {
		const { drafts, name } = await opened();
		const model = {
			provider: ids.thing("m", ModelProvider),
			model: ids.model("x"),
			thinking: "high" as const,
		};
		const start = drafts.sent(["picked"] satisfies Message, { whenBusy: "steer", to: "agent" }, true, model);
		assert.deepEqual(drafts.pendingExpectedModel(start.requestId), model);
		drafts.unresolved(start.number, true);
		const entry = drafts.read().unsent[0];
		assert.equal(entry?.modelRefused, true);
		assert.equal(entry?.expectedModel, undefined, "the refused pick is not kept for retry");
		assert.equal(drafts.pendingExpectedModel(start.requestId), undefined);
		const stored = JSON.parse(localStorage.getItem(name) ?? "null");
		assert.equal(stored?.value?.pending?.[0]?.expectedModel, undefined, "the stored pending send drops it too");
	});

	it("clears a model refusal as its retry starts so a replacement pick survives an unanswered retry", async () => {
		const { drafts, name } = await opened();
		const model = {
			provider: ids.thing("m", ModelProvider),
			model: ids.model("x"),
			thinking: "high" as const,
		};
		const replacement = { ...model, thinking: "low" as const };
		drafts.edit(["picked"]);
		const start = drafts.sent(["picked"] satisfies Message, { whenBusy: "steer", to: "agent" }, true, model);
		drafts.unresolved(start.number, true);
		assert.equal(drafts.read().unsent[0]!.modelRefused, true);
		drafts.resume(start.number);
		const retrying = drafts.read().unsent[0]!;
		assert.equal(retrying.sending, true);
		assert.equal(retrying.modelRefused, undefined, "the retry clears the old refusal");
		assert.equal(retrying.expectedModel, undefined, "and the refused pick");
		const stored = () => JSON.parse(localStorage.getItem(name) ?? "null")?.value?.pending?.[0];
		assert.equal(stored()?.modelRefused, undefined, "cleared in the stored record as soon as it starts");
		drafts.setExpectedModel(start.requestId, replacement);
		assert.deepEqual(stored()?.expectedModel, replacement, "the replacement pick persisted");
		assert.equal(stored()?.modelRefused, undefined);
		drafts.unresolved(start.number);
		const unanswered = drafts.read().unsent[0]!;
		assert.equal(unanswered.modelRefused, undefined);
		assert.deepEqual(unanswered.expectedModel, replacement, "next retry honors the fresh pick");
	});

	it("keeps a mention chip with a nested subject as it was, through storage", async () => {
		const { drafts, name } = await opened();
		drafts.edit(WITH_MENTION);
		drafts.flush();
		assertStored(name, WITH_MENTION);
	});

	it("reads a mention chip with a nested subject as it was", async () => {
		const { drafts } = await opened((person) => ({ [key(person)]: record(WITH_MENTION) }));
		assert.deepEqual(drafts.read().value, WITH_MENTION);
	});
});
