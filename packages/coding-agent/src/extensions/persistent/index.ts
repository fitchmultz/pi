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
				if (params.seconds === undefined) throw new Error("sleep requires seconds");
				signal?.throwIfAborted();
				const steering = session.agent.steeringSignal;
				const eventBus = session.resourceLoader.getEventBus?.();
				const sessionId = session.sessionId;
				const wake = new AbortController();
				let wakeReason: string | undefined;
				const probe: { sessionId: string; reason?: string } = { sessionId };
				eventBus?.emit(CHECK_SLEEP_WAKE_EVENT, probe);
				if (probe.reason) {
					wakeReason = probe.reason;
					wake.abort();
				}
				const offWake = !wake.signal.aborted
					? eventBus?.on(WAKE_SLEEP_EVENT, (data) => {
							const payload = data as { sessionId?: string; reason?: string } | undefined;
							if (payload?.sessionId && payload.sessionId !== sessionId) return;
							wakeReason = payload?.reason || "new input queued";
							wake.abort();
						})
					: undefined;
				try {
					if (!wake.signal.aborted) {
						await sleep(params.seconds * 1000, undefined, {
							signal: signal
								? AbortSignal.any([signal, steering, wake.signal])
								: AbortSignal.any([steering, wake.signal]),
						});
					}
					if (wake.signal.aborted) {
						notice = ` (woke early: ${wakeReason ?? "new input queued"})`;
					}
				} catch (error) {
					if (signal?.aborted || (!steering.aborted && !wake.signal.aborted)) throw error;
					notice = ` (woke early: ${wake.signal.aborted ? (wakeReason ?? "new input queued") : "new input queued"})`;
				} finally {
					offWake?.();
				}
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
	return entry?.type === "custom" && typeof entry.data === "number" ? entry.data : undefined;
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
	if (tools.includes("background_command"))
		guidance.push("Use background_command for long local builds or monitors; completion wakes this session.");
	if (tools.includes("clock")) guidance.push("Use clock (curr_time or sleep) for time checks and external polling.");
	guidance.push(`<current_time_reminder>${new Date(start).toISOString()} at last refresh</current_time_reminder>`);
	sections.persistent_mode = guidance.join("\n");
}

function status(ctx: ExtensionContext): string {
	const protocol = ctx.persistentProtocol ?? "responses";
	const activation = ctx.sessionManager
		.getBranch({ images: "defer" })
		.findLast((entry) => entry.type === "custom" && entry.customType === "pi.persistent");
	const elapsed =
		ctx.persistent && activation
			? Math.max(0, Math.floor((Date.now() - Date.parse(activation.timestamp)) / 1000))
			: 0;
	let deadline: string | undefined;
	if (ctx.persistent && protocol === "codex") {
		const start = lastRefresh(ctx.sessionManager);
		if (start !== undefined) deadline = new Date(start + OPENAI_PERSISTENT_BUDGET_MS).toISOString();
	} else if (ctx.persistent) {
		for (const message of ctx.sessionManager.buildSessionProjection().messages) {
			if (
				message.role === "assistant" &&
				message.provider === ctx.model?.provider &&
				message.model === ctx.model.id &&
				message.persistentDeadline
			)
				deadline = message.persistentDeadline.deadline;
		}
	}
	return `Persistent mode: ${ctx.persistent ? "on" : "off"} (${protocol}); elapsed ${elapsed}s; UTC deadline: ${deadline ?? (ctx.persistent ? "pending" : "none")}`;
}

const persistentExtension: ExtensionFactory = (pi) => {
	pi.registerCommand("persistent", {
		description: "Toggle per-session persistent mode on supported models: on, off, status, or renew",
		getArgumentCompletions: (prefix) =>
			["on", "off", "status", "renew"]
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const action = args.trim() || (ctx.persistent ? "off" : "on");
			const notify = (message: string, severity: "info" | "warning" = "info") => {
				if (ctx.hasUI) ctx.ui.notify(message, severity);
				else if (severity === "warning" || ctx.mode === "json") console.error(message);
				else if (isStdoutTakenOver()) writeRawStdout(`${message}\n`);
				else console.log(message);
			};
			try {
				switch (action) {
					case "status":
						return notify(status(ctx));
					case "renew":
						if (!ctx.queuePersistentDeadlineRenewal) throw new Error("Persistent mode unavailable");
						ctx.queuePersistentDeadlineRenewal();
						return notify("Persistent deadline renewal queued");
					case "on":
					case "off":
						if (!ctx.setPersistent) throw new Error("Persistent mode unavailable");
						ctx.setPersistent(action === "on");
						return notify(ctx.persistent ? "Persistent mode: on (this session only)" : "Persistent mode: off");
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
