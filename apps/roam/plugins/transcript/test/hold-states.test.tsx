// The parts that hold a conversation's feed (`conversation-hold.ts`): a hold that failed says why, never
// "You can't read this conversation." nor "Press a run…". A hold denied by the server's route says the runner's
// own words. The session's composer: over a feed it may send to, the session's agent thing refused or failed says
// so where the composer goes (no composer drawn without a word); a reader without Send gets nothing there. The
// session's cost: its hold failed, the figure says "–" and its popover why, never a skeleton for good.

// roam-test: plugins test/plugins/transcript-probe test/plugins/transcript-answer

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type SessionId, sessionOf } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	AgentConversation,
	AgentKind,
	ConversationChoice,
	SessionSpend,
	SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import { useHeld, type ViewRoute } from "@earendil-works/pi-roam/v1/web";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { fireEvent, waitFor } from "@testing-library/dom";
import { useImperativeHandle } from "react";
import { written } from "../../../test/coding-page.tsx";
import { asAgent } from "../../../test/component-world.node.ts";
import { RefusedWorker } from "../../../test/plugins/transcript-probe/contract.ts";
import { BY, present, worldPage } from "../../../test/world-page.tsx";
import {
	type SessionComposerHandle,
	type SessionComposerProps,
	type StepsSpot,
	useSessionComposerRef,
} from "../contract.web.ts";
import { ConversationModels } from "../conversation-model.ts";
import { FRAMES } from "../live-store.ts";
import { SessionComposerView } from "../session-composer.tsx";
import { StepsView } from "../steps-view.tsx";
import { TranscriptView } from "../transcript-view.tsx";

const conversation = "1" as ConversationKey;

/** The steps view's route at a run of the conversation. */
const SPOT: ViewRoute<StepsSpot | undefined> = {
	value: { conversation, run: "c0" },
	inner: [],
	go: () => {},
	replace: () => {},
};

/** The session with its agent thing, the things plugin's `ErrorLine`, and the transcript's catalogs. */
async function sessionPage(as: "viewer" | "participant" | "outsider" = "participant") {
	return worldPage(
		{ as, builtIns: ["things", "transcript", "preferences"] },
		async ({ place, team, things, role }) => {
			const session = sessionOf(await place("Release notes", team, SessionWorkspace));
			if (as === "outsider") {
				// A role on the agent thing alone grants Send, but not the session's list the composer looks it up in.
				const agent = (await things.placesIn(session)).find((row) => row.kind === AgentKind.name)!;
				await role(session, "participant", { thing: agent.thing });
			}
			return { session };
		},
	);
}

/** The transcript's parts, as its page facet makes them. */
const transcriptParts = () => ({
	models: new ConversationModels(FRAMES),
	visits: new Map(),
});

describe("a conversation's hold that failed", () => {
	it("the transcript says why, not that the reader can't read it", async () => {
		const { page, session } = await sessionPage();
		page.calls.refuseHolds(AgentConversation, "The feed is down.");
		const parts = transcriptParts();
		page.render(<TranscriptView session={session} conversation={conversation} parts={parts} />);
		await waitFor(() =>
			assert.equal(
				document.querySelector("[data-transcript-failed] [data-error-line]")?.textContent,
				"The feed is down.",
			),
		);
		assert.ok(document.querySelector("[data-transcript-denied]") === null, "no denied state");
	});

	it("the steps view says why, not to press a run", async () => {
		const { page, session } = await sessionPage();
		page.calls.refuseHolds(AgentConversation, "The feed is down.");
		const models = new ConversationModels(FRAMES);
		page.render(<StepsView session={session} conversation={conversation} route={SPOT} models={models} />);
		await waitFor(() =>
			assert.equal(
				document.querySelector("[data-transcript-failed] [data-error-line]")?.textContent,
				"The feed is down.",
			),
		);
		assert.ok(!document.body.textContent?.includes("Press a run"));
	});
});

// fix2-transcript (transcript-b P4, A2): an unavailable hold dropped the host's words for "You can't read this
// conversation.".
describe("a conversation's hold refused with words", () => {
	it("the transcript says the host's words", async () => {
		const { page, session } = await sessionPage();
		// Like plugins/runner when Pi has been updated. Refuse by the real route without replacing the worker binary.
		await page.host.get(RefusedWorker, { session }, context);
		page.render(<TranscriptView session={session} conversation={conversation} parts={transcriptParts()} />);
		await waitFor(() =>
			assert.equal(
				document.querySelector("[data-transcript-denied]")?.textContent,
				"Pi was updated while it was running. Restart Pi to use this session.",
			),
		);
	});
});

