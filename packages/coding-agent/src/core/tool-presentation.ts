import { STAY_SILENT_TOOL_NAME as DURABLE_STAY_SILENT_TOOL_NAME } from "@earendil-works/pi-durable/tools/stay-silent";
import type { ToolRenderers } from "./extensions/types.ts";

export const STAY_SILENT_TOOL_NAME: "stay_silent" = DURABLE_STAY_SILENT_TOOL_NAME;

/** The built-in stays hidden even when its definition is unavailable, such as in a saved transcript. */
export function isHiddenTranscriptTool(name: string, definition?: Pick<ToolRenderers, "presentation">): boolean {
	return name === STAY_SILENT_TOOL_NAME || definition?.presentation === "hidden";
}
