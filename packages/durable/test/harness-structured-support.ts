import type { Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	defineTask,
	type Harness,
	type JoinPolicy,
	MemoryStorage,
	type NextTaskState,
	type Registry,
	type Storage,
	type Task,
	type TaskId,
	type TaskOptions,
	type TaskRuntime,
	type Tx,
} from "@earendil-works/pi-durable";
import { onTestFinished } from "vitest";
import { context } from "./session-support.ts";
import { aborted, type Deferred, deferred, openTasks, required } from "./task-support.ts";

type NodeInput = { name: string };
type NodeCheckpoint = { phase: "run" } | { phase: "resume"; round: number };
export type NodeRuntime = TaskRuntime<NodeInput, NodeCheckpoint, string, object>;
type Next = NextTaskState<NodeCheckpoint, string>;

/** Per-name behavior of `Node`; unscripted parts use the defaults below. */
type Behavior = {
	run?: (runtime: NodeRuntime, ctx: Context) => Promise<void>;
	resume?: (runtime: NodeRuntime, ctx: Context, round: number) => Promise<void>;
	abort?: (runtime: NodeRuntime, ctx: Context) => Promise<void>;
};

/** How a default run ends once its gate opens: its outcome, or a throw that faults it. */
type Ending = "completed" | "failed" | "throw";

export function end(ending: "completed" | "failed", name: string): Next {
	return ending === "completed"
		? { status: "terminal", outcome: { status: "completed", result: name } }
		: { status: "terminal", outcome: { status: "failed", error: { message: `${name} failed` } } };
}

/** Never registered: aborting it can only orphan it. */
export const Unregistered = defineTask<NodeInput, { phase: "run" }, string>({
	name: "test.unregistered",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: { run: async () => {} },
	abort: async () => {},
});

export const OWN_CONVERSATION: TaskOptions = { ownership: { kind: "conversation" } };

export function owned(owner: TaskId): TaskOptions {
	return { ownership: { kind: "task", taskId: owner } };
}

/** Wait on `on`, resuming in round `round`. */
export function waitOn(on: readonly TaskId[], policy: JoinPolicy, round = 1): Next {
	return { status: "waiting", checkpoint: { phase: "resume", round }, on, policy };
}

type Opened = { harness: Harness; root: Conversation; registry: Registry; reports: unknown[] };

export async function state(
	harness: Harness,
	id: TaskId,
): Promise<NonNullable<Awaited<ReturnType<Harness["getTask"]>>>["state"]> {
	return required(await harness.getTask(id, context)).state;
}

export async function outcomeOf(harness: Harness, id: TaskId): Promise<string> {
	return (await harness.waitForTask(id, context)).state.outcome.status;
}

/** Owns the behavior, gates, and log of one test's scriptable task. */
type ScriptedTasks = {
	gate: (name: string) => Deferred<Ending>;
	open: (name: string, ending?: Ending) => void;
	script: (name: string, behavior: Behavior) => void;
	log: string[];
	Node: Task<NodeInput, NodeCheckpoint, string, object>;
	spawn: (tx: Tx, owner: TaskId, name: string) => Promise<TaskId<string>>;
	start: (conversation: Conversation, name: string, options?: TaskOptions) => Promise<TaskId<string>>;
	openNodes: (storage?: Storage) => Promise<Opened>;
	parentOf: (
		parent: string,
		children: readonly string[],
		policy: JoinPolicy,
	) => { ids: TaskId<string>[]; outcomes: string[] };
	spawnAndFinish: (name: string, child: string) => { id?: TaskId };
};

export function scriptedTasks(): ScriptedTasks {
	const behaviors = new Map<string, Behavior>();
	const gates = new Map<string, Deferred<Ending>>();
	/** Handler starts and ends in order, such as `run:a`, `abort:a`. */
	const log: string[] = [];

	function gate(name: string): Deferred<Ending> {
		let found = gates.get(name);
		if (found === undefined) {
			found = deferred<Ending>();
			gates.set(name, found);
		}
		return found;
	}

	function open(name: string, ending: Ending = "completed"): void {
		gate(name).resolve(ending);
	}

	function script(name: string, behavior: Behavior): void {
		behaviors.set(name, behavior);
	}

	/** Wait for the gate or the abort signal, then end as the gate says. */
	async function defaultRun(runtime: NodeRuntime, ctx: Context, name: string): Promise<void> {
		const ending = await Promise.race([gate(name).promise, aborted(runtime.signal)]);
		if (ending === "throw") {
			throw new Error(`${name} threw`);
		}
		await runtime.commit(() => end(ending, name), ctx);
	}

	/** A task that runs its name's behavior. */
	const Node = defineTask<NodeInput, NodeCheckpoint, string>({
		name: "test.node",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (task, runtime, ctx) => {
				const name = task.input.name;
				log.push(`run:${name}`);
				const behavior = behaviors.get(name)?.run;
				await (behavior === undefined ? defaultRun(runtime, ctx, name) : behavior(runtime, ctx));
			},
			resume: async (task, runtime, ctx) => {
				const name = task.input.name;
				log.push(`resume:${name}`);
				const behavior = behaviors.get(name)?.resume;
				if (behavior !== undefined) {
					return behavior(runtime, ctx, task.state.checkpoint.round);
				}
				await runtime.commit(() => end("completed", name), ctx);
			},
		},
		abort: async (task, runtime, ctx) => {
			const name = task.input.name;
			log.push(`abort:${name}`);
			const behavior = behaviors.get(name)?.abort;
			if (behavior !== undefined) {
				return behavior(runtime, ctx);
			}
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted", result: name } }), ctx);
		},
	});

	/** A child task named `name`, owned by `owner`. */
	function spawn(tx: Tx, owner: TaskId, name: string): Promise<TaskId<string>> {
		return tx.createTask(Node, { name }, owned(owner));
	}

	async function start(conversation: Conversation, name: string, options: TaskOptions = OWN_CONVERSATION) {
		return conversation.commit((tx) => tx.createTask(Node, { name }, options), context);
	}

	async function openNodes(storage: Storage = new MemoryStorage()): Promise<Opened> {
		const opened = await openTasks(storage, [Node]);
		onTestFinished(() => opened.harness.close(context));
		const root = await opened.harness.root(context);
		opened.harness.resume();
		return { ...opened, root };
	}

	/** Script `parent` to spawn `children` in one commit and wait on them with `policy`; it records their outcomes. */
	function parentOf(parent: string, children: readonly string[], policy: JoinPolicy) {
		const found: { ids: TaskId<string>[]; outcomes: string[] } = { ids: [], outcomes: [] };
		script(parent, {
			run: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					for (const name of children) {
						found.ids.push(await spawn(tx, runtime.taskId, name));
					}
					return waitOn(found.ids, policy);
				}, ctx),
			resume: async (runtime, ctx) => {
				found.outcomes = (await runtime.outcomes(found.ids, ctx)).map((outcome) => outcome.status);
				await runtime.commit(() => end("completed", parent), ctx);
			},
		});
		return found;
	}

	/** Script `name` to spawn `child` and then complete, holding while the child lives. */
	function spawnAndFinish(name: string, child: string): { id?: TaskId } {
		const found: { id?: TaskId } = {};
		script(name, {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					found.id = await spawn(tx, runtime.taskId, child);
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx);
			},
		});
		return found;
	}

	return { gate, open, script, log, Node, spawn, start, openNodes, parentOf, spawnAndFinish };
}
