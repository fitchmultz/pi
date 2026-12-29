// Session-wide activity published by worker plugins, apart from Durable's own background tasks.

import type { FacetHost, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { sessionsPlugin } from "./plugin.ts";

/** An explicitly shareable ask and the number of active external jobs one contributor owns. */
export type SessionActivity = {
	/** Visible to everyone who can see the session. Addressed or private requests belong in Inbox, not here. */
	readonly ask?: string;
	readonly backgroundJobs?: number;
};

/** Contribute live values on the session's worker. Unloading the contributor clears its activity. */
export const SessionActivities = sessionsPlugin.registry<SessionActivity, SessionActivity>("activity", { version: 1 });

export function serveSessionActivities(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(SessionActivities, {
		compose: (table) => {
			let ask: string | undefined;
			let backgroundJobs = 0;
			for (const { value } of table) {
				const line = value.ask?.replace(/\s+/gu, " ").trim();
				if (ask === undefined && line !== undefined && line !== "") {
					ask = Array.from(line).slice(0, 160).join("");
				}
				backgroundJobs += value.backgroundJobs ?? 0;
			}
			return {
				...(ask === undefined ? {} : { ask }),
				...(backgroundJobs === 0 ? {} : { backgroundJobs }),
			};
		},
	});
}
