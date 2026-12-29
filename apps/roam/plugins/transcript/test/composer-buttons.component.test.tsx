// The composer's buttons (`composer-buttons.tsx`, `composer.tsx`) in Chromium (the
// session's composer with the two mention probes): the buttons of a slot come in plugin order
// across plugins, a desktop showing every one, a phone two and the rest in More, in order; a composer where no session
// is (a new-session screen) takes every slot, the buttons beside Send among them; the row under the composer's frame
// (`below`) holds its parts outside the frame, every one at a phone's width too, a press inserting as any button's, and
// shows no row where the placing view leaves the slot out. In the full app (`composer-buttons.test.ts`): a
// press on a button, and a pick in More, leaving the focus and the caret in the field.

// roam-test: plugins test/plugins/mention-kind test/plugins/mention-probe

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineFacet, sessionOf } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, PHONE, type Viewport } from "@earendil-works/pi-roam/v1/testing";
import { Composer, type ComposerPart, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { useState } from "react";
import { CardKind } from "../../../test/plugins/mention-kind/contract.ts";
import mentionKind from "../../../test/plugins/mention-kind/web.tsx";
import mentionProbe from "../../../test/plugins/mention-probe/web.tsx";
import mentionProbe2 from "../../../test/plugins/mention-probe-2/web.tsx";
import { worldPage } from "../../../test/world-page.tsx";

/**
 * The composer at `viewport`, writing in the session (`noSession`: where no session is, the session's place), taking
 * `slots` (none given: every slot).
 */
async function composer(viewport: Viewport, noSession = false, slots?: readonly ComposerPart["slot"][]) {
	const { page, workspace } = await worldPage(
		{
			viewport,
			builtIns: ["things", "preferences", "transcript", "mentions", "providers"],
			facets: [
				{ name: "mention-kind", facet: mentionKind },
				{ name: "mention-probe", facet: mentionProbe },
				{ name: "mention-probe-2", facet: mentionProbe2 },
			],
		},
		async ({ team, place, someone, thing }) => {
			await someone("Leo", "editor");
			await thing(CardKind, "Card");
			return { workspace: await place("Deploy fix", team, SessionWorkspace) };
		},
	);
	page.render(
		<Composer
			where={noSession ? { workspace } : { workspace, session: sessionOf(workspace) }}
			draft="buttons"
			check={async (mentions) => mentions.map(() => "readable")}
			send={async () => null}
			slots={slots}
		/>,
	);
	await present('[data-probe-button="footer-a"]');
	await page.loaded();
	return page;
}

/** The probe buttons of the row below the field (`within`: inside that element), in the order drawn. */
const footerButtons = (within = "[data-composer-footer]") =>
	[...document.querySelectorAll<HTMLElement>(`${within} [data-probe-button^=footer]`)].map(
		(button) => button.dataset.probeButton,
	);

/** The element `selector` finds, once there. */
function present(selector: string): Promise<HTMLElement> {
	return waitFor(() => {
		const found = document.querySelector<HTMLElement>(selector);
		assert.ok(found !== null, `${selector} there`);
		return found;
	});
}

describe("the composer's buttons", () => {
	it("come in plugin order across plugins, every one in the row (desktop)", async () => {
		await composer(DESKTOP);
		await present('[data-probe-button="footer-z"]');
		assert.deepEqual(footerButtons(), ["footer-a", "footer-b", "footer-c", "footer-z"], "every one, in order");
		assert.ok(document.querySelector("[data-composer-more]") === null, "no More");
	});

	it("come in plugin order across plugins: two in the row, the rest in More, in order (phone)", async () => {
		const opened = await composer(PHONE);
		assert.deepEqual(footerButtons(), ["footer-a", "footer-b"], "two in the row");
		await opened.user.click(await present("[data-composer-more]"));
		await present('[data-composer-more-popup][data-open] [data-probe-button="footer-z"]');
		assert.deepEqual(footerButtons("[data-composer-more-popup]"), ["footer-c", "footer-z"], "the rest in More");
	});

	for (const viewport of [PHONE, DESKTOP])
		it(`a composer where no session is takes every slot: the buttons beside Send, the row below and the suggestions (${viewport.phone ? "phone" : "desktop"})`, async () => {
			const opened = await composer(viewport, true);
			await present('[data-composer-field] [data-probe-button="voice"]');
			const field = await present("[data-message]");
			await opened.user.click(field);
			await opened.user.keyboard("@open");
			assert.equal(field.textContent?.trim(), "@open");
			await present('[data-suggestions]:not([data-stale]) [data-suggestion="Open plan"]');
		});

	it("holds the row under the frame's parts outside the frame, every one on a phone, a press inserting", async () => {
		const opened = await composer(PHONE, true);
		const chip = await present('[data-composer-below] [data-probe-button="below-idea"]');
		assert.ok(chip.closest("[data-composer]") === null, "outside the composer's frame");
		await opened.user.click(chip);
		await waitFor(() => assert.equal(document.querySelector("[data-message]")?.textContent?.trim(), "an idea"));
	});

	it("shows no row under the frame where the placing view leaves its slot out", async () => {
		await composer(DESKTOP, true, ["controls", "footer", "suggestions", "attach"]);
		assert.ok(document.querySelector("[data-composer-below]") === null, "no row");
	});

	it("keeps slot: voice visible on phone (never behind More) and reserves stable height for slot: status", async () => {
		let toggleStatus: (() => void) | undefined;
		function TestVoiceSlot() {
			return (
				<button data-test-voice-slot="" type="button">
					Voice
				</button>
			);
		}
		function TestStatusSlot() {
			const [active, setActive] = useState(false);
			toggleStatus = () => setActive((on) => !on);
			return active ? <span data-test-status-active="">Reading aloud</span> : null;
		}
		const statusVoiceFacet = defineFacet((_host, self) => {
			composerPart(self, {
				slot: "voice",
				part: "test-voice",
				component: TestVoiceSlot,
			});
			composerPart(self, {
				slot: "status",
				part: "test-status",
				component: TestStatusSlot,
			});
		});
		const { page, workspace } = await worldPage(
			{
				viewport: PHONE,
				builtIns: ["things", "preferences", "transcript", "mentions", "providers"],
				facets: [
					{ name: "mention-kind", facet: mentionKind },
					{ name: "mention-probe", facet: mentionProbe },
					{ name: "mention-probe-2", facet: mentionProbe2 },
					{ name: "status-voice-probe", facet: statusVoiceFacet as never },
				],
			},
			async ({ team, place, someone, thing }) => {
				await someone("Leo", "editor");
				await thing(CardKind, "Card");
				return { workspace: await place("Deploy fix", team, SessionWorkspace) };
			},
		);
		page.render(
			<Composer
				where={{ workspace, session: sessionOf(workspace) }}
				draft="status-voice"
				check={async (mentions) => mentions.map(() => "readable")}
				send={async () => null}
			/>,
		);
		// Voice slot sits directly in the composer action row, never hidden behind More on phones.
		const voiceButton = await present("[data-composer-field] [data-test-voice-slot]");
		assert.ok(voiceButton.closest("[data-composer-more-popup]") === null, "voice stays out of More");
		// Status line row exists with reserved height both before and after toggling read-aloud status (0px jump).
		const statusRow = await present("[data-composer-status]");
		const composerBox = await present("[data-composer]");
		const heightBefore = composerBox.getBoundingClientRect().height;
		assert.ok(statusRow.getBoundingClientRect().height > 0, "status row reserves height when empty");
		toggleStatus?.();
		await present("[data-test-status-active]");
		const heightAfter = composerBox.getBoundingClientRect().height;
		assert.equal(heightAfter, heightBefore, "toggling pane status causes 0px composer height jump");
	});

	it("omits built-in dictation cleanly when Web Speech API is absent", async () => {
		const hadStandard = "SpeechRecognition" in window;
		const hadPrefixed = "webkitSpeechRecognition" in window;
		const origStandard = Reflect.get(window, "SpeechRecognition");
		const origPrefixed = Reflect.get(window, "webkitSpeechRecognition");
		try {
			Reflect.deleteProperty(window, "SpeechRecognition");
			Reflect.deleteProperty(window, "webkitSpeechRecognition");
			await composer(PHONE, true);
			assert.ok(document.querySelector("[data-composer-dictate]") === null, "omitted without Web Speech API");
		} finally {
			if (hadStandard) Reflect.set(window, "SpeechRecognition", origStandard);
			else Reflect.deleteProperty(window, "SpeechRecognition");
			if (hadPrefixed) Reflect.set(window, "webkitSpeechRecognition", origPrefixed);
			else Reflect.deleteProperty(window, "webkitSpeechRecognition");
		}
	});

	it("wires built-in Web Speech API dictation, drains on Stop, and surfaces actionable errors", async () => {
		const hadStandard = "SpeechRecognition" in window;
		const hadPrefixed = "webkitSpeechRecognition" in window;
		const origStandard = Reflect.get(window, "SpeechRecognition");
		const origPrefixed = Reflect.get(window, "webkitSpeechRecognition");
		try {
			const instances: {
				target: EventTarget;
				started: number;
				stopped: number;
				aborted: number;
			}[] = [];
			class MockSpeechRecognition extends EventTarget {
				continuous = false;
				interimResults = false;
				lang = "";
				#rec = { target: this as EventTarget, started: 0, stopped: 0, aborted: 0 };
				constructor() {
					super();
					instances.push(this.#rec);
				}
				start() {
					this.#rec.started++;
				}
				stop() {
					this.#rec.stopped++;
				}
				abort() {
					this.#rec.aborted++;
				}
			}
			Reflect.set(window, "SpeechRecognition", MockSpeechRecognition);
			const opened = await composer(PHONE, true);
			const dictate = await present("[data-composer-field] [data-composer-dictate]");
			await opened.user.click(dictate);
			assert.equal(instances.length, 1);
			assert.equal(instances[0]!.started, 1);
			await waitFor(() => assert.equal(dictate.getAttribute("aria-pressed"), "true"));
			// Final spoken phrase inserts into the draft.
			const resultEvent = new Event("result");
			Object.assign(resultEvent, {
				resultIndex: 0,
				results: [{ isFinal: true, 0: { transcript: "hello from voice" } }],
			});
			instances[0]!.target.dispatchEvent(resultEvent);
			await waitFor(() =>
				assert.ok(document.querySelector("[data-message]")?.textContent?.includes("hello from voice")),
			);
			// Clicking Stop enters draining (keeping aria-pressed="true") and still captures a late final phrase before `end`.
			await opened.user.click(dictate);
			assert.equal(instances[0]!.stopped, 1);
			assert.equal(dictate.getAttribute("aria-pressed"), "true", "draining stays announced as active");
			const lateResult = new Event("result");
			Object.assign(lateResult, {
				resultIndex: 0,
				results: [{ isFinal: true, 0: { transcript: "final words" } }],
			});
			instances[0]!.target.dispatchEvent(lateResult);
			await waitFor(() => assert.ok(document.querySelector("[data-message]")?.textContent?.includes("final words")));
			instances[0]!.target.dispatchEvent(new Event("end"));
			await waitFor(() => assert.equal(dictate.getAttribute("aria-pressed"), "false"));
			assert.equal(instances[0]!.aborted, 0, "normal drain completes on end without aborting");
			// Actionable recognition errors surface a clear notice above the composer.
			await opened.user.click(dictate);
			assert.equal(instances.length, 2);
			const deniedEvent = new Event("error");
			Object.assign(deniedEvent, { error: "not-allowed" });
			instances[1]!.target.dispatchEvent(deniedEvent);
			await waitFor(() =>
				assert.ok(
					document.body.textContent?.includes("Microphone access is blocked"),
					"actionable error surfaced to reader",
				),
			);
			// Quiet `aborted` cancellation clears cleanly without surfacing an error notice.
			await opened.user.click(dictate);
			assert.equal(instances.length, 3);
			const abortedEvent = new Event("error");
			Object.assign(abortedEvent, { error: "aborted" });
			instances[2]!.target.dispatchEvent(abortedEvent);
			await waitFor(() => assert.equal(dictate.getAttribute("aria-pressed"), "false"));
			assert.equal(
				document.body.textContent?.includes("Microphone access is blocked"),
				false,
				"starting clears prior error and aborted stays quiet",
			);
		} finally {
			if (hadStandard) Reflect.set(window, "SpeechRecognition", origStandard);
			else Reflect.deleteProperty(window, "SpeechRecognition");
			if (hadPrefixed) Reflect.set(window, "webkitSpeechRecognition", origPrefixed);
			else Reflect.deleteProperty(window, "webkitSpeechRecognition");
		}
	});

	it("aborts draining dictation immediately on a second click when end never arrives", async () => {
		const hadStandard = "SpeechRecognition" in window;
		const hadPrefixed = "webkitSpeechRecognition" in window;
		const origStandard = Reflect.get(window, "SpeechRecognition");
		const origPrefixed = Reflect.get(window, "webkitSpeechRecognition");
		try {
			const instances: { stopped: number; aborted: number }[] = [];
			class MockSpeechRecognition extends EventTarget {
				continuous = false;
				interimResults = false;
				lang = "";
				#rec = { stopped: 0, aborted: 0 };
				constructor() {
					super();
					instances.push(this.#rec);
				}
				start() {}
				stop() {
					this.#rec.stopped++;
				}
				abort() {
					this.#rec.aborted++;
				}
			}
			Reflect.set(window, "SpeechRecognition", MockSpeechRecognition);
			const opened = await composer(PHONE, true);
			const dictate = await present("[data-composer-field] [data-composer-dictate]");
			await opened.user.click(dictate);
			await waitFor(() => assert.equal(dictate.getAttribute("aria-pressed"), "true"));
			// First click asks Web Speech to stop and enters draining without an `end` event arriving.
			await opened.user.click(dictate);
			assert.equal(instances[0]!.stopped, 1);
			assert.equal(dictate.getAttribute("aria-pressed"), "true", "draining stays announced as active");
			// Second click while draining immediately aborts instead of deadlocking when `end` never arrives.
			await opened.user.click(dictate);
			assert.equal(instances[0]!.aborted, 1, "second click during drain forces abort");
			await waitFor(() => assert.equal(dictate.getAttribute("aria-pressed"), "false"));
		} finally {
			if (hadStandard) Reflect.set(window, "SpeechRecognition", origStandard);
			else Reflect.deleteProperty(window, "SpeechRecognition");
			if (hadPrefixed) Reflect.set(window, "webkitSpeechRecognition", origPrefixed);
			else Reflect.deleteProperty(window, "webkitSpeechRecognition");
		}
	});

	it("does not steal desktop focus when a delayed dictation result arrives after focus leaves the composer", async () => {
		const hadStandard = "SpeechRecognition" in window;
		const hadPrefixed = "webkitSpeechRecognition" in window;
		const origStandard = Reflect.get(window, "SpeechRecognition");
		const origPrefixed = Reflect.get(window, "webkitSpeechRecognition");
		const outside = document.createElement("input");
		outside.type = "text";
		document.body.append(outside);
		try {
			const targets: EventTarget[] = [];
			class MockSpeechRecognition extends EventTarget {
				continuous = false;
				interimResults = false;
				lang = "";
				constructor() {
					super();
					targets.push(this);
				}
				start() {}
				stop() {}
				abort() {}
			}
			Reflect.set(window, "SpeechRecognition", MockSpeechRecognition);
			const opened = await composer(DESKTOP, true);
			const dictate = await present("[data-composer-field] [data-composer-dictate]");
			await opened.user.click(dictate);
			assert.equal(targets.length, 1);
			// Focus on the Dictate button itself must NOT be stolen into the prompt on `result` (prevents Enter submitting).
			dictate.focus();
			assert.ok(document.activeElement === dictate);
			const buttonFocused = new Event("result");
			Object.assign(buttonFocused, {
				resultIndex: 0,
				results: [{ isFinal: true, 0: { transcript: "while button focused" } }],
			});
			targets[0]!.dispatchEvent(buttonFocused);
			await waitFor(() =>
				assert.ok(document.querySelector("[data-message]")?.textContent?.includes("while button focused")),
			);
			assert.ok(document.activeElement === dictate, "result must not steal focus away from Dictate button");
			// Move focus outside the composer (simulating clicking another pane) before a delayed result arrives.
			outside.focus();
			assert.ok(document.activeElement === outside);
			const delayed = new Event("result");
			Object.assign(delayed, {
				resultIndex: 0,
				results: [{ isFinal: true, 0: { transcript: "background phrase" } }],
			});
			targets[0]!.dispatchEvent(delayed);
			await waitFor(() =>
				assert.ok(document.querySelector("[data-message]")?.textContent?.includes("background phrase")),
			);
			assert.ok(
				document.activeElement === outside,
				"delayed dictation result must not steal focus from another pane",
			);
		} finally {
			outside.remove();
			if (hadStandard) Reflect.set(window, "SpeechRecognition", origStandard);
			else Reflect.deleteProperty(window, "SpeechRecognition");
			if (hadPrefixed) Reflect.set(window, "webkitSpeechRecognition", origPrefixed);
			else Reflect.deleteProperty(window, "webkitSpeechRecognition");
		}
	});

	it("keeps Send (not Steer) for room messages in chat mode while Queue explicitly targets Pi", async () => {
		const sent: { readonly whenBusy: string; readonly to: string }[] = [];
		const { page, workspace } = await worldPage(
			{
				viewport: DESKTOP,
				builtIns: ["things", "preferences", "transcript", "mentions", "providers"],
				facets: [],
			},
			async ({ team, place }) => ({ workspace: await place("Deploy fix", team, SessionWorkspace) }),
		);
		const session = sessionOf(workspace);
		page.render(
			<Composer
				chat={{ on: true, toggle: () => {} }}
				check={async (mentions) => mentions.map(() => "readable")}
				draft="chat-working"
				send={async (_parts, how) => {
					sent.push({ whenBusy: how.whenBusy, to: how.to });
					return null;
				}}
				stop={async () => {}}
				where={{ workspace, session }}
			/>,
		);
		const field = await present("[data-message]");
		await page.user.click(field);
		await page.user.keyboard("hey everyone");
		// Room message without @Pi: primary button stays Send (not Steer), while Stop & Queue stay visible.
		await present("[data-composer-stop]");
		const sendButton = await present("[data-composer-send]");
		assert.ok(document.querySelector("[data-composer-steer]") === null, "no Steer label when posting to people");
		assert.equal(sendButton.getAttribute("aria-label"), "Send");
		// Clicking Queue explicitly targets Pi as a follow-up even in chat mode.
		await page.user.click(await present("[data-composer-queue]"));
		await waitFor(() => assert.equal(sent.length, 1));
		assert.deepEqual(sent[0], { whenBusy: "followUp", to: "agent" });
		// Alt+Enter (the Queue shortcut) matches the Queue button and explicitly targets Pi in chat mode.
		await page.user.click(field);
		await page.user.keyboard("queued via shortcut");
		await page.user.keyboard("{Alt>}{Enter}{/Alt}");
		await waitFor(() => assert.equal(sent.length, 2));
		assert.deepEqual(sent[1], { whenBusy: "followUp", to: "agent" });
		// Clicking Send posts to people.
		await page.user.click(field);
		await page.user.keyboard("room update");
		await page.user.click(await present("[data-composer-send]"));
		await waitFor(() => assert.equal(sent.length, 3));
		assert.deepEqual(sent[2], { whenBusy: "steer", to: "people" });
	});

	it("keeps Stop, Steer, Queue, Dictate, and ChatToggle inside the composer at 320px phone width", async () => {
		const hadStandard = "SpeechRecognition" in window;
		const origStandard = Reflect.get(window, "SpeechRecognition");
		class MockSpeechRecognition extends EventTarget {
			continuous = false;
			interimResults = false;
			lang = "";
			start() {}
			stop() {}
			abort() {}
		}
		Reflect.set(window, "SpeechRecognition", MockSpeechRecognition);
		try {
			const narrow: Viewport = { ...PHONE, width: 320 };
			const { page, workspace } = await worldPage(
				{
					viewport: narrow,
					builtIns: ["things", "preferences", "transcript", "mentions", "providers"],
					facets: [],
				},
				async ({ team, place }) => ({ workspace: await place("Deploy fix", team, SessionWorkspace) }),
			);
			const session = sessionOf(workspace);
			page.render(
				<Composer
					chat={{ on: false, toggle: () => {} }}
					check={async (mentions) => mentions.map(() => "readable")}
					draft="narrow-working"
					send={async () => null}
					stop={async () => {}}
					where={{ workspace, session }}
				/>,
			);
			const field = await present("[data-message]");
			await page.user.click(field);
			await page.user.keyboard("tight phone width");
			const box = (await present("[data-composer]")).getBoundingClientRect();
			const stop = (await present("[data-composer-stop]")).getBoundingClientRect();
			const steer = (await present("[data-composer-steer]")).getBoundingClientRect();
			const queue = (await present("[data-composer-queue]")).getBoundingClientRect();
			const dictate = (await present("[data-composer-dictate]")).getBoundingClientRect();
			assert.ok(stop.right <= box.right + 1, `Stop right (${stop.right}) stays within composer (${box.right})`);
			assert.ok(steer.right <= stop.left + 1, "Steer stays left of Stop");
			assert.ok(queue.right <= steer.left + 1, "Queue stays left of Steer");
			assert.ok(dictate.right <= box.right + 1, "Dictate stays within composer");
		} finally {
			if (hadStandard) Reflect.set(window, "SpeechRecognition", origStandard);
			else Reflect.deleteProperty(window, "SpeechRecognition");
		}
	});
});
