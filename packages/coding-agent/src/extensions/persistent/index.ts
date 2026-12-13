import { setTimeout as sleep } from "node:timers/promises";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ExtensionContext, ExtensionFactory, ToolDefinition } from "../../core/extensions/types.ts";
import { isStdoutTakenOver, writeRawStdout } from "../../core/output-guard.ts";
import type { ReadonlySessionManager, SessionManager } from "../../core/session-manager.ts";

const budgetEntry = "pi.persistent-budget";
const day = 86_400_000;

const schema = Type.Object({
	action: StringEnum(["curr_time", "sleep"] as const),
	seconds: Type.Optional(Type.Number({ minimum: 0, maximum: 3600 })),
});

export const persistentClock: ToolDefinition<typeof schema> = {
	name: "clock",
	label: "Clock",
	description: "Read UTC time or sleep for up to 3600 seconds. Sleep requires seconds.",
	parameters: schema,
	exposure: "hidden",
	async execute(_id, params, signal) {
		if (params.action === "sleep") {
			if (params.seconds === undefined) throw new Error("sleep requires seconds");
			await sleep(params.seconds * 1000, undefined, { signal });
		}
		return { content: [{ type: "text", text: new Date().toISOString() }], details: {} };
	},
};

export function renewPersistentBudget(manager: SessionManager): void {
	manager.appendCustomEntry(budgetEntry, Date.now());
}

function lastRefresh(manager: ReadonlySessionManager): number | undefined {
	const entry = manager
		.getBranch({ images: "defer" })
		.findLast((item) => item.type === "custom" && item.customType === budgetEntry);
	return entry?.type === "custom" && typeof entry.data === "number" ? entry.data : undefined;
}

export function refreshPersistentPrompt(
	sections: Record<string, string>,
	manager: ReadonlySessionManager,
	append: (type: string, data: number) => void,
): void {
	const now = Date.now();
	let start = lastRefresh(manager);
	if (start === undefined || now - start >= day / 2) {
		start = now;
		append(budgetEntry, now);
	}
	sections.persistent_mode = `Persistent mode: rolling 24h budget, refreshed every 12h. Deadline: ${new Date(start + day).toISOString()}.
Question assumptions, test alternative approaches and verify thoroughly before answering. Respect user stop conditions; finish when done.
Use background_command for long local builds or monitors; completion wakes this session. Use clock (curr_time or sleep) for time checks and external polling.
<current_time_reminder>${new Date(start).toISOString()} at last refresh</current_time_reminder>`;
}

function status(ctx: ExtensionContext): string {
	const protocol = ctx.persistentProtocol;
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
		if (start !== undefined) deadline = new Date(start + day).toISOString();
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
	pi.registerTool(persistentClock);
	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.persistent && ctx.persistentProtocol === "codex")
			refreshPersistentPrompt(event.systemPromptOptions.sections, ctx.sessionManager, (type, data) =>
				pi.appendEntry(type, data),
			);
	});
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
						ctx.queuePersistentDeadlineRenewal();
						return notify("Persistent deadline renewal queued");
					case "on":
					case "off":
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

export const persistentBuiltin = { name: "persistent", factory: persistentExtension, builtin: true } as const;

export default persistentExtension;
