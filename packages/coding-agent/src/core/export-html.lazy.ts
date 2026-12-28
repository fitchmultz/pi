import type { AgentState } from "@earendil-works/pi-agent-core";
import type * as HtmlExport from "./export-html/index.ts";
import type { ToolDefinition } from "./extensions/types.ts";
import type { SessionManager } from "./session-manager.ts";

/** RPC can export a transcript without loading its renderer at session startup. */
export const loadHtmlExport = (): Promise<typeof HtmlExport> => import("./export-html/index.ts");

type ExportTool = Pick<ToolDefinition, "name" | "description" | "parameters">;

export interface HtmlSessionSnapshot {
	sessionFile: string | undefined;
	cwd: string;
	header: ReturnType<SessionManager["getHeader"]>;
	entries: ReturnType<SessionManager["getEntries"]>;
	leafId: string | null;
	systemPrompt?: string;
	tools?: ExportTool[];
}

/** Pin the journal and presentation inputs before an asynchronous export. Read deferred media only for the chosen snapshot. */
export function captureHtmlSession(sm: SessionManager, state?: AgentState): HtmlSessionSnapshot {
	return {
		sessionFile: sm.getSessionFile(),
		cwd: sm.getCwd(),
		header: sm.getHeader(),
		entries: sm.getEntries({ images: "defer" }),
		leafId: sm.getLeafId(),
		systemPrompt: state?.systemPrompt,
		tools: state?.tools.map(({ name, description, parameters }: ExportTool) => ({ name, description, parameters })),
	};
}
