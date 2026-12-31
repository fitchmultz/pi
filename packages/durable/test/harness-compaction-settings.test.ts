import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentDoc, type CompactionSettings, defineTool, type StorageWrite } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { toolsNamed } from "./chat-support.ts";
import {
	answer,
	BLOCKING,
	type Chat,
	failure,
	history,
	kinds,
	MANUAL,
	OVERFLOW,
	open,
	result,
	summary,
	text,
	turn,
	userText,
} from "./harness-compaction-support.ts";
import { addTool } from "./harness-support.ts";
import { ControlledStorage, context } from "./session-support.ts";

describe("passive reminders", () => {
	async function workingTurn(chat: Chat, tokens: number): Promise<void> {
		addTool(
			chat.setup.registry,
			defineTool({
				name: "read",
				description: "read",
				parameters: obj({}),
				execute: async () => ({ output: [{ type: "text", text: "done" }] }),
			}),
		);
		await chat.root.configure({ tools: toolsNamed(chat.setup, "read") }, context);
		for (const id of ["first", "second"]) {
			chat.faux.agent.push(fauxAssistantMessage([fauxToolCall("read", {}, { id })], { stopReason: "toolUse" }));
		}
		await turn(chat, text("input", tokens), "answer");
	}

	it("keeps the run going when a passive reminder fails", async () => {
		const error = new Error("note unavailable");
		let calls = 0;
		const chat = await open({
			contextWindow: 2000,
			policy: {
				...MANUAL,
				enabled: true,
				softReminder: {
					threshold: 0.15,
					hook: () => {
						calls++;
						throw error;
					},
				},
			},
		});
		await workingTurn(chat, 200);
		expect(calls).toBe(1);
		expect(chat.faux.agentRequests).toHaveLength(3);
		expect((await kinds(chat.root)).at(-1)).toBe("pi.assistant");
	});

	it("keeps the run going when storage refuses a reminder", async () => {
		let refused = 0;
		class LimitedStorage extends ControlledStorage {
			async checkAdmission(writes: readonly StorageWrite[]): Promise<boolean> {
				if (!writes.some((write) => write.type === "entry" && write.value.kind === "app.oversized")) {
					return true;
				}
				refused++;
				return false;
			}
		}
		const storage = new LimitedStorage();
		const chat = await open({
			storage,
			contextWindow: 2000,
			policy: {
				...MANUAL,
				enabled: true,
				softReminder: { threshold: 0.15, hook: () => ({ key: "note", entry: { kind: "app.oversized" } }) },
			},
		});
		await workingTurn(chat, 200);
		expect(refused).toBe(1);
		expect(chat.faux.agentRequests).toHaveLength(3);
		expect((await kinds(chat.root)).at(-1)).toBe("pi.assistant");
		expect(await kinds(chat.root)).not.toContain("app.oversized");
	});

	it("places a capped reminder between working turns, never at the end of a run", async () => {
		const thresholds: number[] = [];
		const chat = await open({
			contextWindow: 401000,
			policy: {
				...MANUAL,
				enabled: true,
				softReminder: {
					threshold: 0.05,
					band: { maxTokens: 32000, fraction: 0.7 },
					hook: ({ threshold }) => {
						thresholds.push(threshold);
						return { key: "note", entry: { kind: "app.note" } };
					},
				},
			},
		});
		await turn(chat, text("input", 370000), "answer");
		expect(thresholds).toEqual([]);
		await workingTurn(chat, 1);
		expect(thresholds).toEqual([368001]);
		expect((await kinds(chat.root)).slice(-5)).toEqual([
			"pi.tool-result",
			"app.note",
			"pi.assistant",
			"pi.tool-result",
			"pi.assistant",
		]);
	});

	it.each([100, 350])("checks the fractional cap after working on a %i-token input", async (tokens) => {
		const thresholds: number[] = [];
		const chat = await open({
			contextWindow: 2000,
			policy: {
				...MANUAL,
				enabled: true,
				softReminder: {
					threshold: 0.05,
					band: { maxTokens: 800, fraction: 0.7 },
					hook: ({ threshold }) => {
						thresholds.push(threshold);
						return { key: "note", entry: { kind: "app.note" } };
					},
				},
			},
		});
		await workingTurn(chat, tokens);
		expect(thresholds).toEqual(tokens === 350 ? [301] : []);
	});

	it("commits one passive reminder per threshold epoch and rearms at compaction", async () => {
		let calls = 0;
		const chat = await open({
			contextWindow: 2000,
			policy: {
				...MANUAL,
				enabled: true,
				softReminder: {
					threshold: 0.15,
					hook: () => {
						calls++;
						return { key: "note", entry: { kind: "app.note", data: { count: calls } } };
					},
				},
			},
		});
		await history(chat);
		await workingTurn(chat, 10);
		expect(calls).toBe(1);
		expect((await kinds(chat.root)).filter((kind) => kind === "app.note")).toHaveLength(1);
		expect(chat.faux.agentRequests).toHaveLength(6);
		chat.faux.summaries.push(summary("compact"));
		await result(chat, await chat.root.compact(undefined, context));
		chat.faux.agent.push(
			fauxAssistantMessage([fauxToolCall("read", {}, { id: "again" })], { stopReason: "toolUse" }),
		);
		await turn(chat, text("next", 200), "ok");
		expect(calls).toBe(2);
		expect(chat.faux.agentRequests).toHaveLength(8);
	});
});