/** Marks the page `data-known` once the conversation's feed is held and the session's agent thing failed. */
function Known({ session }: { readonly session: SessionId }) {
	const fed = useHeld(AgentConversation, { session, conversation }, NO_READ);
	const agent = useSessionAgent(session, AGENT_READ);
	return fed.kind === "ready" &&
		fed.held.can.read !== undefined &&
		fed.held.can.send === undefined &&
		agent.kind === "failed" ? (
		<span data-known="" />
	) : null;
}

/** A hold reading no member. */
const NO_READ = [] as const;
const ARCHIVED_READ = ["archived"] as const;

/** The probe follows the agent thing's settings, model and main conversation. */
const AGENT_READ = ["settings", "model", "main"] as const;

// fix2-transcript (transcript-b P3): the session's agent thing refused or failed left no composer and no word.
describe("the session's composer: Send on the feed, the agent thing held", () => {
	it("says the agent thing's failure where it would go", async () => {
		const { page, session } = await sessionPage();
		page.calls.refuseHolds(AgentKind.contract, "The agents are down.");
		page.render(
			<SessionComposerView session={session} conversation={conversation} models={new ConversationModels(FRAMES)} />,
		);
		await waitFor(() =>
			assert.equal(document.querySelector("[data-error-line]")?.textContent, "The agents are down."),
		);
	});

	// The screens that draw it (the session's view, coding's frame) gate it too, but a host of `SessionComposer` that
	// doesn't (the probe page, a swapped one) leaves it to the composer.
	it("draws nothing for a reader without Send, not even the agent thing's failure", async () => {
		const { page, session } = await sessionPage("viewer");
		page.calls.refuseHolds(AgentKind.contract, "The agents are down.");
		page.render(
			<>
				<Known session={session} />
				<div data-composer-slot="">
					<SessionComposerView
						session={session}
						conversation={conversation}
						models={new ConversationModels(FRAMES)}
					/>
				</div>
			</>,
		);
		// The probe can see both answers before the composer commits its own render.
		await waitFor(() =>
			assert.ok(document.querySelector("[data-known]") !== null, "the feed held, the agent thing failed"),
		);
		await page.loaded();
		assert.ok(
			document.querySelector("[data-composer-slot]")?.childElementCount === 0,
			"nothing where the composer goes without Send",
		);
	});

	it("says it can't send where the agent thing is refused", async () => {
		const { page, session } = await sessionPage("outsider");
		page.render(
			<SessionComposerView session={session} conversation={conversation} models={new ConversationModels(FRAMES)} />,
		);
		await waitFor(() =>
			assert.equal(
				document.querySelector("[data-error-line]")?.textContent,
				"You can't send to this conversation here.",
			),
		);
	});

	it("a reader who can hold the archived agent without Archive attaches no composer handle or Retry", async () => {
		const { page, session } = await sessionPage();
		const writes = await written(page, session);
		const reviewer = await writes.branch({}, context);
		await asAgent(session, "addAgent", { conversation: reviewer, name: "reviewer" });
		await asAgent(session, "archiveAgent", { conversation: reviewer, archived: true });
		const agent = (await page.things.placesIn(session)).find((row) => row.kind === AgentKind.name)!;
		await page.things.setRole({
			workspace: session,
			thing: agent.thing,
			party: { kind: "person", person: page.person },
			role: "viewer",
			source: BY,
			by: BY,
		});
		page.render(<ComposerRetryProbe conversation={reviewer} session={session} />);
		await waitFor(() => {
			assert.equal(document.querySelector("[data-agent-hold]")?.getAttribute("data-agent-hold"), "ready-no-archive");
			assert.equal(document.querySelector("[data-choice]")?.getAttribute("data-choice"), "ready-archived");
		});
		assert.equal(document.querySelector("[data-retry-ready]")?.getAttribute("data-retry-ready"), "no");
		await page.user.click(await present("[data-retry-direct]"));
		await page.loaded();
		assert.equal(
			page.calls.log.filter(({ method }) => method === "continueRun").length,
			0,
			"no continuation without a restore",
		);
	});

	it("a replacement composer handle without Retry exposes no Retry callback", async () => {
		const { page } = await sessionPage();
		page.render(<LegacyComposerProbe />);
		await present("[data-legacy-composer]");
		assert.equal(document.querySelector("[data-retry-ready]")?.getAttribute("data-retry-ready"), "no");
		await page.user.click(await present("[data-retry-direct]"));
		await page.loaded();
	});

	it("with the archived agent's restore state pending, exposes no Retry and cannot continue", async () => {
		const { page, session } = await sessionPage();
		const writes = await written(page, session);
		const reviewer = await writes.branch({}, context);
		await asAgent(session, "addAgent", { conversation: reviewer, name: "reviewer" });
		await asAgent(session, "archiveAgent", { conversation: reviewer, archived: true });
		const agent = (await page.things.placesIn(session)).find((row) => row.kind === AgentKind.name)!;
		page.frames.gate(agent.thing);
		page.render(<ComposerRetryProbe conversation={reviewer} session={session} />);
		await waitFor(() => {
			assert.equal(document.querySelector("[data-send]")?.getAttribute("data-send"), "yes");
			assert.equal(document.querySelector("[data-agent-hold]")?.getAttribute("data-agent-hold"), "loading");
			assert.equal(document.querySelector("[data-choice]")?.getAttribute("data-choice"), "ready-archived");
		});
		assert.equal(document.querySelector("[data-retry-ready]")?.getAttribute("data-retry-ready"), "no");
		await page.user.click(await present("[data-retry-direct]"));
		assert.equal(
			page.calls.log.filter(({ method }) => method === "continueRun").length,
			0,
			"no continuation while restore is pending",
		);
		page.frames.release();
		await page.loaded();
		await waitFor(() => {
			assert.equal(document.querySelector("[data-agent-hold]")?.getAttribute("data-agent-hold"), "ready-archive");
			assert.equal(document.querySelector("[data-retry-ready]")?.getAttribute("data-retry-ready"), "yes");
		});
		await page.user.click(await present("[data-retry-direct]"));
		await waitFor(() =>
			assert.ok(
				page.calls.log.some(({ method }) => method === "archiveAgent"),
				"Retry restores the archived subagent first",
			),
		);
		await page.loaded();
	});
});

