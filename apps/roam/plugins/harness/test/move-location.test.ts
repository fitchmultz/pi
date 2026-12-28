// `OpenHarness.moveLocation` (`runtime.ts`, `contract.worker.ts`): moves a conversation (or the session's default when
// `conversation` is omitted) through the session agent thing's authorized `moveLocation`, returning the placed
// location (or `null` when clearing). Pins: places through `AgentKind` on the server and updates its live state;
// supports omitting `conversation` and passing `location: null`; refuses with `forbidden` when the `configure` tick is
// absent or when the session's work has ended; refuses with `invalid` when no session objects are held.

import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ids, ROOT_CONVERSATION, refused, within } from "@earendil-works/pi-roam/v1/testing";
import { type SessionsServer, sessionsServer, withMachines } from "../../../test/sessions-server.ts";
import { type HarnessWorld, harnessWorld, holdingOf, SETTINGS } from "./world.ts";

let server: SessionsServer | undefined;
let machine: MachineId | undefined;
let world: HarnessWorld | undefined;

function requireServer(): SessionsServer {
	if (server === undefined) {
		throw new Error("sessionsServer was not initialized");
	}
	return server;
}

function requireMachine(): MachineId {
	if (machine === undefined) {
		throw new Error("ThisDevice machine id was not initialized");
	}
	return machine;
}

await describe("OpenHarness.moveLocation", async () => {
	before(async () => {
		const started = await sessionsServer(context, await withMachines(context), "none");
		server = started;
		const one = await started.n.host.get(OneThing, { kind: ThisDevice.name }, context);
		const raw = await until(one.thing, (thing) => thing !== "", within("This device", context));
		machine = ids.thing(raw, Machine);
		one.release();
	});

	after(async () => {
		await server?.close();
		server = undefined;
	});

	afterEach(async () => {
		await world?.close(context);
		world = undefined;
	});

	await Promise.all([
		it("moves a conversation through the agent thing, returning the placed location and updating live state", async () => {
			const s = requireServer();
			const device = requireMachine();
			const session = await s.session("Move");
			world = await harnessWorld(context, {
				server: s.n.host,
				session,
				holding: holdingOf({}),
				settings: SETTINGS,
			});
			const harness = await world.harness(context);
			const folder = await s.folder("/alpha");
			const placed = await harness.moveLocation(
				{ conversation: ROOT_CONVERSATION, location: { machine: device, folder } },
				context,
			);
			assert.deepEqual(placed, { machine: device, folder });
			const pair = world.pair;
			assert.ok(pair !== undefined, "holding pair exists");
			await until(
				pair.agent.location,
				(value) => value?.machine === device && value.folder === folder,
				within("agent default location updated", context),
			);
			await until(
				pair.agent.settings,
				(list) =>
					list.rows.some(
						(row) =>
							row.conversation === ROOT_CONVERSATION &&
							row.location?.machine === device &&
							row.location.folder === folder,
					),
				within("conversation location choice updated", context),
			);
		}),

		it("moves the session default when conversation is omitted and clears a conversation move with null", async () => {
			const s = requireServer();
			const device = requireMachine();
			const session = await s.session("MoveDefault");
			world = await harnessWorld(context, {
				server: s.n.host,
				session,
				holding: holdingOf({}),
				settings: SETTINGS,
			});
			const harness = await world.harness(context);
			const pair = world.pair;
			assert.ok(pair !== undefined, "holding pair exists");
			const first = await s.folder("/default-place");
			assert.deepEqual(await harness.moveLocation({ location: { machine: device, folder: first } }, context), {
				machine: device,
				folder: first,
			});
			await until(
				pair.agent.location,
				(value) => value?.machine === device && value.folder === first,
				within("session default location updated", context),
			);

			const second = await s.folder("/conv-place");
			await harness.moveLocation(
				{ conversation: ROOT_CONVERSATION, location: { machine: device, folder: second } },
				context,
			);
			assert.equal(await harness.moveLocation({ conversation: ROOT_CONVERSATION, location: null }, context), null);
			await until(pair.agent.location, (value) => value === null, within("default location cleared", context));
			await until(
				pair.agent.settings,
				(list) => list.rows.length === 0,
				within("conversation choice cleared", context),
			);
		}),

		it("refuses with forbidden when the session's agents lack the configure tick", async () => {
			const s = requireServer();
			const device = requireMachine();
			const session = await s.session("NoConfigure");
			const agentThing = await s.agentOf(session);
			world = await harnessWorld(context, {
				server: s.n.host,
				session,
				holding: holdingOf({}),
				settings: SETTINGS,
			});
			const harness = await world.harness(context);
			await harness.ready(context);
			const pair = world.pair;
			assert.ok(pair !== undefined, "holding pair exists");
			// Downgrade the session's agents on its agent thing to Viewer: keeps `read`, drops `configure`.
			await s.n.role(session, agentThing, { kind: "agent", session }, "viewer");
			await until(
				pair.agent.state,
				() => !pair.agent.granted.has("configure"),
				within("configure tick dropped", context),
			);
			const folder = await s.folder("/denied");
			await refused(
				harness.moveLocation({ conversation: ROOT_CONVERSATION, location: { machine: device, folder } }, context),
				"forbidden",
			);
		}),

		it("refuses with forbidden when the session's work has ended", async () => {
			const s = requireServer();
			const device = requireMachine();
			const session = await s.session("Ended");
			world = await harnessWorld(context, {
				server: s.n.host,
				session,
				holding: holdingOf({}),
				settings: { ...SETTINGS, ended: true },
			});
			const harness = await world.harness(context);
			const folder = await s.folder("/ended");
			await refused(
				harness.moveLocation({ conversation: ROOT_CONVERSATION, location: { machine: device, folder } }, context),
				"forbidden",
			);
		}),

		it("refuses with invalid when no session objects are held", async () => {
			const s = requireServer();
			const device = requireMachine();
			const session = await s.session("NoObjects");
			world = await harnessWorld(context, { server: s.n.host, session, standIn: false });
			const harness = await world.harness(context);
			await refused(
				harness.moveLocation({ location: { machine: device, folder: ids.folder("/no-objects") } }, context),
				"invalid",
			);
		}),
	]);
});
