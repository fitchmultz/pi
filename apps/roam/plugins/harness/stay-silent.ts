// The main agent can stop quietly after replying, or on an automated wake that needs no visible reply.
import type { Context } from "@earendil-works/pi-roam/v1";
import {
	type ConversationId,
	type Cursor,
	createStaySilentTool,
	defineExtension,
	type EntryId,
	type Extension,
	type Harness,
	LiveDoc,
	type SubmissionId,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";
import { inputAuthor } from "./contract.ts";
import { installedTool } from "./installed-tool.ts";
import { harnessPlugin } from "./plugin.ts";

/** The built-in model-only tool, offered in top-level conversations. */
export function staySilent(durable: Harness): Extension {
	const tool = createStaySilentTool((api, context) => refusal(durable, api, context));
	return defineExtension({
		name: harnessPlugin.id("stay-silent"),
		tools: [installedTool({ ...tool, direct: true, scope: "main" })],
	});
}

async function hasVisibleReply(
	tx: Tx,
	conversationId: ConversationId,
	first: EntryId,
	after: EntryId | undefined,
): Promise<boolean> {
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanEntries({ conversationId, minEntryId: first }, 32, cursor);
		for (const entry of page.items) {
			const message = entry.model?.[0];
			if (
				(after === undefined || entry.id > after) &&
				message?.role === "assistant" &&
				(message.stopReason === "stop" || message.stopReason === "toolUse") &&
				message.content.some((part) => part.type === "text" && part.text.trim() !== "")
			) {
				return true;
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return false;
}

type Trigger = "completion" | "wake" | "none";
type Turn = "answered" | "person" | Trigger;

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

async function refusal(durable: Harness, api: ToolExecutionApi, context: Context): Promise<string | undefined> {
	const turn = await api.commit(async (tx): Promise<Turn> => {
		const { run } = await tx.doc(LiveDoc, api.conversationId);
		const { latestDirectEntry, trigger } = await classifyInputs(tx, run?.inputs ?? []);
		const first = latestDirectEntry ?? run?.first;
		if (first !== undefined && (await hasVisibleReply(tx, api.conversationId, first, latestDirectEntry))) {
			return "answered";
		}
		return latestDirectEntry === undefined ? trigger : "person";
	}, context);
	if (turn === "answered" || turn === "wake") {
		return;
	}
	if (turn === "person") {
		return "Cannot stay silent: this turn includes a direct user message that requires a visible reply.";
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
		return;
	}
	if (turn === "completion") {
		return "Cannot stay silent: all background work has finished; report the outcome to the user.";
	}
	return "Cannot stay silent: there is no active background work to wait for.";
}