/** The built-in composer with a hook host: reports Retry availability and can call its ref's Retry directly. */
function ComposerRetryProbe({
	session,
	conversation,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
}) {
	const { ref, attach, retry } = useSessionComposerRef();
	const feed = useHeld(AgentConversation, { session, conversation }, NO_READ);
	const agent = useSessionAgent(session, NO_READ);
	const choice = useHeld(ConversationChoice, { session, conversation }, ARCHIVED_READ);
	const send = feed.kind === "ready" && feed.held.can.send !== undefined ? "yes" : feed.kind;
	const agentState =
		agent.kind === "ready"
			? agent.held.can.archive === undefined
				? "ready-no-archive"
				: "ready-archive"
			: agent.kind;
	const choiceState =
		choice.kind === "ready" ? (choice.held.data.archived ? "ready-archived" : "ready-live") : choice.kind;
	return (
		<>
			<output data-send={send} />
			<output data-agent-hold={agentState} />
			<output data-choice={choiceState} />
			<output data-retry-ready={retry === undefined ? "no" : "yes"} />
			<button data-retry-direct="" onClick={() => ref.current?.retry?.()} type="button">
				Retry
			</button>
			<SessionComposerView
				conversation={conversation}
				models={new ConversationModels(FRAMES)}
				ref={attach}
				session={session}
			/>
		</>
	);
}

/** A replacement composer handle with no Retry, attached through the shared hook. */
const LEGACY_HANDLE: SessionComposerHandle = {
	quote: () => undefined,
	insert: () => undefined,
	fill: () => undefined,
	pickModel: () => undefined,
};

function LegacyComposer({ ref }: Pick<SessionComposerProps, "ref">) {
	useImperativeHandle(ref, () => LEGACY_HANDLE, []);
	return <span data-legacy-composer="" />;
}

function LegacyComposerProbe() {
	const { attach, retry } = useSessionComposerRef();
	return (
		<>
			<output data-retry-ready={retry === undefined ? "no" : "yes"} />
			<button data-retry-direct="" onClick={() => retry?.()} type="button">
				Retry
			</button>
			<LegacyComposer ref={attach} />
		</>
	);
}

// Review: a refused or failed hold of the session's spend left the figure loading for good, its popover empty.
describe("the session's cost, its hold failed", () => {
	it('shows "–", and its popover says why under its title', async () => {
		const { page, session } = await sessionPage();
		page.calls.refuseHolds(SessionSpend, "The costs are down.");
		page.render(
			<SessionComposerView session={session} conversation={conversation} models={new ConversationModels(FRAMES)} />,
		);
		await waitFor(() =>
			assert.equal(document.querySelector('[data-figure="cost"] [data-figure-value]')?.textContent, "–"),
		);
		fireEvent.click(document.querySelector('[data-figure="cost"]')!);
		await waitFor(() =>
			assert.equal(
				document.querySelector('[data-figure-detail="cost"] [data-error-line]')?.textContent,
				"The costs are down.",
			),
		);
		assert.equal(document.querySelector('[data-figure-detail="cost"] h2')?.textContent, "Cost, this session");
	});
});
