// A page load's recovery actions in the composer: an unacknowledged send stays apart from the editor (the person's
// later draft B stays independently sendable), carries its request id and model pick to Retry, and disappears when
// `checkSent` says its server already has it; a send still waiting on uploads keeps only its file names and words, with
// the composer's attach-again notice and no Retry; a new-session screen's send is never kept as pending recovery.

import assert from "node:assert/strict";
import { it } from "node:test";
import { ChordError } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import type { SendPart } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { waitFor } from "@testing-library/dom";
import { Known, storedPage } from "../../../test/stored-slots.tsx";
import { compactAsked } from "../compact-command.ts";
import { MessageComposer } from "../composer.tsx";
import type { SendHow } from "../contract.web.ts";
import { type DraftStore, useDraftStore } from "../draft.ts";
import { ModelRefused } from "../model-choice.ts";

const key = (person: ReturnType<typeof ids.person>) => `pi.page-slot:${person}:pi.transcript.draft:${person}:recovery`;
const record = (value: unknown) => JSON.stringify({ version: 1, lastUse: 1, value, evict: "last" });

type StoredPending = { readonly modelRefused?: unknown; readonly expectedModel?: unknown };

/** The first pending send in `person`'s stored draft record, if one is there. */
function storedPending(person: ReturnType<typeof ids.person>): StoredPending | undefined {
	const raw = localStorage.getItem(key(person));
	if (raw === null) {
		return undefined;
	}
	const stored: unknown = JSON.parse(raw);
	if (typeof stored !== "object" || stored === null || !("value" in stored)) {
		return undefined;
	}
	const value: unknown = stored.value;
	if (typeof value !== "object" || value === null || !("pending" in value) || !Array.isArray(value.pending)) {
		return undefined;
	}
	const first: unknown = value.pending[0];
	return typeof first === "object" && first !== null ? first : undefined;
}

const MODEL = { provider: ids.thing("provider", ModelProvider), model: ids.model("m1"), thinking: "high" } as const;

type Sent = { readonly parts: readonly SendPart[]; readonly how: SendHow };

/** A composer in an existing session, its field text and what it sends. */
function composer(
	page: Awaited<ReturnType<typeof storedPage>>,
	sent: Sent[],
	check: (requestId: string) => Promise<boolean>,
) {
	return {
		draft: "recovery",
		where: { workspace: page.pi, session: ids.session("deploy") },
		checkSent: ({ requestId }: { readonly requestId: string }) => check(requestId),
		send: (_parts: readonly SendPart[], _how: SendHow) => {
			sent.push({ parts: _parts, how: _how });
			return Promise.resolve(null);
		},
	};
}

const field = () => document.querySelector<HTMLElement>("[data-message]")?.textContent ?? "";
function present<T extends HTMLElement = HTMLElement>(selector: string) {
	return waitFor(() => {
		const found = document.querySelector<T>(selector);
		assert.ok(found !== null, `${selector} there`);
		return found;
	});
}
function gone(selector: string) {
	return waitFor(() => assert.ok(document.querySelector(selector) === null, `${selector} gone`));
}
function sentAt(sent: readonly Sent[], index: number): Sent {
	const entry = sent.at(index);
	assert.ok(entry !== undefined, `send ${index} there`);
	return entry;
}

