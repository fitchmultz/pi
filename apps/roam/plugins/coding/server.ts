// The coding plugin on the server (target §8, §20): the project kind, the app's pins and parked sessions (`pins.ts`,
// `parked.ts`: each mark and the Selection its rail section lists) and Pi opening with the coding app (`starter.ts`).

import { allow, constant, defineFacet, deny, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { serveMarks, serveSelections, Things } from "@earendil-works/pi-roam/v1/server";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { PROJECT_SWITCHES, ProjectToolsKind } from "./contract.ts";
import { Parked, ParkedSessions } from "./parked.ts";
import { Pinned, PinnedSessions } from "./pins.ts";
import { codingPlugin } from "./plugin.ts";
import { serveProject } from "./project.ts";
import { type SessionListDestination, SessionListMove } from "./session-list-move.ts";
import { AttentionSessions, RecentSessions } from "./session-lists.ts";
import { serveStarter } from "./starter.ts";

/** The project tools' switches, a value per thing (`switchesValue`). */
const ProjectToolSwitches = codingPlugin.thingValue(
	ProjectToolsKind,
	"project-tools-switches",
	switchesValue(PROJECT_SWITCHES),
);

export default defineFacet((host) => {
	serveToolSwitches(host, ProjectToolsKind, PROJECT_SWITCHES, ProjectToolSwitches);
	serveProject(host);
	serveMarks(host, [Pinned, Parked]);
	serveSelections(host, [PinnedSessions, ParkedSessions, AttentionSessions, RecentSessions]);
	serveSessionListMove(host);
	serveStarter(host);
});

const NOT_A_PERSON = deny("coding: session lists are a person's");

/** Serves the session list transition for the person moving their own session (see `SessionListMove`). */
function serveSessionListMove(host: Parameters<typeof serveMarks>[0]): void {
	host.serve(
		SessionListMove,
		(_params, _principal, { person }, self) => {
			const things = self.get(Things, {});
			return {
				move: ({ session, to }, ctx) =>
					things.setMarks(
						{
							person,
							workspace: session,
							row: session,
							marks: marksFor(to),
						},
						ctx,
					),
			};
		},
		{
			admit: (_params, principal: PiRoamPrincipal) =>
				constant(principal.kind === "person" ? allow({ person: principal.person }) : NOT_A_PERSON),
		},
	);
}

/** Both of the reader's list marks for destination `to`: one transaction writes them together. */
function marksFor(to: SessionListDestination) {
	switch (to) {
		case "pinned":
			return [
				{ mark: Pinned.name, value: true },
				{ mark: Parked.name, value: false },
			];
		case "parked":
			return [
				{ mark: Pinned.name, value: false },
				{ mark: Parked.name, value: true },
			];
		case "active":
			return [
				{ mark: Pinned.name, value: false },
				{ mark: Parked.name, value: false },
			];
	}
}
