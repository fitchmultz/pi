import { setTimeout as sleep } from "node:timers/promises";
import {
	OPENAI_PERSISTENT_BUDGET_MS,
	OPENAI_PERSISTENT_DEADLINE,
	OPENAI_PERSISTENT_REFRESH_MS,
	StringEnum,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentSession } from "../../core/agent-session.ts";
import type { ExtensionContext, ExtensionFactory, ToolDefinition } from "../../core/extensions/types.ts";
import { isStdoutTakenOver, writeRawStdout } from "../../core/output-guard.ts";
import type { ReadonlySessionManager, SessionManager } from "../../core/session-manager.ts";
import { getDeclaredPromptTools, type NormalizedBuildSystemPromptOptions } from "../../core/system-prompt.ts";

const budgetEntry = "pi.persistent-budget";
const maxSleepSeconds = OPENAI_PERSISTENT_REFRESH_MS / 1000;
export const CHECK_SLEEP_WAKE_EVENT = "pi:clock-sleep-check-wake";
export const WAKE_SLEEP_EVENT = "pi:clock-sleep-wake";

const schema = Type.Object({
	action: StringEnum(["curr_time", "sleep"] as const),
	seconds: Type.Optional(Type.Number({ minimum: 0, maximum: maxSleepSeconds })),
});

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readWakeReason(data: unknown, sessionId: string): string | undefined {
	if (!isRecord(data)) {
		return "new input queued";
	}
	const payloadSessionId = typeof data.sessionId === "string" ? data.sessionId : undefined;
	if (payloadSessionId !== undefined && payloadSessionId !== "" && payloadSessionId !== sessionId) {
		return undefined;
	}
	const reason = typeof data.reason === "string" ? data.reason : undefined;
	return reason !== undefined && reason !== "" ? reason : "new input queued";
}

function formatWakeNotice(reason: string | undefined): string {
	return ` (woke early: ${reason ?? "new input queued"})`;
}

function resolveSleepSignal(signal: AbortSignal | undefined, steering: AbortSignal, wake: AbortSignal): AbortSignal {
	return signal ? AbortSignal.any([signal, steering, wake]) : AbortSignal.any([steering, wake]);
}

function checkInitialWake(
	eventBus: ReturnType<NonNullable<AgentSession["resourceLoader"]["getEventBus"]>> | undefined,
	sessionId: string,
	wake: AbortController,
): string | undefined {
	const probe: { sessionId: string; reason?: string } = { sessionId };
	eventBus?.emit(CHECK_SLEEP_WAKE_EVENT, probe);
	if (probe.reason !== undefined && probe.reason !== "") {
		wake.abort();
		return probe.reason;
	}
	return undefined;
}

function subscribeWakeEvent(
	eventBus: ReturnType<NonNullable<AgentSession["resourceLoader"]["getEventBus"]>> | undefined,
	sessionId: string,
	wake: AbortController,
	onReason: (reason: string) => void,
): (() => void) | undefined {
	if (wake.signal.aborted) {
		return undefined;
	}
	return eventBus?.on(WAKE_SLEEP_EVENT, (data) => {
		const reason = readWakeReason(data, sessionId);
		if (reason === undefined) {
			return;
		}
		onReason(reason);
		wake.abort();
	});
}

async function waitForSleepOrWake(
	seconds: number,
	signal: AbortSignal | undefined,
	steering: AbortSignal,
	wake: AbortSignal,
	getWakeReason: () => string | undefined,
): Promise<string> {
	try {
		if (!wake.aborted) {
			await sleep(seconds * 1000, undefined, { signal: resolveSleepSignal(signal, steering, wake) });
		}
		return wake.aborted ? formatWakeNotice(getWakeReason()) : "";
	} catch (error) {
		if (signal?.aborted === true || (!steering.aborted && !wake.aborted)) {
			throw error;
		}
		return formatWakeNotice(wake.aborted ? getWakeReason() : undefined);
	}
}

async function sleepWithWake(session: AgentSession, seconds: number, signal: AbortSignal | undefined): Promise<string> {
	signal?.throwIfAborted();
	const steering = session.agent.steeringSignal;
	const eventBus = session.resourceLoader.getEventBus?.();
	const sessionId = session.sessionId;
	const wake = new AbortController();
	let wakeReason = checkInitialWake(eventBus, sessionId, wake);
	const offWake = subscribeWakeEvent(eventBus, sessionId, wake, (reason) => {
		wakeReason = reason;
	});
	try {
		return await waitForSleepOrWake(seconds, signal, steering, wake.signal, () => wakeReason);
	} finally {
		offWake?.();
	}
}

/** The clock belongs to the session, including SDK hosts that don't load CLI commands. */
export function createPersistentClock(session: AgentSession): ToolDefinition<typeof schema> {
	return {
		name: "clock",
		label: "Clock",
		description: `Read UTC time or sleep for up to ${maxSleepSeconds} seconds. Sleep requires seconds.`,
		parameters: schema,
		get exposure(): "direct" | "hidden" {
			return session.persistent && session.persistentProtocol === "codex" ? "direct" : "hidden";
		},
		async execute(_id, params, signal) {
			let notice = "";
			if (params.action === "sleep") {
				if (params.seconds === undefined) {
					throw new Error("sleep requires seconds");
				}
				notice = await sleepWithWake(session, params.seconds, signal);
			}
			return { content: [{ type: "text", text: new Date().toISOString() + notice }], details: {} };
		},
	};
}

