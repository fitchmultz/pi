// A worker's Radius machine connections (`machine-connections.ts`): a program starts on the machine's kept connection
// in the location's folder, and its cancellation reaches the start.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { Connection, type ConnectionFetch, RemoteExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { RadiusMachine } from "../contract.ts";
import { type MachineConnecting, MachineConnections } from "../machine-connections.ts";
import type { RadiusTarget } from "../own.ts";

const MACHINE = ids.thing("box", RadiusMachine);
const WORKSPACE = ids.workspace("w1");
const LOCATION = { machine: MACHINE, folder: ids.folder("/work") };
const TARGET: RadiusTarget = { socket: "/relay", ticket: "ticket" };

type Started = { readonly connection: Connection; readonly cwd: string; readonly signal: AbortSignal | undefined };

/** A stand-in connecting layer: every program start's options, and a fetch that does nothing until closed. */
function connectingWith(): {
	readonly connecting: MachineConnecting;
	readonly started: PromiseWithResolvers<Started>;
} {
	const started = Promise.withResolvers<Started>();
	const connecting: MachineConnecting = {
		lookup: async () => TARGET,
		Connection,
		RemoteExecutionEnv,
		openProcess: async (connection, options) => {
			started.resolve({ connection, cwd: options.cwd, signal: options.signal });
			return new Promise<never>((_resolve, reject) => {
				if (options.signal?.aborted === true) {
					reject(new Error("aborted"));
					return;
				}
				options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		},
		connectionFetch: (): ConnectionFetch => ({
			fetch: async () => new Response("ok"),
			close: () => {},
		}),
	};
	return { connecting, started };
}

await describe("a program on a Radius machine", async () => {
	await it("starts on the machine's kept connection in the location's folder and honors cancellation", async () => {
		const { connecting, started } = connectingWith();
		const connections = new MachineConnections(connecting);
		const stop = new AbortController();
		const pending = connections.process(
			MACHINE,
			WORKSPACE,
			LOCATION,
			{ argv: ["mcp"], onStdout: () => {} },
			withAbortSignal(stop.signal, context),
		);
		const start = await started.promise;
		assert.equal(start.cwd, "/work");
		assert.equal(start.signal, stop.signal);
		stop.abort();
		await assert.rejects(pending, /aborted/);
		connections.close();
	});
});