await it("keeps an unacknowledged send apart from the newer draft and retries it with its own id and model pick", async () => {
	const pending = {
		send: 1,
		message: ["first"],
		requestId: "req-first",
		how: { whenBusy: "followUp", to: "agent" },
		expectedModel: MODEL,
	};
	const page = await storedPage((person) => ({
		[key(person)]: record({ words: ["second"], pending: [pending] }),
	}));
	const sent: Sent[] = [];
	const checked: string[] = [];
	page.render(
		<Known>
			<MessageComposer
				{...composer(page, sent, async (requestId) => {
					checked.push(requestId);
					return false;
				})}
			/>
		</Known>,
	);
	await waitFor(() => assert.equal(field(), "second"));
	const row = await present("[data-composer-unsent]");
	assert.match(row.textContent, /first/, "the unacknowledged send is shown apart from the draft");
	await waitFor(() => assert.deepEqual(checked, ["req-first"], "asked once whether Durable has it"));
	assert.equal(sent.length, 0, "a recovery action alone sends nothing");
	const retry = await present("[data-transcript-action='retry']");
	await page.user.click(retry);
	await waitFor(() => assert.equal(sent.length, 1));
	const first = sentAt(sent, 0);
	assert.deepEqual(first.parts, ["first"]);
	assert.equal(first.how.requestId, "req-first", "the retry keeps the original identity");
	assert.deepEqual(first.how.expectedModel, MODEL, "and the original model pick");
	assert.equal(first.how.recovery, true, "marked as a recovery retry");
	await gone("[data-composer-unsent]");
	assert.equal(field(), "second", "the newer draft was never merged into it or cleared");
});

await it("dismisses a pending send the server already has, without sending it again", async () => {
	const pending = {
		send: 1,
		message: ["already admitted"],
		requestId: "req-admitted",
		how: { whenBusy: "steer", to: "agent" },
	};
	const page = await storedPage((person) => ({
		[key(person)]: record({ words: ["second"], pending: [pending] }),
	}));
	const sent: Sent[] = [];
	page.render(
		<Known>
			<MessageComposer {...composer(page, sent, async () => true)} />
		</Known>,
	);
	await waitFor(() => assert.equal(field(), "second"));
	await gone("[data-composer-unsent]");
	assert.equal(sent.length, 0, "checked as admitted: no retry");
	assert.ok(document.querySelector("[data-transcript-action='retry']") === null);
});

await it("keeps a newer send's recovery when a dismissed send's delayed check says it was admitted", async () => {
	const pending = {
		send: 1,
		message: ["first"],
		requestId: "req-dismissed",
		how: { whenBusy: "steer", to: "agent" },
	};
	const page = await storedPage((person) => ({
		[key(person)]: record({ words: [], pending: [pending] }),
	}));
	const sent: Sent[] = [];
	let admitDismissed: ((admitted: boolean) => void) | undefined;
	let rejectSecond: ((error: unknown) => void) | undefined;
	page.render(
		<Known>
			<MessageComposer
				draft="recovery"
				where={{ workspace: page.pi, session: ids.session("deploy") }}
				checkSent={({ requestId }) => {
					if (requestId === "req-dismissed") {
						return new Promise<boolean>((resolve) => {
							admitDismissed = resolve;
						});
					}
					return Promise.resolve(false);
				}}
				send={(parts, how) => {
					sent.push({ parts, how });
					return new Promise((_resolve, reject) => {
						rejectSecond = reject;
					});
				}}
			/>
		</Known>,
	);
	await waitFor(() => assert.ok(admitDismissed !== undefined, "the dismissed send's check is out"));
	const row = await present("[data-composer-unsent]");
	assert.match(row.textContent, /first/);
	const dismiss = await present("[data-transcript-action='dismiss']");
	await page.user.click(dismiss);
	await gone("[data-composer-unsent]");
	const fieldElement = await present("[data-message]");
	await page.user.click(fieldElement);
	await page.user.keyboard("second");
	const send = await present("[data-composer-send]");
	await page.user.click(send);
	await waitFor(() => assert.equal(sent.length, 1));
	await waitFor(() => assert.equal(field(), ""));
	const reject = rejectSecond;
	assert.ok(reject !== undefined, "the second send is waiting");
	reject(new ChordError({ code: "unavailable", message: "the link closed" }));
	const second = await present("[data-composer-unsent]");
	await waitFor(() => assert.match(second.textContent, /second/));
	assert.deepEqual(sentAt(sent, 0).parts, ["second"]);
	const admit = admitDismissed;
	assert.ok(admit !== undefined, "the dismissed send's check is still out");
	admit(true);
	await new Promise<void>((resolve) => {
		requestAnimationFrame(() => resolve());
	});
	const kept = document.querySelector<HTMLElement>("[data-composer-unsent]");
	assert.ok(kept !== null, "the newer send's recovery stays after the old acknowledgement");
	assert.match(kept.textContent, /second/);
});

