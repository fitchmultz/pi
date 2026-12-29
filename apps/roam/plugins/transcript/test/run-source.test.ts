// A run as a plugin's `RunLine` gets it (`run-source.ts`): live, the steps that did not change as they were.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { STAY_SILENT_TOOL_NAME } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { hiddenTools } from "../cards.ts";
import { LiveStore } from "../live-store.ts";
import type { CallRef, Step } from "../rows.ts";
import { RunStepCache, runSource } from "../run-source.ts";
import type { StreamingPlacement } from "../streaming-steps.ts";

function entry(id: number, kind: string, model: object): EntryRecord {
	return { id, conversationId: 1, kind, createdAt: id, model: [model] } as unknown as EntryRecord;
}

function callStep(at: number, done: boolean): Step {
	const call: CallRef = {
		kind: "call",
		toolCall: `call${at}`,
		name: "bash",
		args: { command: `echo ${at}` },
		entry: entry(2 * at + 1, "pi.assistant", { role: "assistant", timestamp: 100 * at + 1, content: [] }),
		result: done
			? entry(2 * at + 2, "pi.tool-result", {
					role: "toolResult",
					timestamp: 100 * at + 50,
					content: [{ type: "text", text: "ok" }],
					isError: false,
				})
			: undefined,
	};
	return { kind: "call", call };
}

const session = ids.session("session");
const hidden = hiddenTools(undefined);

describe("a run as `RunLine` gets it", () => {
	it("shows the same live steps as the built-in line at compact and split detail", () => {
		let flush = () => {};
		const live = new LiveStore((next) => {
			flush = next;
			return () => {};
		});
		live.set({
			"pi.live": {
				run: { taskId: 1, inputs: [], turns: 1 },
				generation: {
					attempt: 1,
					message: {
						timestamp: 100,
						content: [
							{ type: "thinking", thinking: "Checking." },
							{ type: "text", text: "One moment." },
							{ type: "toolCall", id: "call", name: "read", arguments: { path: "notes.md" } },
							{ type: "toolCall", id: "silent", name: STAY_SILENT_TOOL_NAME, arguments: {} },
							{ type: "toolCall", id: "filtered", name: "hidden_tool", arguments: {} },
						],
					},
				},
			},
		});
		flush();
		const hiddenWithCard = new Set([...hidden, "hidden_tool"]);
		const steps = (placement: StreamingPlacement) =>
			runSource(live, { session, steps: [], state: "going", placement, hidden: hiddenWithCard }, new RunStepCache())
				.get()
				.steps.map((step) => step.kind);
		assert.deepEqual(steps("whole"), ["thought", "call"]);
		assert.deepEqual(steps("before"), ["thought"]);
		assert.deepEqual(steps("after"), ["call"]);
	});

	it("follows a running call's output and the streaming answer, and keeps every step that didn't change", () => {
		let flush = () => {};
		const live = new LiveStore((next) => {
			flush = next;
			return () => {};
		});
		const slot = (output: string) => ({ callId: "call1", name: "bash", status: "running", output });
		const docs = (output: string, thinking: string) => ({
			"pi.live": {
				run: { taskId: 1, inputs: [], turns: 1 },
				tools: [slot(output)],
				generation: { attempt: 1, message: { timestamp: 500, content: [{ type: "thinking", thinking }] } },
			},
		});
		live.set(docs("a", "Hm"));
		flush();
		const steps = [callStep(0, true), callStep(1, false)];
		const source = runSource(
			live,
			{ session, steps, state: "going", placement: "before", hidden },
			new RunStepCache(),
		);
		let heard = 0;
		const stop = source.subscribe(() => heard++);
		const first = source.get();
		assert.equal(source.get(), first, "the same run while nothing changes");
		assert.deepEqual([first.working, first.startedAt], [true, 1]);
		assert.deepEqual(
			first.steps.map((step) => (step.kind === "call" ? `${step.call.status} ${step.call.output}` : step.text)),
			["done ok", "running a", "Hm"],
		);
		live.set(docs("ab", "Hm, so"));
		flush();
		const next = source.get();
		assert.ok(heard > 0);
		assert.equal(next.steps[0], first.steps[0], "the settled call's step stays");
		assert.deepEqual(
			next.steps.slice(1).map((step) => (step.kind === "call" ? step.call.output : step.text)),
			["ab", "Hm, so"],
		);
		stop();
	});

	it("keeps a thought's and a note's step as a commit builds the run's steps anew", () => {
		const live = new LiveStore(() => () => {});
		const kept = new RunStepCache();
		const answer = entry(1, "pi.assistant", {
			role: "assistant",
			timestamp: 1,
			content: [
				{ type: "thinking", thinking: "Hm" },
				{ type: "text", text: "Looking." },
			],
		});
		const stepsNow = () => {
			const steps: Step[] = [
				{ kind: "thought", entry: answer },
				{ kind: "note", entry: answer },
			];
			return runSource(live, { session, steps, state: "settled", placement: "before", hidden }, kept).get().steps;
		};
		const before = stepsNow();
		const after = stepsNow();
		assert.deepEqual(
			before.map((step) => step.kind !== "call" && step.text),
			["Hm", "Looking."],
		);
		assert.ok(
			before.every((step, at) => step === after[at]),
			"the same objects",
		);
	});

	it("reads nothing of the run until it is asked, so the built-in line pays nothing for it", () => {
		let reads = 0;
		const steps = new Proxy([callStep(0, true)], {
			get: (target, key, receiver) => {
				reads++;
				return Reflect.get(target, key, receiver);
			},
		});
		const live = new LiveStore(() => () => {});
		const source = runSource(
			live,
			{ session, steps, state: "settled", placement: "before", hidden },
			new RunStepCache(),
		);
		assert.equal(reads, 0);
		assert.equal(source.get().steps.length, 1);
	});

	it("a settled run follows nothing and ends with its last result", () => {
		const live = new LiveStore(() => () => {});
		const steps = [callStep(0, true), callStep(1, true)];
		const run = runSource(
			live,
			{ session, steps, state: "settled", placement: "before", hidden },
			new RunStepCache(),
		).get();
		assert.deepEqual([run.working, run.startedAt, run.endedAt], [false, 1, 150]);
	});
});