// #10942: per-model compaction settings.
describe("per-model compaction overrides", () => {
	it("applies the current model's override to the blocking threshold", async () => {
		for (const key of ["faux/faux-1", "faux/other"]) {
			const chat = await open({ contextWindow: 1000 });
			await history(chat);
			// Harness-wide: blocking only above the full window; the override for faux-1 blocks above 700.
			chat.setup.settings.compaction = {
				...BLOCKING,
				reserveTokens: 0,
				modelOverrides: { [key]: { reserveTokens: 300 } },
			};
			chat.faux.summaries.push(summary());
			await turn(chat, text("u4", 200), "a4");
			expect(chat.faux.summaryRequests).toHaveLength(key === "faux/faux-1" ? 1 : 0);
		}
	});

	it("applies the request model's override on a context overflow", async () => {
		const chat = await open();
		await history(chat);
		chat.setup.settings.compaction = { ...MANUAL, modelOverrides: { "faux/faux-1": { enabled: true } } };
		chat.faux.summaries.push(summary());
		chat.faux.agent.push(failure(OVERFLOW), answer("fits"));
		const input = await chat.root.submit({ type: "input", content: text("u4", 100) }, context);
		expect((await input.wait(context)).status).toBe("done");
		expect(chat.faux.summaryRequests).toHaveLength(1);
	});

	it("applies the model's override when a compaction selects its range", async () => {
		const chat = await open();
		await history(chat);
		chat.setup.settings.compaction = {
			...MANUAL,
			keepRecentTokens: 100_000,
			modelOverrides: { "faux/faux-1": { keepRecentTokens: 150 } },
		};
		chat.faux.summaries.push(summary());
		expect((await result(chat, await chat.root.compact(undefined, context))).status).toBe("completed");
		const messages = (await chat.root.context(context)).messages;
		expect(messages.slice(1).map(userText)).toEqual([text("u3", 100), text("a3", 100)]);
	});
});

