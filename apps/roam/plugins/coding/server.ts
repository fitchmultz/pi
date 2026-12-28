// The coding plugin on the server (target §8, §20): the project kind, the app's pins and parked sessions (`pins.ts`,
// `parked.ts`: each mark and the Selection its rail section lists) and Pi opening with the coding app (`starter.ts`).

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { serveMarks, serveSelections } from "@earendil-works/pi-roam/v1/server";
import { Parked, ParkedSessions } from "./parked.ts";
import { Pinned, PinnedSessions } from "./pins.ts";
import { serveProject } from "./project.ts";
import { serveStarter } from "./starter.ts";

export default defineFacet((host) => {
	serveProject(host);
	serveMarks(host, [Pinned, Parked]);
	serveSelections(host, [PinnedSessions, ParkedSessions]);
	serveStarter(host);
});
