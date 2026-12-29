import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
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
function toolResultsBefore(branch: readonly SessionEntry[], last: number): { previous: number; settled: boolean } {
	const results = new Set<string>();
	let silent = false;
	let failed = false;
	let index = last;
	for (; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type === "message" && entry.message.role === "toolResult") {
			results.add(entry.message.toolCallId);
			silent ||= entry.message.toolName === STAY_SILENT_TOOL_NAME && !entry.message.isError;
			failed ||= entry.message.isError;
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
	return { previous: index, settled };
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
		case "agent-completion":
		case "background-command-complete":
		case "codemode-background":
			turn.completion = true;
			break;
		default:
			turn.wake = true;
	}
}

function readTurn(ctx: ExtensionContext, callId: string): TurnInputs | undefined {
	const turn: TurnInputs = {
		direct: false,
		completion: false,
		wake: false,
	};
	for (const entry of currentTurn(ctx.sessionManager.getBranch({ images: "defer" }), callId)) {
		if (entry.type === "custom_message") {
			markCustomInput(turn, entry);
			continue;
		}
		const { message } = entry;
		if (message.role === "user") {
			turn.direct = true;
		} else if (message.role === "assistant" && (message.stopReason === "stop" || message.stopReason === "toolUse")) {
			if (!turn.direct && visibleAssistantText(message) !== "") {
				return;
			}
		}
	}
	return turn;
}

async function refusal(ctx: ExtensionContext, callId: string): Promise<string | undefined> {
	const turn = readTurn(ctx, callId);
	if (turn === undefined) {
		return;
	}
	if (turn.direct) {
		return "Cannot stay silent: this turn includes a direct user message that requires a visible reply.";
	}
	if (turn.wake && !turn.completion) {
		return;
	}

	const work = (await ctx.getBackgroundWork?.()) ?? [];
	const active = work.length > 0;
	if (turn.completion && !active) {
		return "Cannot stay silent: all background work has finished; report the outcome to the user.";
	}
	if (!active) {
		return "Cannot stay silent: there is no active background work to wait for.";
	}
}
