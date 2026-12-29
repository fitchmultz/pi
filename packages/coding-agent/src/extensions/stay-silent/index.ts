import type { AgentToolCall, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { BackgroundWork } from "../../core/background-work.ts";
import { defineTool, type ExtensionContext, type ExtensionFactory } from "../../core/extensions/types.ts";
import { visibleAssistantText } from "../../core/messages.ts";
import type { CustomMessageEntry, SessionEntry, SessionMessageEntry } from "../../core/session-manager.ts";
import { STAY_SILENT_TOOL_NAME } from "../../core/tool-presentation.ts";

const passiveMessages = new Set([
	"intercom-siblings",
	"intercom-project-leads",
	"fitch-kit-local-date",
	"pi-session-name",
	"change-working-dir:context",
	"pi.scoped-instructions",
	"restart-failure",
]);

const accepted: AgentToolResult<undefined> = {
	content: [{ type: "text", text: "Silent turn accepted." }],
	details: undefined,
	silent: true,
};

function eligible(ctx: ExtensionContext): boolean {
	return (
		ctx.mode === "tui" &&
		ctx.model?.provider !== "cursor" &&
		(process.env.PI_INTERCOM_ROOT_SESSION_ID ?? "") === "" &&
		(process.env.PI_INTERCOM_PARENT_SESSION_ID ?? "") === ""
	);
}

const staySilentExtension: ExtensionFactory = (pi) => {
	const tool = defineTool({
		name: STAY_SILENT_TOOL_NAME,
		label: "Stay silent",
		description:
			"End this turn without a follow-up once all sibling tools succeed. Reply visibly first on a direct user turn. " +
			"On automated wakes, call alone when waiting on background work or batch with fire-and-forget actions " +
			"(delegate, agent_runs continue/handled, background_command start, notes, codemode); if any sibling errors, " +
			"Pi continues the turn automatically. Never batch with read or inspect tools whose output you need to see.",
		parameters: Type.Object({}),
		executionMode: "after-batch",
		callers: ["model"],
		presentation: "hidden",
		async execute(callId, _args, _signal, _onUpdate, ctx): Promise<AgentToolResult<undefined>> {
			const reason = !eligible(ctx) ? "Cannot stay silent in this session." : await refusal(ctx, callId);
			return reason === undefined
				? accepted
				: {
						content: [{ type: "text", text: reason }],
						details: undefined,
						isError: true,
					};
		},
	});
	let exposure: "model-only" | "hidden" = "hidden";
	pi.registerTool({ ...tool, exposure });
	const reconcile = (_event: unknown, ctx: ExtensionContext) => {
		const next = eligible(ctx) ? "model-only" : "hidden";
		if (next === exposure) {
			return;
		}
		exposure = next;
		pi.registerTool({ ...tool, exposure });
	};
	pi.on("session_start", reconcile);
	pi.on("model_select", reconcile);
	pi.on("before_agent_start", reconcile);
};

export default staySilentExtension;

/** Only the unsettled portion of the journal can require a reply. */
function* currentTurn(
	branch: readonly SessionEntry[],
	callId: string,
): Generator<SessionMessageEntry | CustomMessageEntry> {
	let nextIsAssistant = false;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			return;
		}
		if (entry.type === "custom_message" && !passiveMessages.has(entry.customType)) {
			nextIsAssistant = false;
			yield entry;
		}
		if (entry.type !== "message") {
			continue;
		}
		const { message } = entry;
		if (message.role === "toolResult") {
			const group = toolResultsBefore(branch, index);
			if (group.settled && !nextIsAssistant) {
				return;
			}
			yield* group.runResults;
			index = group.previous + 1;
		} else if (message.role === "assistant") {
			if (message.stopReason === "stop" && !currentCall(message.content, callId)) {
				return;
			}
			nextIsAssistant = true;
			yield entry;
		} else if (message.role === "user") {
			nextIsAssistant = false;
			yield entry;
		}
	}
}

/** A receipt only marks a boundary if every sibling settled and none failed. */
function toolResultsBefore(
	branch: readonly SessionEntry[],
	last: number,
): { previous: number; settled: boolean; runResults: readonly SessionMessageEntry[] } {
	const results = new Set<string>();
	const runResults: SessionMessageEntry[] = [];
	let silent = false;
	let failed = false;
	let index = last;
	for (; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type === "message" && entry.message.role === "toolResult") {
			results.add(entry.message.toolCallId);
			silent ||= entry.message.toolName === STAY_SILENT_TOOL_NAME && !entry.message.isError;
			failed ||= entry.message.isError;
			if (entry.message.toolName === "agent_runs" && !entry.message.isError) {
				runResults.push(entry);
			}
		} else if (interruptsToolResults(entry)) {
			break;
		}
	}
	let settled = false;
	if (silent && !failed && index >= 0) {
		const entry = branch[index];
		settled =
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.content.every((part) => part.type !== "toolCall" || results.has(part.id));
	}
	return { previous: index, settled, runResults };
}

function interruptsToolResults(entry: SessionEntry): boolean {
	if (entry.type === "message") {
		return entry.message.role !== "system";
	}
	if (entry.type === "custom_message") {
		return !passiveMessages.has(entry.customType);
	}
	return entry.type === "compaction" || entry.type === "branch_summary";
}