await it("keeps a send unconfirmed by a disconnect as its own recovery action with its original id, never merged into a newer draft", async () => {
	const page = await storedPage();
	const sent: Sent[] = [];
	let rejectFirst: ((error: unknown) => void) | undefined;
	page.render(
		<Known>
			<MessageComposer
				draft="recovery"
				where={{ workspace: page.pi, session: ids.session("deploy") }}
				checkSent={async () => false}
				send={(parts, how) => {
					sent.push({ parts, how });
					if (sent.length === 1) {
						return new Promise((_resolve, reject) => {
							rejectFirst = reject;
						});
					}
					return Promise.resolve(null);
				}}
			/>
		</Known>,
	);
	const fieldElement = await present("[data-message]");
	await page.user.click(fieldElement);
	await page.user.keyboard("first");
	await page.user.click(await present("[data-composer-send]"));
	await waitFor(() => assert.equal(sent.length, 1));
	await waitFor(() => assert.equal(field(), ""));
	await page.user.click(fieldElement);
	await page.user.keyboard("second");
	await waitFor(() => assert.equal(field(), "second"));
	const reject = rejectFirst;
	assert.ok(reject !== undefined, "the first send is waiting");
	reject(new ChordError({ code: "unavailable", message: "the link closed" }));
	const row = await present("[data-composer-unsent]");
	await waitFor(() => assert.match(row.textContent, /first/));
	assert.equal(field(), "second", "the newer draft stays its own text");
	const retry = await present("[data-transcript-action='retry']");
	const originalId = sentAt(sent, 0).how.requestId;
	assert.ok(originalId !== undefined);
	assert.equal(sent.length, 1, "an unconfirmed send is not resent automatically");
	await page.user.click(retry);
	await waitFor(() => assert.equal(sent.length, 2));
	assert.equal(sentAt(sent, 1).how.requestId, originalId, "the retry reuses the original request id");
	assert.deepEqual(sentAt(sent, 1).parts, ["first"]);
	await gone("[data-composer-unsent]");
	assert.equal(field(), "second", "the newer draft was never merged into it or cleared");
});

await it("keeps a model-refused send pending with Retry semantics unchanged and Edit apart from a newer draft", async () => {
	const page = await storedPage();
	const sent: Sent[] = [];
	let rejectFirst: ((error: unknown) => void) | undefined;
	page.render(
		<Known>
			<MessageComposer
				draft="recovery"
				where={{ workspace: page.pi, session: ids.session("deploy") }}
				checkSent={async () => false}
				send={(parts, how) => {
					sent.push({ parts, how });
					if (sent.length === 1) {
						return new Promise((_resolve, reject) => {
							rejectFirst = reject;
						});
					}
					return Promise.resolve(null);
				}}
			/>
		</Known>,
	);
	const fieldElement = await present("[data-message]");
	await page.user.click(fieldElement);
	await page.user.keyboard("first");
	await page.user.click(await present("[data-composer-send]"));
	await waitFor(() => assert.equal(sent.length, 1));
	await waitFor(() => assert.equal(field(), ""));
	await page.user.click(fieldElement);
	await page.user.keyboard("second");
	await waitFor(() => assert.equal(field(), "second"));
	const reject = rejectFirst;
	assert.ok(reject !== undefined, "the first send is waiting");
	reject(new ModelRefused("sonnet wasn't chosen: not offered"));
	const row = await present("[data-composer-unsent]");
	await waitFor(() => assert.match(row.textContent, /first/));
	assert.equal(field(), "second", "the newer draft stays its own text");
	assert.ok(
		document.querySelector("[data-transcript-action='edit']") === null,
		"no Edit while a newer draft is in the box",
	);
	const retry = await present("[data-transcript-action='retry']");
	const originalId = sentAt(sent, 0).how.requestId;
	assert.ok(originalId !== undefined);
	await page.user.click(retry);
	await waitFor(() => assert.equal(sent.length, 2));
	assert.equal(sentAt(sent, 1).how.requestId, originalId, "Retry keeps the original request id");
	await gone("[data-composer-unsent]");
	assert.equal(field(), "second");
});

