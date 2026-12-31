// Google route history shares pi-ai's conversation anchor lifetime across provider holds and facet reloads.

import { type Api, cleanupSessionResources, registerSessionResourceCleanup } from "@earendil-works/pi-ai";

const routes = new Map<string, Api>();
registerSessionResourceCleanup((connection) => {
	if (connection === undefined) {
		routes.clear();
	} else {
		routes.delete(connection);
	}
});

/** Records a Google connection's route, retiring its previous resources and reporting when the API changes. */
export function noteGoogleRoute(connection: string, api: Api): boolean {
	const previous = routes.get(connection);
	const changed = previous !== undefined && previous !== api;
	if (changed) {
		cleanupSessionResources(connection);
	}
	routes.set(connection, api);
	return changed;
}
