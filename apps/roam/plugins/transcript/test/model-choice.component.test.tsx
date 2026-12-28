// The model choice's picks (`model-choice.ts`, `useModelChoice`, its calls through `useAction`'s `overlap`) in a
// page: a second pick while the first one's call is still out goes at once, and the latest pick shows. What a pick
// shows over the saved choice: `model-choice.test.ts`; the picker in the page: `composer.test.ts`.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { ChordError, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { ModelRefused, type ShownModelChoice, useModelChoice } from "../model-choice.ts";

const provider = ids.thing("anthropic", ModelProvider);
const SAVED: ModelChoice = { provider, model: ids.model("haiku"), thinking: "off" };
const FIRST: ModelChoice = { provider, model: ids.model("sonnet"), thinking: "off" };
const SECOND: ModelChoice = { provider, model: ids.model("opus"), thinking: "off" };

/** The hook's answer as the latest render gave it. */
let shown: ShownModelChoice | undefined;

/** The picks the setter got, in order, each answered by the test. */
const picks: { readonly choice: ModelChoice; readonly take: () => void }[] = [];

/** A pick's write the test settles to take or refuse it. */
type Write = { readonly choice: ModelChoice; readonly settle: (error?: Error) => void };

let accepted: ShownModelChoice | undefined;
let writes: Write[] = [];

/** Shows the saved choice with the picks' setter. */
function Picker() {
	shown = useModelChoice(
		SAVED,
		(choice) =>
			new Promise((resolve) => {
				picks.push({ choice, take: () => resolve(null) });
			}),
		undefined,
	);
	return null;
}

/** Shows `saved` with a setter whose writes the test settles. */
function AcceptedPicker({ saved }: { readonly saved: ModelChoice | null | undefined }) {
	accepted = useModelChoice(
		saved,
		(choice) =>
			new Promise((resolve, reject) => {
				writes.push({
					choice,
					settle: (error) => (error === undefined ? resolve(null) : reject(error)),
				});
			}),
		undefined,
	);
	return null;
}

describe("the model choice's picks", () => {
	let page: ComponentPage;

	beforeEach(async () => {
		page = await componentPage({ builtIns: [] });
	});

	// ERNDL-1793: picks overlap (`overlap`), never busy: the latest wins, as before.
	it("takes a second pick while the first is out: both go, in order, and the latest shows", async () => {
		page.render(<Picker />);
		await waitFor(() => assert.ok(shown !== undefined));
		shown!.choose(FIRST);
		await waitFor(() => assert.equal(picks.length, 1));
		shown!.choose(SECOND);
		await waitFor(() => assert.equal(picks.length, 2, "the second pick went with the first still out"));
		assert.deepEqual(
			picks.map(({ choice }) => choice.model),
			["sonnet", "opus"],
		);
		await waitFor(() => assert.equal(shown!.chosen?.model, "opus", "the latest pick shows"));
		for (const pick of picks) pick.take();
		assert.equal(shown!.notice, undefined, "no refusal");
		assert.deepEqual(page.errors, []);
	});

	it("keeps a taken pick's guard when a later pick is refused, until a send confirms it", async () => {
		writes = [];
		page.render(<AcceptedPicker saved={SAVED} />);
		await waitFor(() => assert.ok(accepted !== undefined));
		accepted!.choose(FIRST);
		await waitFor(() => assert.equal(writes.length, 1));
		writes[0]!.settle();
		page.render(<AcceptedPicker saved={FIRST} />);
		await waitFor(() => assert.equal(accepted!.chosen?.model, FIRST.model));
		accepted!.choose(SECOND);
		await waitFor(() => assert.equal(writes.length, 2));
		writes[1]!.settle(new Error("not allowed"));
		await waitFor(() => assert.match(accepted!.notice?.text ?? "", /not allowed/));
		assert.equal(accepted!.chosen?.model, FIRST.model, "the refused pick came back to the taken one");
		const guard = accepted!.afterPick;
		assert.ok(guard !== undefined, "the taken pick still has its guard");
		const sent: ModelChoice[] = [];
		await guard((model) => {
			sent.push(model);
			return Promise.resolve();
		}, context);
		assert.deepEqual(sent, [FIRST], "the send names the taken pick");
		await waitFor(() => assert.equal(accepted!.afterPick, undefined, "a confirmed pick needs no guard"));
		assert.deepEqual(page.errors, []);
	});

	it("keeps a taken pick's guard while the saved row catches up after a refusal", async () => {
		writes = [];
		page.render(<AcceptedPicker saved={SAVED} />);
		await waitFor(() => assert.ok(accepted !== undefined));
		accepted!.choose(FIRST);
		await waitFor(() => assert.equal(writes.length, 1));
		writes[0]!.settle();
		await waitFor(() => assert.equal(accepted!.chosen?.model, FIRST.model));
		// The server took FIRST, but its row has not reached this page when the next pick is refused.
		accepted!.choose(SECOND);
		await waitFor(() => assert.equal(writes.length, 2));
		writes[1]!.settle(new Error("not allowed"));
		await waitFor(() => assert.match(accepted!.notice?.text ?? "", /not allowed/));
		assert.equal(accepted!.chosen?.model, SAVED.model);
		page.render(<AcceptedPicker saved={FIRST} />);
		await waitFor(() => assert.equal(accepted!.chosen?.model, FIRST.model));
		assert.ok(accepted!.afterPick !== undefined, "the taken pick's guard survives until its row arrives");
		assert.deepEqual(page.errors, []);
	});

	it("keeps the setter's transport error as the cause of a pick refused while a send waits for it", async () => {
		writes = [];
		page.render(<AcceptedPicker saved={SAVED} />);
		await waitFor(() => assert.ok(accepted !== undefined));
		accepted!.choose(FIRST);
		await waitFor(() => assert.equal(writes.length, 1));
		await waitFor(() => assert.ok(accepted!.afterPick !== undefined));
		const guard = accepted!.afterPick;
		assert.ok(guard);
		const cause = new ChordError({ code: "unavailable", message: "the link closed" });
		let refused: unknown;
		const waiting = guard(async () => {}, context).catch((error: unknown) => {
			refused = error;
		});
		writes[0]!.settle(cause);
		await waiting;
		assert.ok(refused instanceof ModelRefused, "the waiting send gets a model refusal");
		assert.equal(refused.cause, cause, "its cause is the original transport error");
		assert.deepEqual(page.errors, []);
	});
});
