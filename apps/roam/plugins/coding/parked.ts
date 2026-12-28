// The coding app's parked sessions (target §20, "Sessions in lists"): the person's own mark on a session, `Parked`,
// and the Selection of the sessions they parked below the rail's root, the rail's Parked section. Shared by the server
// (serves both) and the page (sets the mark, names the Selection); not in the plugin's contract: a third-party sidebar
// declares its own park mark. Parking is not Archive: the session stays live and searchable, it only leaves the active
// tree and quiets the owner's alerts through Fitch Workspace. Pin and Park are mutually exclusive: the coding rail's
// calls clear the other mark when moving a session between the two lists.

import { bool, marked } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { codingPlugin } from "./plugin.ts";

/** Whether the person parked a session (`pi.coding.parked`); the fallback `false` is stored as no mark. */
export const Parked = codingPlugin.mark("parked", bool(), false);

/** The sessions anywhere below a workspace the person parked, whatever their age, the newest activity first. */
export const ParkedSessions = codingPlugin.selection("parked-sessions", {
	kinds: [SessionWorkspace],
	depth: "below",
	where: marked(Parked, true),
	sort: [{ by: "touchedAt", dir: "desc" }],
});