export function renewPersistentBudget(manager: SessionManager): void {
	manager.appendCustomEntry(budgetEntry, Date.now());
}

function lastRefresh(manager: ReadonlySessionManager): number | undefined {
	const entry = manager
		.getBranch({ images: "defer" })
		.findLast((item) => item.type === "custom" && item.customType === budgetEntry);
	if (entry?.type !== "custom" || typeof entry.data !== "number" || !Number.isFinite(entry.data)) {
		return undefined;
	}
	return Number.isNaN(new Date(entry.data).getTime()) ? undefined : entry.data;
}

export function refreshPersistentPrompt(options: NormalizedBuildSystemPromptOptions, session: AgentSession): void {
	const { sections } = options;
	if (!session.persistent || session.persistentProtocol !== "codex") {
		delete sections.persistent_mode;
		return;
	}
	const tools = getDeclaredPromptTools(options);
	const manager = session.sessionManager;
	const now = Date.now();
	let start = lastRefresh(manager);
	if (start === undefined || now - start >= OPENAI_PERSISTENT_REFRESH_MS) {
		start = now;
		manager.appendCustomEntry(budgetEntry, now);
	}
	const guidance = [
		`Persistent mode: rolling ${OPENAI_PERSISTENT_DEADLINE} budget, refreshed every ${OPENAI_PERSISTENT_REFRESH_MS / 3_600_000}h. Deadline: ${new Date(start + OPENAI_PERSISTENT_BUDGET_MS).toISOString()}.`,
		"Question assumptions, test alternative approaches and verify thoroughly before answering. Respect user stop conditions; finish when done.",
	];
	if (tools.includes("background_command")) {
		guidance.push("Use background_command for long local builds or monitors; completion wakes this session.");
	}
	if (tools.includes("clock")) {
		guidance.push("Use clock (curr_time or sleep) for time checks and external polling.");
	}
	guidance.push(`<current_time_reminder>${new Date(start).toISOString()} at last refresh</current_time_reminder>`);
	sections.persistent_mode = guidance.join("\n");
}

function resolveDeadline(ctx: ExtensionContext, protocol: "codex" | "responses"): string | undefined {
	if (protocol === "codex") {
		const start = lastRefresh(ctx.sessionManager);
		return start !== undefined ? new Date(start + OPENAI_PERSISTENT_BUDGET_MS).toISOString() : undefined;
	}
	let deadline: string | undefined;
	for (const message of ctx.sessionManager.buildSessionProjection().messages) {
		if (
			message.role === "assistant" &&
			message.provider === ctx.model?.provider &&
			message.model === ctx.model.id &&
			message.persistentDeadline
		) {
			deadline = message.persistentDeadline.deadline;
		}
	}
	return deadline;
}

function status(ctx: ExtensionContext): string {
	const persistent = ctx.persistent === true;
	const protocol = ctx.persistentProtocol ?? "responses";
	const activation = ctx.sessionManager
		.getBranch({ images: "defer" })
		.findLast((entry) => entry.type === "custom" && entry.customType === "pi.persistent");
	const elapsed =
		persistent && activation !== undefined
			? Math.max(0, Math.floor((Date.now() - Date.parse(activation.timestamp)) / 1000))
			: 0;
	const deadline = persistent ? resolveDeadline(ctx, protocol) : undefined;
	const fallbackDeadline = persistent ? "pending" : "none";
	return `Persistent mode: ${persistent ? "on" : "off"} (${protocol}); elapsed ${elapsed}s; UTC deadline: ${deadline ?? fallbackDeadline}`;
}

const persistentExtension: ExtensionFactory = (pi) => {
	pi.registerCommand("persistent", {
		description: "Toggle per-session persistent mode on supported models: on, off, status, or renew",
		getArgumentCompletions: (prefix) =>
			["on", "off", "status", "renew"]
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const defaultAction = ctx.persistent === true ? "off" : "on";
			const action = trimmed !== "" ? trimmed : defaultAction;
			const notify = (message: string, severity: "info" | "warning" = "info") => {
				if (ctx.hasUI) {
					ctx.ui.notify(message, severity);
				} else if (severity === "warning" || ctx.mode === "json") {
					console.error(message);
				} else if (isStdoutTakenOver()) {
					writeRawStdout(`${message}\n`);
				} else {
					console.log(message);
				}
			};
			try {
				switch (action) {
					case "status": {
						notify(status(ctx));
						return;
					}
					case "renew":
						if (!ctx.queuePersistentDeadlineRenewal) {
							throw new Error("Persistent mode unavailable");
						}
						ctx.queuePersistentDeadlineRenewal();
						{
							notify("Persistent deadline renewal queued");
							return;
						}
					case "on":
					case "off":
						if (!ctx.setPersistent) {
							throw new Error("Persistent mode unavailable");
						}
						ctx.setPersistent(action === "on");
						{
							notify(
								ctx.persistent === true ? "Persistent mode: on (this session only)" : "Persistent mode: off",
							);
							return;
						}
					default:
						notify("Usage: /persistent [on|off|status|renew]", "warning");
				}
			} catch (error) {
				notify(error instanceof Error ? error.message : String(error), "warning");
			}
		},
	});
};

export default persistentExtension;