await it("edits a model-refused pending send into an empty box", async () => {
	const pending = {
		send: 1,
		message: ["first"],
		requestId: "req-model",
		how: { whenBusy: "steer", to: "agent" },
		modelRefused: true,
	};
	const page = await storedPage((person) => ({ [key(person)]: record({ words: [], pending: [pending] }) }));
	const sent: Sent[] = [];
	page.render(
		<Known>
			<MessageComposer {...composer(page, sent, async () => false)} />
		</Known>,
	);
	const edit = await present("[data-transcript-action='edit']");
	assert.equal(sent.length, 0);
	await page.user.click(edit);
	await waitFor(() => assert.equal(field(), "first"));
	await gone("[data-composer-unsent]");
});

await it("keeps the model pick on an unconfirmed disconnect while awaiting the model setter reply", async () => {
	const page = await storedPage();
	const sent: Sent[] = [];
	let rejectFirst: ((error: unknown) => void) | undefined;
	page.render(
		<Known>
			<MessageComposer
				draft="recovery"
				where={{ workspace: page.pi, session: ids.session("deploy") }}
				expectedModel={() => MODEL}
				checkSent={async () => false}
				send={(parts, how) => {
					sent.push({ parts, how });
					if (sent.length === 1) {
						return new Promise((_resolve, reject) => {
							rejectFirst = reject;
						});
					}
					return Promise.resolve(null);
				}}
			/>
		</Known>,
	);
	const fieldElement = await present("[data-message]");
	await page.user.click(fieldElement);
	await page.user.keyboard("first");
	await page.user.click(await present("[data-composer-send]"));
	await waitFor(() => assert.equal(sent.length, 1));
	await waitFor(() => assert.equal(field(), ""));
	const reject = rejectFirst;
	assert.ok(reject !== undefined, "the send is waiting");
	reject(
		new ModelRefused("Second wasn't chosen: the link closed", {
			cause: new ChordError({ code: "unavailable", message: "the link closed" }),
		}),
	);
	const row = await present("[data-composer-unsent]");
	await waitFor(() => assert.match(row.textContent, /first/));
	await waitFor(() => assert.equal(storedPending(page.person)?.modelRefused, undefined, "not a definite refusal"));
	assert.deepEqual(storedPending(page.person)?.expectedModel, MODEL, "the pick stays on the pending send");
	await page.user.click(await present("[data-transcript-action='retry']"));
	await waitFor(() => assert.equal(sent.length, 2));
	assert.deepEqual(sentAt(sent, 1).how.expectedModel, MODEL, "Retry honors the kept pick");
});

await it("retries a model-refused send with the current pick, not its refused pick, while a newer draft stays", async () => {
	const pending = {
		send: 1,
		message: ["first"],
		requestId: "req-model-retry",
		how: { whenBusy: "steer", to: "agent" },
		expectedModel: MODEL,
		modelRefused: true,
	};
	const page = await storedPage((person) => ({
		[key(person)]: record({ words: ["second"], pending: [pending] }),
	}));
	const sent: Sent[] = [];
	page.render(
		<Known>
			<MessageComposer {...composer(page, sent, async () => false)} />
		</Known>,
	);
	await waitFor(() => assert.equal(field(), "second"));
	assert.ok(
		document.querySelector("[data-transcript-action='edit']") === null,
		"no Edit while a newer draft is in the box",
	);
	await page.user.click(await present("[data-transcript-action='retry']"));
	await waitFor(() => assert.equal(sent.length, 1));
	const retried = sentAt(sent, 0);
	assert.equal(retried.how.requestId, "req-model-retry", "the retry keeps its identity");
	assert.equal(retried.how.expectedModel, undefined, "the refused pick is omitted so the current pick is used");
	assert.equal(field(), "second", "the newer draft stays untouched");
});

