// Shared task definitions and worker harness setup for `sessions/test/worker*.test.ts`.

import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	type EpochMs,
	type SessionId,
	untilAborted,
} from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { defineExtension, defineTask } from "@earendil-works/pi-roam/v1/worker";
import { type HarnessPart, HarnessPlugins, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { type HarnessWorld, harnessWorld, type WorldOptions } from "../../../test/harness-world.ts";
import { DEVICES, Device, Local } from "../../../test/things/devices.ts";
import sessionsWorker from "../worker.ts";
import { SESSIONS, type SessionsServer, sessionsServer, withMachines } from "./sessions.ts";

/** What the interface-wide part was last called with, by thing. */
export const called: { devices: string[] } = { devices: [] };

/** A sleep an hour ahead (stored work with a deadline). */
export const Sleeper = defineTask<null, { phase: "sleep" } | { phase: "end" }, null>({
	name: "test.sleeper",
	version: 1,
	initial: () => ({ phase: "sleep" }),
	phases: {
		sleep: (_task, runtime, ctx) => runtime.sleepUntil(runtime.now() + 3_600_000, { phase: "end" }, ctx),
		end: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

/** A deadline an hour from the test's start: every `FixedSleeper` sleeps until it. */
export const AT: EpochMs = ids.epochMs(Date.now() + 3_600_000);

/** A sleep until `AT` (two of them, one after the other, arm the same deadline). */
export const FixedSleeper = defineTask<null, { phase: "sleep" } | { phase: "end" }, null>({
	name: "test.fixed-sleeper",
	version: 1,
	initial: () => ({ phase: "sleep" }),
	phases: {
		sleep: (_task, runtime, ctx) => runtime.sleepUntil(AT, { phase: "end" }, ctx),
		end: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

/** A one-shot promise gate resolved explicitly by a test. */
export type Gate = {
	readonly promise: Promise<void>;
	readonly resolve: () => void;
};

/** Creates a one-shot promise gate. */
export function gate(): Gate {
	let resolve = (): void => undefined;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** Mutable state shared with the `Counted` and `Holder` test tasks and the `Device` test part. */
export const taskState: {
	counted: number;
	deviceEffect: HarnessPart["effect"];
	holding: {
		entered: Gate;
		cancelled: Gate;
		release: Gate;
		runs: number;
	};
} = {
	counted: 0,
	deviceEffect: undefined,
	holding: {
		entered: gate(),
		cancelled: gate(),
		release: gate(),
		runs: 0,
	},
};

/** Fresh gates for `Holder`. */
export function holdingAnew(): void {
	taskState.holding = {
		entered: gate(),
		cancelled: gate(),
		release: gate(),
		runs: 0,
	};
}

/** A sleep of 300 ms whose first phase counts its runs. */
export const Counted = defineTask<null, { phase: "sleep" } | { phase: "end" }, null>({
	name: "test.counted",
	version: 1,
	initial: () => ({ phase: "sleep" }),
	phases: {
		sleep: (_task, runtime, ctx) => {
			taskState.counted++;
			return runtime.sleepUntil(runtime.now() + 300, { phase: "end" }, ctx);
		},
		end: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

/** A task whose phase runs until its invocation is stopped, then holds its cleanup until released. */
export const Holder = defineTask<null, { phase: "run" }, null>({
	name: "test.holder",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: async (_task, runtime, ctx) => {
			taskState.holding.runs++;
			taskState.holding.entered.resolve();
			await untilAborted(ctx);
			taskState.holding.cancelled.resolve();
			await taskState.holding.release.promise;
			return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
		},
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

/** The test's worker facet: the device kind registered, a part over the interface, the sleeper tasks. */
export const parts = defineFacet((_host, self) => {
	thingHarness(self, Local);
	thingHarness(self, Device, (things) => {
		called.devices = things.map(({ thing }) => thing);
		return things.length > 0 && taskState.deviceEffect !== undefined ? { effect: taskState.deviceEffect } : {};
	});
	self.contribute(HarnessPlugins, [
		defineExtension({ name: "test.sleeps", tasks: [Sleeper, FixedSleeper, Counted, Holder] }),
	]);
});

/** Starts a sessions server with the test `DEVICES` and machine plugins installed. */
export async function startSessionsWorkerServer(): Promise<SessionsServer> {
	return sessionsServer(context, [DEVICES, ...(await withMachines(context))], "none");
}

/** Starts a session worker linked to `server` with the sessions worker and test `parts` facets. */
export async function startWorkerOf(
	server: SessionsServer,
	session: SessionId,
	at?: string,
	options: WorldOptions = {},
): Promise<HarnessWorld> {
	const world = await harnessWorld(context, {
		standIn: false,
		session,
		server: server.n.host,
		facets: [
			{ name: SESSIONS, facet: sessionsWorker },
			{ name: "test.parts", facet: parts },
		],
		...(at === undefined ? {} : { at }),
		...options,
	});
	server.current.set(session, world.host.incarnation);
	return world;
}
