// Session facts for the attention queue and command palette, using the caller's existing Selection admission.

import { attention } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { codingPlugin } from "./plugin.ts";

const sessions = () => ({
	kinds: [SessionWorkspace] as const,
	depth: "below" as const,
	sort: [{ by: "touchedAt" as const, dir: "desc" as const }],
});

export const AttentionSessions = codingPlugin.selection("attention-sessions", {
	...sessions(),
	where: attention("needs-you"),
});
export const RecentSessions = codingPlugin.selection("recent-sessions", sessions());