await it("disables Retry and Dismiss while a pending send's retry is in flight and clears the old refusal", async () => {
	const pending = {
		send: 1,
		message: ["first"],
		requestId: "req-retrying",
		how: { whenBusy: "steer", to: "agent" },
		modelRefused: true,
	};
	const page = await storedPage((person) => ({ [key(person)]: record({ words: [], pending: [pending] }) }));
	let answer: (() => void) | undefined;
	page.render(
		<Known>
			<MessageComposer
				draft="recovery"
				where={{ workspace: page.pi, session: ids.session("deploy") }}
				checkSent={async () => false}
				send={() =>
					new Promise((resolve) => {
						answer = () => resolve(null);
					})
				}
			/>
		</Known>,
	);
	const retry = await present("[data-transcript-action='retry']");
	await page.user.click(retry);
	await waitFor(() => assert.ok(answer !== undefined));
	const retrying = await present<HTMLButtonElement>("[data-transcript-action='retry']");
	const dismiss = await present<HTMLButtonElement>("[data-transcript-action='dismiss']");
	assert.equal(retrying.disabled, true, "Retry is disabled while the retry is out");
	assert.equal(dismiss.disabled, true, "Dismiss is disabled while the retry is out");
	assert.ok(
		document.querySelector("[data-transcript-action='edit']") === null,
		"no Edit once the old model refusal is cleared",
	);
	assert.equal(field(), "", "the message stays pending, not moved into the editor");
	assert.equal(
		storedPending(page.person)?.modelRefused,
		undefined,
		"the retry clears the old refusal on the persisted entry",
	);
	const finish = answer;
	assert.ok(finish !== undefined);
	finish();
	await gone("[data-composer-unsent]");
});

await it("marks a retried entry model-refused again only when its new pick is refused", async () => {
	const pending = {
		send: 1,
		message: ["first"],
		requestId: "req-model-again",
		how: { whenBusy: "steer", to: "agent" },
		modelRefused: true,
	};
	const page = await storedPage((person) => ({ [key(person)]: record({ words: [], pending: [pending] }) }));
	let attempt = 0;
	page.render(
		<Known>
			<MessageComposer
				draft="recovery"
				where={{ workspace: page.pi, session: ids.session("deploy") }}
				checkSent={async () => false}
				send={() => {
					attempt += 1;
					return Promise.reject(new ModelRefused("the replacement wasn't chosen: not offered"));
				}}
			/>
		</Known>,
	);
	await page.user.click(await present("[data-transcript-action='retry']"));
	await waitFor(() => assert.equal(attempt, 1));
	await waitFor(() => {
		assert.equal(storedPending(page.person)?.modelRefused, true, "the refused replacement marks it again");
	});
	const retry = await present<HTMLButtonElement>("[data-transcript-action='retry']");
	await waitFor(() => assert.equal(retry.disabled, false));
});

await it("keeps a replacement pick from an unanswered retry for the next retry", async () => {
	const pending = {
		send: 1,
		message: ["first"],
		requestId: "req-fresh-pick",
		how: { whenBusy: "steer", to: "agent" },
		expectedModel: MODEL,
		modelRefused: true,
	};
	const replacement = { ...MODEL, thinking: "low" as const };
	const page = await storedPage((person) => ({ [key(person)]: record({ words: [], pending: [pending] }) }));
	const sent: Sent[] = [];
	let store: DraftStore | undefined;
	let rejectFirst: ((error: unknown) => void) | undefined;
	function Capture() {
		store = useDraftStore(page.person, "recovery");
		return null;
	}
	page.render(
		<Known>
			<Capture />
			<MessageComposer
				draft="recovery"
				where={{ workspace: page.pi, session: ids.session("deploy") }}
				checkSent={async () => false}
				send={(parts, how) => {
					sent.push({ parts, how });
					if (sent.length === 1) {
						if (how.requestId !== undefined) {
							store?.setExpectedModel(how.requestId, replacement);
						}
						return new Promise((_resolve, reject) => {
							rejectFirst = reject;
						});
					}
					return Promise.resolve(null);
				}}
			/>
		</Known>,
	);
	await page.user.click(await present("[data-transcript-action='retry']"));
	await waitFor(() => assert.equal(sent.length, 1));
	assert.equal(sentAt(sent, 0).how.expectedModel, undefined, "the first retry drops the stale refused pick");
	await waitFor(() => assert.deepEqual(storedPending(page.person)?.expectedModel, replacement));
	assert.equal(storedPending(page.person)?.modelRefused, undefined);
	const reject = rejectFirst;
	assert.ok(reject !== undefined, "the retry is waiting");
	reject(new ChordError({ code: "unavailable", message: "the link closed" }));
	await waitFor(() => assert.match(document.querySelector("[data-composer-unsent]")?.textContent ?? "", /first/));
	await page.user.click(await present("[data-transcript-action='retry']"));
	await waitFor(() => assert.equal(sent.length, 2));
	assert.deepEqual(
		sentAt(sent, 1).how.expectedModel,
		replacement,
		"the next retry honors the replacement pick kept by the unanswered retry",
	);
});

