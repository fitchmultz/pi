// The main agent can stop quietly after replying, or on an automated wake that needs no visible reply.
import { type Context, ResetEntry, SilentTurnEntry } from "@earendil-works/pi-roam/v1";
import {
	type ConversationId,
	type Cursor,
	createStaySilentTool,
	defineExtension,
	type EntryId,
	type Extension,
	type Harness,
	LiveDoc,
	type StaySilentDecision,
	type SubmissionId,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";
import { inputAuthor } from "./contract.ts";
import { installedTool } from "./installed-tool.ts";
import { harnessPlugin } from "./plugin.ts";

/** The built-in model-only tool, offered in top-level conversations. */
export function staySilent(durable: Harness): Extension {
	const tool = createStaySilentTool((api, context) => decide(durable, api, context));
	return defineExtension({
		name: harnessPlugin.id("stay-silent"),
		tools: [installedTool({ ...tool, direct: true, scope: "main" })],
	});
}

async function visibleReply(
	tx: Tx,
	conversationId: ConversationId,
	first: EntryId,
	after: EntryId | undefined,
): Promise<EntryId | undefined> {
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanEntries({ conversationId, minEntryId: first, order: "descending" }, 32, cursor);
		for (const entry of page.items) {
			const message = entry.model?.[0];
			if (entry.id === after || ResetEntry.is(entry) || SilentTurnEntry.is(entry)) {
				return;
			}
			if (message?.role === "user") {
				const author = inputAuthor(entry);
				// Automated input steered into the current run does not erase a reply to the person.
				if (author === undefined || author.kind === "person") {
					return;
				}
			} else if (message?.role === "assistant") {
				if (message.stopReason !== "toolUse") {
					return;
				}
				if (message.content.some((part) => part.type === "text" && part.text.trim() !== "")) {
					return entry.id;
				}
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
}

type Trigger = "completion" | "wake" | "none";
type Turn = { kind: "answered"; reply: EntryId } | { kind: "person" | Trigger };

async function classifyInputs(
	tx: Tx,
	inputs: readonly SubmissionId[],
): Promise<{ latestDirectEntry: EntryId | undefined; trigger: Trigger }> {
	let latestDirectEntry: EntryId | undefined;
	let trigger: Trigger = "none";
	for (const input of inputs) {
		const submission = await tx.submission(input);
		if (submission?.type !== "input" || submission.status !== "placed") {
			continue;
		}
		const author = inputAuthor(await tx.entry(submission.entry));
		if (author === undefined || author.kind === "person") {
			if (latestDirectEntry === undefined || submission.entry > latestDirectEntry) {
				latestDirectEntry = submission.entry;
			}
		} else if (author.kind === "subagent") {
			trigger = "completion";
		} else if (trigger === "none") {
			trigger = "wake";
		}
	}
	return { latestDirectEntry, trigger };
}

async function decide(durable: Harness, api: ToolExecutionApi, context: Context): Promise<StaySilentDecision> {
	const turn = await api.commit(async (tx): Promise<Turn> => {
		const { run } = await tx.doc(LiveDoc, api.conversationId);
		const { latestDirectEntry, trigger } = await classifyInputs(tx, run?.inputs ?? []);
		const first = latestDirectEntry ?? run?.first;
		const reply =
			first === undefined ? undefined : await visibleReply(tx, api.conversationId, first, latestDirectEntry);
		if (reply !== undefined) {
			return { kind: "answered", reply };
		}
		return { kind: latestDirectEntry === undefined ? trigger : "person" };
	}, context);
	if (turn.kind === "answered") {
		return { kind: "accept", reply: turn.reply };
	}
	if (turn.kind === "wake") {
		return { kind: "accept" };
	}
	if (turn.kind === "person") {
		return {
			kind: "refuse",
			reason: "Cannot stay silent: this turn includes a direct user message that requires a visible reply.",
		};
	}

	const { tasks } = await durable.inspect(context);
	const active = tasks.some(
		({ record, state }) =>
			record.background &&
			record.conversationId === api.conversationId &&
			!record.abortRequested &&
			state.kind !== "blocked",
	);
	if (active) {
		return { kind: "accept" };
	}
	return {
		kind: "refuse",
		reason:
			turn.kind === "completion"
				? "Cannot stay silent: all background work has finished; report the outcome to the user."
				: "Cannot stay silent: there is no active background work to wait for.",
	};
}
