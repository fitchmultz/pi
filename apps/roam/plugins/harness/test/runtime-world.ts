// Scoped worlds for harness integration tests: one shared server per file, one worker per case.

import { after, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Extension, Submission, Task } from "@earendil-works/pi-durable";
import { type Context, BACKGROUND_CONTEXT as context, plugin } from "@earendil-works/pi-roam/v1";
import { defineTask, type SubmissionId } from "@earendil-works/pi-roam/v1/worker";
import { atEnd } from "../../../test/case-end.ts";
import { defined } from "../../../test/defined.ts";
import { type SessionsServer, sessionsServer } from "../../../test/sessions-server.ts";
import type { OpenHarness } from "../contract.worker.ts";
import { FAUX, type HarnessWorld, harnessWorld as ownWorld, type WorldOptions } from "./world.ts";

/** Opens a worker for this case. */
export type OpenRuntimeWorld = (
	ctx: Context,
	options?: Omit<WorldOptions, "server" | "session">,
) => Promise<HarnessWorld>;

/** Shares only the server; worker storage and the faux model's queued responses are cleaned up per case. */
export function runtimeWorlds(): (t: TestContext) => {
	harnessWorld: OpenRuntimeWorld;
	ownWorld: OpenRuntimeWorld;
	closeWorld: (world: HarnessWorld) => Promise<void>;
} {
	let server: Promise<SessionsServer> | undefined;
	after(async () => (await server)?.close());
	return (t: TestContext) => {
		atEnd(t, () => FAUX.setResponses([]));
		const opened = new WeakMap<HarnessWorld, { world: HarnessWorld | undefined }>();
		async function close(record: { world: HarnessWorld | undefined }) {
			const { world } = record;
			record.world = undefined;
			await world?.close(context);
		}
		async function track(started: Promise<HarnessWorld>) {
			const world = await started;
			const record = { world };
			opened.set(world, record);
			atEnd(t, () => close(record));
			return world;
		}
		const isolated: OpenRuntimeWorld = (ctx, options) => track(ownWorld(ctx, options));
		const shared: OpenRuntimeWorld = async (ctx, options = {}) => {
			if (options.standIn === false) {
				return isolated(ctx, options);
			}
			server ??= sessionsServer(context, [], "none");
			const host = await server;
			return track(ownWorld(ctx, { ...options, server: host.n.host, session: await host.session("Test") }));
		};
		return {
			harnessWorld: shared,
			ownWorld: isolated,
			closeWorld: (world: HarnessWorld) => close(defined(opened.get(world))),
		};
	};
}

/** Names local to the harness fixture's test plugins. */
export const testNames = plugin("test");

/** Lets the current publication and its microtasks finish before checking what stayed pending. */
export const turn = (): Promise<void> => setImmediate();

/** Whether Durable has resumed work. */
export const scheduling = async (w: HarnessWorld): Promise<"paused" | "running" | "closing"> =>
	(await (await w.harness(context)).durable.inspect(context)).scheduling;

/** The settled status of a submission. */
export async function settled(
	harness: OpenHarness,
	id: SubmissionId,
): Promise<Awaited<ReturnType<Submission["wait"]>>["status"]> {
	return (await defined(await harness.durable.submission(id, context)).wait(context)).status;
}

/** The extensions of the root conversation, in order. */
export async function extensions(harness: OpenHarness): Promise<readonly Extension[]> {
	return (await (await harness.durable.root(context)).agent(context)).extensions;
}

/** The texts of the root conversation's tool results and assistant messages. */
export async function transcript(harness: OpenHarness): Promise<{ results: string[]; answers: string[] }> {
	const root = await harness.durable.root(context);
	const { messages } = await root.context(context);
	const texts = (role: "toolResult" | "assistant") => {
		const found: string[] = [];
		for (const message of messages) {
			if (message.role !== role) {
				continue;
			}
			for (const part of message.content) {
				if (part.type === "text") {
					found.push(part.text);
				}
			}
		}
		return found;
	};
	return { results: texts("toolResult"), answers: texts("assistant") };
}

/** A stored task that sleeps for the given duration, then ends. */
type SleepPhase = { phase: "sleep" } | { phase: "end" };

export function sleeping(name: string, ms: number): Task<null, SleepPhase, null, object> {
	return defineTask<null, SleepPhase, null>({
		name,
		version: 1,
		initial: () => ({ phase: "sleep" }),
		phases: {
			sleep: (_task, runtime, ctx) => runtime.sleepUntil(runtime.now() + ms, { phase: "end" }, ctx),
			end: (_task, runtime, ctx) =>
				runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
		},
		abort: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
}

/** A sleep that stays pending while its case runs. */
export const Sleeper = sleeping("test.sleeper", 3_600_000);

/** A sleep short enough for the case to observe it finish. */
export const Napper = sleeping("test.napper", 300);