await it("keeps an upload-interrupted send separate from a later draft, with names and the attach-again notice, no Retry", async () => {
	const pending = {
		send: 1,
		message: ["see ", " here"],
		requestId: "req-upload",
		how: { whenBusy: "steer", to: "agent" },
		attachments: [{ id: "u1", label: "photo.png", at: 1 }],
	};
	const page = await storedPage((person) => ({
		[key(person)]: record({ words: ["second"], pending: [pending] }),
	}));
	const sent: Sent[] = [];
	page.render(
		<Known>
			<MessageComposer {...composer(page, sent, async () => false)} />
		</Known>,
	);
	await waitFor(() => assert.equal(field(), "second"));
	const notice = await present("[data-upload-unheld]");
	assert.match(notice.textContent, /photo\.png was attached before an update/);
	const row = await present("[data-composer-unsent]");
	assert.match(row.textContent, /see\s+here/, "its words are retained");
	assert.ok(row.querySelector("[data-transcript-action='retry']") === null, "no Retry would send it without the file");
	const send = await present("[data-composer-send]");
	await page.user.click(send);
	await waitFor(() => assert.equal(sent.length, 1));
	assert.deepEqual(sentAt(sent, 0).parts, ["second"], "the newer draft sends on its own");
	assert.notEqual(sentAt(sent, 0).how.requestId, "req-upload", "with its own identity");
	const dismiss = await present<HTMLButtonElement>("[data-transcript-action='dismiss']");
	await page.user.click(dismiss);
	await gone("[data-composer-unsent]");
	await gone("[data-upload-unheld]");
});

await it("edits an upload-interrupted send into the box only when empty, keeping its lost file warned and never clobbering a later draft", async () => {
	const pending = {
		send: 1,
		message: ["see ", " here"],
		requestId: "req-upload",
		how: { whenBusy: "steer", to: "agent" },
		attachments: [{ id: "u1", label: "photo.png", at: 1 }],
	};
	const page = await storedPage((person) => ({
		[key(person)]: record({ words: ["second"], pending: [pending] }),
	}));
	const sent: Sent[] = [];
	page.render(
		<Known>
			<MessageComposer {...composer(page, sent, async () => false)} />
		</Known>,
	);
	await waitFor(() => assert.equal(field(), "second"));
	assert.ok(
		document.querySelector("[data-transcript-action='edit']") === null,
		"no Edit while a newer draft is in the box",
	);
	const fieldElement = await present("[data-message]");
	await page.user.click(fieldElement);
	await page.user.keyboard("{End}{Backspace>6/}");
	await waitFor(() => assert.equal(field().trim(), ""));
	const edit = await present("[data-transcript-action='edit']");
	await page.user.click(edit);
	await waitFor(() => assert.match(field(), /see/));
	assert.match(field(), /here/);
	assert.ok(document.querySelector("[data-composer-unsent]") === null, "the recovery row became the draft");
	await present("[data-message] [data-chip-kind='upload']");
	const warning = await present("[data-upload-unheld]");
	assert.match(warning.textContent, /photo\.png was attached before an update/);
	const lost = Object.values<string>(localStorage).flatMap((value) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch {
			return [];
		}
		if (typeof parsed !== "object" || parsed === null || !("value" in parsed)) {
			return [];
		}
		const stored = parsed.value;
		if (typeof stored !== "object" || stored === null || !("lost" in stored)) {
			return [];
		}
		return [stored.lost];
	});
	assert.deepEqual(lost, [[{ id: "u1", label: "photo.png", at: 1 }]], "the lost file stays durable");
});