// #11771: per-conversation compaction settings.
describe("per-conversation compaction settings", () => {
	it("resolves model-specific over general, and the conversation over the harness at the same level", async () => {
		// The resolved keepRecentTokens decides how many of the six 100-token messages stay verbatim.
		const cases: {
			readonly harness: CompactionSettings;
			readonly conversation: CompactionSettings;
			readonly kept: number;
		}[] = [
			{ harness: {}, conversation: { keepRecentTokens: 350 }, kept: 4 },
			{
				harness: { modelOverrides: { "faux/faux-1": { keepRecentTokens: 250 } } },
				conversation: { keepRecentTokens: 350 },
				kept: 3,
			},
			{
				harness: { modelOverrides: { "faux/faux-1": { keepRecentTokens: 250 } } },
				conversation: { keepRecentTokens: 350, modelOverrides: { "faux/faux-1": { keepRecentTokens: 150 } } },
				kept: 2,
			},
			{
				harness: {},
				conversation: { keepRecentTokens: 350, modelOverrides: { "faux/other": { keepRecentTokens: 150 } } },
				kept: 4,
			},
		];
		for (const { harness, conversation, kept } of cases) {
			const chat = await open();
			await history(chat);
			chat.setup.settings.compaction = { ...MANUAL, ...harness };
			await chat.root.configure({ compaction: conversation }, context);
			chat.faux.summaries.push(summary());
			expect((await result(chat, await chat.root.compact(undefined, context))).status).toBe("completed");
			expect((await chat.root.context(context)).messages.slice(1)).toHaveLength(kept);
		}
	});

	it("lets the conversation's enabled: false beat the harness's model override, and its own model override beat that", async () => {
		const harness: CompactionSettings = {
			...BLOCKING,
			reserveTokens: 0,
			modelOverrides: { "faux/faux-1": { enabled: true, reserveTokens: 300 } },
		};
		const cases: { readonly conversation: CompactionSettings | null; readonly summaries: number }[] = [
			{ conversation: null, summaries: 1 },
			{ conversation: { enabled: false }, summaries: 0 },
			{ conversation: { enabled: false, modelOverrides: { "faux/faux-1": { enabled: true } } }, summaries: 1 },
		];
		for (const { conversation, summaries } of cases) {
			const chat = await open({ contextWindow: 1000 });
			await history(chat);
			chat.setup.settings.compaction = harness;
			await chat.root.configure({ compaction: conversation }, context);
			chat.faux.summaries.push(summary());
			await turn(chat, text("u4", 200), "a4");
			expect(chat.faux.summaryRequests).toHaveLength(summaries);
		}
	});

	it("skips overflow compaction when the conversation turns compaction off", async () => {
		const chat = await open();
		await history(chat);
		chat.setup.settings.compaction = { ...MANUAL, enabled: true };
		await chat.root.configure({ compaction: { enabled: false } }, context);
		chat.faux.agent.push(failure(OVERFLOW));
		const input = await chat.root.submit({ type: "input", content: text("u4", 100) }, context);
		expect((await input.wait(context)).status).toBe("unanswered");
		expect(chat.faux.summaryRequests).toHaveLength(0);
	});

	it("drops undefined fields, rejects token counts that are not integers 0 or more, and clears on null", async () => {
		const chat = await open();
		const settings: CompactionSettings = {
			keepRecentTokens: 0,
			enabled: undefined,
			modelOverrides: { "faux/faux-1": { reserveTokens: 10 } },
		};
		await chat.root.configure({ compaction: settings }, context);
		const stored = async () => (await chat.harness.snapshot(AgentDoc, chat.root.id, context))?.compaction;
		const expected = { keepRecentTokens: 0, modelOverrides: { "faux/faux-1": { reserveTokens: 10 } } };
		expect(await stored()).toStrictEqual(expected);
		for (const bad of [{ reserveTokens: -1 }, { modelOverrides: { "faux/faux-1": { backgroundTokens: 1.5 } } }]) {
			await expect(chat.root.configure({ compaction: bad }, context)).rejects.toThrow(RangeError);
		}
		// A rejected change leaves the stored settings as they were.
		expect(await stored()).toEqual(expected);
		await chat.root.configure({ compaction: null }, context);
		expect(await stored()).toBeUndefined();
	});
});
