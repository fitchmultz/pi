// The project's default machine labels the header once; session summaries provide their own machine.

import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { useThings } from "@earendil-works/pi-roam/v1/web";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { useNearestDefaults } from "@earendil-works/pi-roam/v1/web/sessions";
import { createContext, type ReactElement, type ReactNode, useMemo } from "react";

export const RailProject = createContext<
	| {
			readonly workspace: WorkspaceId;
			readonly name: string;
			readonly host: string | undefined;
	  }
	| undefined
>(undefined);

export function ProjectLabel({
	workspace,
	name,
	children,
}: {
	readonly workspace: WorkspaceId;
	readonly name: string;
	readonly children: ReactNode;
}): ReactElement {
	const defaults = useNearestDefaults(workspace);
	const machines = useMachines(workspace);
	const devices = useThings(workspace, { kind: ThisDevice });
	const location = defaults.kind === "ready" ? defaults.defaults?.location : undefined;
	const device = devices.kind === "ready" ? devices.rows[0]?.thing : undefined;
	const machine = location?.kind === "folder" ? location.location.machine : (location?.machine ?? device);
	const host = machines.kind === "ready" ? machines.rows.find((row) => row.machine === machine)?.name : undefined;
	const label = useMemo(() => ({ workspace, name, host }), [workspace, name, host]);
	return <RailProject value={label}>{children}</RailProject>;
}
