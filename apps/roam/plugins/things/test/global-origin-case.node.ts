// Server-side plugin toggle and uninstall helpers for `global-origin-orphans.component.test.tsx`.

import { rm } from "node:fs/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { caseServer } from "@earendil-works/pi-roam/v1/testing";
import { customPluginDir } from "./global-origin-server.ts";

/** Switches plugin `name` on or off through the server's real plugin change queue. */
export async function switchPlugin(name: string, on: boolean): Promise<void> {
	const runtime = (await caseServer().host.registry(ServerRuntime, context)).value;
	await runtime.plugins.change({ kind: "switch", request: { plugins: [name], on, others: "leave" } }, context);
}

/** Permanently removes `acme.custom` from its plugin root and applies the removal on the real server. */
export async function uninstallCustomPlugin(): Promise<void> {
	const runtime = (await caseServer().host.registry(ServerRuntime, context)).value;
	await rm(customPluginDir(), { recursive: true, force: true });
	await runtime.apply(context);
}