function currentCall(content: AssistantMessage["content"], callId: string): boolean {
	return content.some((part) => part.type === "toolCall" && part.id === callId);
}

type TurnInputs = {
	direct: boolean;
	completion: boolean;
	wake: boolean;
	escalation: boolean;
	escalationRuns: Set<string>;
};

function markCustomInput(turn: TurnInputs, entry: CustomMessageEntry): void {
	const details: unknown = entry.details;
	switch (entry.customType) {
		case "fitch-kit-question-reply":
		case "subagent-human-message":
			turn.direct = true;
			break;
		case "restart-continuation":
			if (details !== null && typeof details === "object" && "source" in details && details.source === "user") {
				turn.direct = true;
			} else {
				turn.wake = true;
			}
			break;
		case "agent-escalation":
			turn.escalation = true;
			if (
				details !== null &&
				typeof details === "object" &&
				"id" in details &&
				typeof details.id === "string" &&
				details.id !== ""
			) {
				turn.escalationRuns.add(details.id.toLowerCase());
			}
			break;
		case "agent-completion":
		case "background-command-complete":
		case "codemode-background":
			turn.completion = true;
			break;
		default:
			turn.wake = true;
	}
}

function readTurn(
	ctx: ExtensionContext,
	callId: string,
): (TurnInputs & { calls: readonly AgentToolCall[] }) | undefined {
	const turn: TurnInputs = {
		direct: false,
		completion: false,
		wake: false,
		escalation: false,
		escalationRuns: new Set(),
	};
	const calls: AgentToolCall[] = [];
	const settledRunCalls = new Set<string>();
	for (const entry of currentTurn(ctx.sessionManager.getBranch({ images: "defer" }), callId)) {
		if (entry.type === "custom_message") {
			markCustomInput(turn, entry);
			continue;
		}
		const { message } = entry;
		if (message.role === "user") {
			turn.direct = true;
		} else if (message.role === "toolResult") {
			settledRunCalls.add(message.toolCallId);
		} else if (message.role === "assistant" && (message.stopReason === "stop" || message.stopReason === "toolUse")) {
			if (!turn.direct && visibleAssistantText(message) !== "") {
				return;
			}
			const current = currentCall(message.content, callId);
			calls.push(
				...message.content.filter(
					(part): part is AgentToolCall =>
						part.type === "toolCall" && part.name === "agent_runs" && (current || settledRunCalls.has(part.id)),
				),
			);
		}
	}
	return { ...turn, calls };
}

async function refusal(ctx: ExtensionContext, callId: string): Promise<string | undefined> {
	const turn = readTurn(ctx, callId);
	if (turn === undefined) {
		return;
	}
	if (turn.direct) {
		return "Cannot stay silent: this turn includes a direct user message that requires a visible reply.";
	}
	if (turn.wake && !turn.escalation && !turn.completion) {
		return;
	}

	const work = (await ctx.getBackgroundWork?.()) ?? [];
	const active = work.some((item) => !item.paused);
	if (turn.escalation && hasUnresolvedPause(work, turn.calls, turn.escalationRuns)) {
		return "Cannot stay silent: a blocking escalation is still unresolved.";
	}
	if (turn.completion && !active) {
		return "Cannot stay silent: all background work has finished; report the outcome to the user.";
	}
	if (!turn.escalation && !active) {
		return "Cannot stay silent: there is no active background work to wait for.";
	}
}

function hasUnresolvedPause(
	work: readonly BackgroundWork[],
	calls: readonly AgentToolCall[],
	escalationRuns: ReadonlySet<string>,
): boolean {
	const paused = work.filter((item) => item.paused);
	if (paused.length === 0) {
		return false;
	}
	const workIds = new Set(work.map((item) => item.id.toLowerCase()));
	const runIds = new Set(workIds);
	const escalated = new Set<string>();
	for (const id of escalationRuns) {
		const match = matchingRun(id, workIds);
		if (match !== undefined) {
			escalated.add(match);
		} else {
			// An absent escalation can still make a stop prefix ambiguous.
			runIds.add(id);
		}
	}
	const stopped = new Set<string>();
	for (const call of calls) {
		const { action, id } = call.arguments;
		// Continue resolves synchronously and so removes `paused` before this query. Stop can still be in flight.
		if (call.name !== "agent_runs" || action !== "stop" || typeof id !== "string" || id === "") {
			continue;
		}
		const match = matchingRun(id.toLowerCase(), runIds);
		if (match !== undefined) {
			stopped.add(match);
		}
	}
	return paused.some((item) => {
		const id = item.id.toLowerCase();
		return (escalationRuns.size === 0 || escalated.has(id)) && !stopped.has(id);
	});
}

function matchingRun(id: string, runIds: ReadonlySet<string>): string | undefined {
	if (runIds.has(id)) {
		return id;
	}
	let match: string | undefined;
	for (const runId of runIds) {
		if (!runId.startsWith(id)) {
			continue;
		}
		if (match !== undefined) {
			return;
		}
		match = runId;
	}
	return match;
}