await it("keeps an edited upload-interrupted send's lost chip and warning after a reload and typing", async () => {
	const page = await storedPage((person) => ({
		[key(person)]: record({
			words: ["see ", " here"],
			pending: [],
			lost: [{ id: "u1", label: "photo.png", at: 1 }],
		}),
	}));
	const sent: Sent[] = [];
	page.render(
		<Known>
			<MessageComposer {...composer(page, sent, async () => false)} />
		</Known>,
	);
	await waitFor(() => {
		assert.match(field(), /see/);
		assert.match(field(), /here/);
	});
	await present("[data-message] [data-chip-kind='upload'][data-upload='failed']");
	const message = await present("[data-message]");
	await page.user.click(message);
	await page.user.keyboard("{End}!");
	await waitFor(() => assert.match(field(), /!/));
	await new Promise<void>((resolve) => {
		requestAnimationFrame(() => resolve());
	});
	const chip = await present("[data-message] [data-chip-kind='upload']");
	assert.match(chip.textContent, /photo\.png/);
	const warning = await present("[data-upload-unheld]");
	assert.match(warning.textContent, /photo\.png was attached before an update/);
	assert.equal(sent.length, 0, "typing never sends");
});

await it("never keeps a new-session screen send as pending recovery", async () => {
	const page = await storedPage();
	let sent: readonly SendPart[] | undefined;
	page.render(
		<Known>
			<MessageComposer
				draft="recovery"
				where={{ workspace: page.pi }}
				send={(parts) => {
					sent = parts;
					return new Promise(() => {});
				}}
			/>
		</Known>,
	);
	const fieldElement = await present("[data-message]");
	await page.user.click(fieldElement);
	await page.user.keyboard("new session message");
	const send = await present("[data-composer-send]");
	await page.user.click(send);
	await waitFor(() => assert.deepEqual(sent, ["new session message"]));
	const draftName = Object.keys(localStorage).find((name) => name.includes(":pi.transcript.draft:"));
	assert.equal(draftName === undefined ? null : localStorage.getItem(draftName), null, "no pending recovery kept");
});

await it("puts a failed /compact back in the field when sent() also fails, without asking sent()", async () => {
	const page = await storedPage();
	let checked = 0;
	page.render(
		<Known>
			<MessageComposer
				draft="recovery"
				where={{ workspace: page.pi, session: ids.session("deploy") }}
				recovers={(parts) => compactAsked(parts) === undefined}
				checkSent={async () => {
					checked += 1;
					throw new Error("the sent lookup failed");
				}}
				send={async () => {
					throw new Error("The compaction failed.");
				}}
			/>
		</Known>,
	);
	const fieldElement = await present("[data-message]");
	await page.user.click(fieldElement);
	await page.user.keyboard("/compact keep the notes");
	const send = await present("[data-composer-send]");
	await page.user.click(send);
	await waitFor(() =>
		assert.equal(field().trim(), "/compact keep the notes", "the command and its instructions are back"),
	);
	const notice = await present('[data-composer] [data-notice="negative"]');
	assert.match(notice.textContent, /The compaction failed\./);
	assert.equal(checked, 0, "sent() was never asked about a command that was never submitted");
	const saved: unknown = JSON.parse(localStorage.getItem(key(page.person)) ?? "null");
	assert.ok(typeof saved === "object" && saved !== null && "value" in saved, "the restored draft is stored");
	assert.deepEqual(
		saved.value,
		["/compact keep the notes"],
		"only the restored draft words are stored, with no pending recovery record",
	);
});
