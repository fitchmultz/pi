// The environments plugin on the server: the machine interface's owner, This device, the picker and the keeper.
// This device's mode is decided in the setup (`local-mode.ts`): where it needs a daemon (Windows, `PI_ROAM_LOCAL_PI_ENV=1`)
// and there is none, it throws there, and the server refuses to start.

import { hostname } from "node:os";
import { contribute, defineFacet, str, until } from "@earendil-works/pi-roam/v1";
import {
	OneThing,
	piEnvDaemons,
	ServerRuntime,
	Things,
	thingInterface,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { MachineHosts, machineGone, machineInfo, machineStatus } from "./contract.server.ts";
import { Machine, ThisDevice } from "./contract.ts";
import { serveHosts } from "./hosts.ts";
import { serveKeeper } from "./keeper.ts";
import { localMode } from "./local-mode.ts";
import { serveMachines } from "./machines.ts";
import { environmentsPlugin } from "./plugin.ts";
import { thisDeviceConnector } from "./this-device.ts";

/** A browser can be on another machine. Name the host that actually runs the tools. */
export function serverName(host: string): string {
	const name = host
		.trim()
		.replace(/\.local\.?$/i, "")
		.trim();
	return name && name.length <= 200 ? name : "Roam server";
}

export default defineFacet((host) => {
	const name = serverName(hostname());
	const mode = localMode(piEnvDaemons().local, process.platform);
	// Device policy may restrict the kinds implementing it (an admin's entry for the interface binds them all).
	thingInterface(host, Machine, { restrict: true });
	const device = { ...ThisDevice, info: { ...ThisDevice.info, seed: { name, input: {} } } };
	thingServer(host, device, {
		policy: {
			value: {
				fields: { name: str({ min: 1, max: 200, pattern: "\\S" }) },
				convert: async (_thing, { name }) => {
					if (!name) return {};
					if (name.kind === "invalid") return { name: { kind: "leftOut", why: name.why } };
					// Checked against the field schema by the policy compiler.
					return { name: { kind: "converted", value: (name.value as string).trim() } };
				},
				read: async (thing, ctx) => ({ name: (await (await ctx.get(Things, {})).nameOf({ thing }, ctx)) ?? name }),
				apply: async (thing, { name }, ctx) => {
					if (name === undefined) return {};
					await (await ctx.get(Things, {})).rename({ thing, name }, ctx);
					return { name: { kind: "written" } };
				},
			},
		},
		implement: ({ thing, self }) => ({ status: machineStatus(self, thing), info: machineInfo(self, thing) }),
		deleted: (machine, ctx) => machineGone(machine, ctx),
	});
	serveMachines(host);
	serveHosts(host);
	serveKeeper(host);
	contribute(host, environmentsPlugin.id("this-device-host"), (self) => {
		const runtime = self.registry(ServerRuntime);
		// Existing installations keep the same machine id, grants and session locations.
		const one = self.get(OneThing, { kind: ThisDevice.name });
		self.onLive(async (ctx) => {
			const thing = await until(one.thing, (id) => id !== "", ctx);
			const things = await ctx.get(Things, {});
			if ((await things.nameOf({ thing }, ctx)) === "This device") await things.rename({ thing, name }, ctx);
		});
		self.contribute(
			MachineHosts,
			thisDeviceConnector(mode, () => runtime.value),
		);
	});
});
