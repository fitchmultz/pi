// The coding app's one server transition for a session's list membership (target §20, "Sessions in lists"): moving a
// session to Pinned, Parked or back to the active tree sets both of the reader's marks in one transaction, so Pin and
// Park stay mutually exclusive and a refusal changes neither mark.

import { lit, method, nul, obj, PersonId, Server, SessionId, type Static, union } from "@earendil-works/pi-roam/v1";
import { codingPlugin } from "./plugin.ts";

/** Where a session's move leaves it: in Pinned, in Parked, or active again (neither mark). */
export const SessionListDestination = union([lit("pinned"), lit("parked"), lit("active")]);

/** Where a session's move leaves it (see `SessionListDestination`). */
export type SessionListDestination = Static<typeof SessionListDestination>;

/** Moves a session between the active tree, Pinned and Parked as one atomic transition of the reader's marks. */
export const SessionListMove = codingPlugin.remote("session-list-move", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ person: PersonId }),
	methods: {
		move: method(obj({ session: SessionId, to: SessionListDestination }), nul()),
	},
});
