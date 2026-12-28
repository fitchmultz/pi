// Single source of truth for how `ToolDefinition.callers` and effective `ToolExposure` decide who may call a tool.

import type { ToolDefinition, ToolExposure } from "./extensions/types.ts";

/** Whether the model may declare or activate a tool with these `callers` and effective `exposure`. */
export function allowsModelCaller(callers: ToolDefinition["callers"], exposure: ToolExposure = "direct"): boolean {
	return exposure !== "hidden" && (callers === undefined || callers.includes("model"));
}

/** Whether other tools may call a tool through `ctx.executeTool()` given its `callers`, effective `exposure`, and active state. */
export function allowsToolCaller(
	callers: ToolDefinition["callers"],
	exposure: ToolExposure,
	isActive: boolean,
): boolean {
	if (exposure === "hidden" || exposure === "model-only") {
		return false;
	}
	if (callers !== undefined) {
		return callers.includes("tools");
	}
	return exposure === "codemode" || exposure === "deferred" || isActive;
}
