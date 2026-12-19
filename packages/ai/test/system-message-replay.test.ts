import { Type } from "typebox";
import { IsProperties, IsSchemaObject } from "typebox/schema";
import { describe, expect, test } from "vitest";
import type { Message, SystemMessage, Tool, TranscriptContext } from "../src/types.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "../src/utils/text.ts";
import {
	collapseSystemMessages,
	declarationsEqual,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
	getToolStateChanges,
	hasNonAdditiveToolChanges,
	hasToolRedefinitions,
	normalizeContext,
	toToolDeclaration,
} from "../src/utils/transcript.ts";

function tool(name: string, description = `${name} tool`): Tool {
	return { name, description, parameters: Type.Object({}) };
}

const transcript = normalizeContext({
	messages: [
		{
			role: "system",
			content: "base",
			sections: { a: "<a>1</a>", b: "<b>1</b>" },
			toolsAdded: [tool("first")],
			timestamp: 10,
		},
		{ role: "user", content: "hello", timestamp: 11 },
		{ role: "system", content: "also do this", timestamp: 12 },
		{ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 13 } as never,
		{
			role: "system",
			content: "",
			sections: { a: "<a>2</a>", b: null, c: "<c>1</c>" },
			toolsRemoved: [{ name: "first" }],
			toolsAdded: [tool("second")],
			timestamp: 14,
		},
	],
});

describe("system message replay", () => {
	test("replays content, sections, and tools into one leading message", () => {
		const current = getCurrentSystemMessage(transcript.messages);
		expect(current).toEqual({
			role: "system",
			content: "base\n\nalso do this",
			sections: { a: "<a>2</a>", c: "<c>1</c>" },
			toolsAdded: [tool("second")],
			timestamp: 10,
		});
		expect(getCurrentSystemPrompt(transcript.messages)).toBe("base\n\nalso do this\n\n<a>2</a>\n\n<c>1</c>");
	});

	test("collapse keeps only non-system messages after the replayed head", () => {
		const collapsed = collapseSystemMessages(transcript);
		expect(collapsed.messages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
		expect(collapseSystemMessages(collapsed)).toEqual(collapsed);
	});

	test("replay of a transcript without system messages is empty", () => {
		const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
		expect(getCurrentSystemMessage(context.messages)).toBeUndefined();
		expect(getCurrentSystemPrompt(context.messages)).toBe("");
		expect(collapseSystemMessages(context).messages).toEqual(context.messages);
	});

	test("a late full patch on a transcript without a leading message replays as the prompt", () => {
		const context: TranscriptContext = normalizeContext({
			messages: [
				{ role: "user", content: "old session", timestamp: 1 },
				{
					role: "system",
					content: "",
					sections: { preamble: "You are pi." },
					toolsAdded: [tool("x")],
					timestamp: 2,
				},
			],
		});
		expect(getCurrentSystemPrompt(context.messages)).toBe("You are pi.");
		expect(collapseSystemMessages(context).messages[0]).toMatchObject({ role: "system", toolsAdded: [tool("x")] });
	});

	test("renders complete prompts and framed updates", () => {
		const leading = transcript.messages[0];
		const update = transcript.messages[4];
		if (leading?.role !== "system" || update?.role !== "system") throw new Error("expected system messages");
		expect(getSystemMessageText(leading)).toBe("base\n\n<a>1</a>\n\n<b>1</b>");
		expect(renderSystemMessageUpdate(update)).toBe(
			[
				'Updated system prompt section "a":\n\n<a>2</a>',
				'Removed system prompt section "b".',
				'Updated system prompt section "c":\n\n<c>1</c>',
			].join("\n\n"),
		);
	});

	test("keeps saved additions only when the request still contains their exact base", () => {
		const head: SystemMessage = { role: "system", content: "", sections: { rules: "- first\n- last" }, timestamp: 1 };
		const update: SystemMessage = {
			role: "system",
			content: "Also",
			sections: { rules: "- first\n- middle\n- last", note: null },
			sectionAdditions: { rules: ["- first\n".length] },
			timestamp: 2,
		};
		const { sectionAdditions: _added, ...legacy } = update;
		const full =
			'Also\n\nUpdated system prompt section "rules":\n\n- first\n- middle\n- last\n\nRemoved system prompt section "note".';
		expect(renderSystemMessageUpdate(legacy)).toBe(full);
		const inline = (...messages: Message[]) => {
			const last = normalizeContext({ messages }).messages.at(-1);
			if (last?.role !== "system") throw new Error("missing update");
			return renderSystemMessageUpdate(last);
		};
		expect(inline(head, legacy)).toBe(full);
		expect(inline(head, update)).toBe(
			'Also\n\nAdded to system prompt section "rules":\n\n- middle\n\nRemoved system prompt section "note".',
		);
		expect(inline({ ...head, sections: {} }, update)).toBe(full);
		expect(inline(head, { ...head, sections: { rules: "- replaced" } }, update)).toBe(full);
		expect(inline(head, { ...update, sections: { rules: "- changed\n- middle\n- last" } })).toContain("- changed");
		expect(update.sectionAdditions).toEqual({ rules: ["- first\n".length] });
		const first = "- first\n".length;
		const second = "- first\n- middle\n".length;
		for (const offsets of [
			[first, first, second],
			[second, first],
		]) {
			const changed = {
				...update,
				sections: { rules: "- first\n- middle\n- extra\n- last" },
				sectionAdditions: { rules: offsets },
			};
			expect(inline(head, changed)).toContain(`Updated system prompt section "rules":\n\n${changed.sections.rules}`);
		}
	});

	test("normalizes the legacy prompt and tool fields into a leading system message", () => {
		const messages: Message[] = [{ role: "user", content: "hi", timestamp: 1 }];
		expect(normalizeContext({ messages })).toEqual({ messages });
		expect(normalizeContext({ systemPrompt: "", tools: [], messages })).toEqual({ messages });
		expect(normalizeContext({ systemPrompt: "be brief", tools: [tool("a")], messages }).messages).toEqual([
			{ role: "system", content: "be brief", toolsAdded: [tool("a")], timestamp: 0 },
			...messages,
		]);
	});

	test("compares tool declarations without executable or undefined fields", () => {
		const executable = { ...tool("a"), constrainedSampling: undefined, execute: () => {} } as Tool;
		expect(declarationsEqual(executable, tool("a"))).toBe(true);
		expect(declarationsEqual(tool("a"), tool("a", "changed"))).toBe(false);
		expect(declarationsEqual(tool("a"), { ...tool("a"), constrainedSampling: false })).toBe(false);
	});

	test("changing only schema key order does not redeclare a tool", () => {
		const before = { ...tool("read"), parameters: { type: "object", properties: {} } };
		const after = { ...before, parameters: { properties: {}, type: "object" } };
		expect(declarationsEqual(before, after)).toBe(true);
		expect(getToolStateChanges([before], [after])).toEqual({ toolsAdded: [], toolsRemoved: [] });
	});

	test("compares live schema metadata as persisted JSON, including omitted fields and sparse arrays", () => {
		const examples: unknown[] = [undefined, Symbol("ignored"), Number.NaN];
		examples[4] = { toJSON: (key: string) => key };
		const live = {
			...tool("read"),
			parameters: {
				type: "object",
				[Symbol("metadata")]: true,
				unused: undefined,
				render: () => "not persisted",
				examples,
				properties: { path: { type: "string", description: undefined } },
			},
		};
		const saved = toToolDeclaration(live);
		expect(saved.parameters).toEqual({
			type: "object",
			examples: [null, null, null, null, "4"],
			properties: { path: { type: "string" } },
		});
		expect(declarationsEqual(live, saved)).toBe(true);
		expect(declarationsEqual(saved, live)).toBe(true);
		expect(getToolStateChanges([saved], [live]).toolsAdded).toEqual([]);
		live.parameters.properties.path.type = "integer";
		expect(getToolStateChanges([saved], [live]).toolsAdded).toEqual([toToolDeclaration(live)]);
	});

	test("replays a same-name definition update in place while removing and appending other tools", () => {
		const previous = [tool("a"), tool("b"), tool("c")];
		const current = [tool("b", "changed"), tool("c"), tool("d")];
		const changes = getToolStateChanges(previous, current);
		const replay = normalizeContext({
			tools: previous,
			messages: [
				{ role: "user", content: "before the update", timestamp: 1 },
				{ role: "system", content: "", ...changes, timestamp: 2 },
			],
		});
		expect(getCurrentTools(replay.messages)).toEqual(current);
		expect(changes).toEqual({
			toolsAdded: [tool("b", "changed"), tool("d")],
			toolsRemoved: [{ name: "a" }],
		});
		expect(getToolStateChanges([tool("a")], [tool("a")])).toEqual({ toolsAdded: [], toolsRemoved: [] });
	});

	test("tool changes compare against the last duplicate definition but preserve array order", () => {
		const changes = getToolStateChanges(
			[tool("a", "old"), tool("b"), tool("a", "last")],
			[tool("a", "last"), tool("c"), tool("a", "old")],
		);
		expect(changes).toEqual({
			toolsAdded: [tool("c"), tool("a", "old")],
			toolsRemoved: [{ name: "b" }],
		});
	});

	test("added declarations have independent schema snapshots even for repeated tool objects", () => {
		const value = Object.assign(Type.String(), { description: "original" });
		const parameters = Type.Object({ value });
		const executable = { ...tool("a"), parameters };
		const changes = getToolStateChanges([], [executable, executable]);
		const first = changes.toolsAdded[0].parameters;
		if (!IsProperties(first) || !IsSchemaObject(first.properties.value)) throw new Error("expected value schema");
		Object.assign(first.properties.value, { description: "changed" });
		expect(changes.toolsAdded[1].parameters).toHaveProperty("properties.value.description", "original");
		expect(value.description).toBe("original");
	});

	test("detects non-additive tool history and redefinitions", () => {
		expect(hasNonAdditiveToolChanges(transcript.messages)).toBe(true);
		expect(hasToolRedefinitions(transcript.messages)).toBe(false);
		const additive = normalizeContext({
			messages: [
				{ role: "system", content: "", toolsAdded: [tool("a")], timestamp: 1 },
				{ role: "system", content: "", toolsAdded: [tool("b")], timestamp: 2 },
			],
		});
		expect(hasNonAdditiveToolChanges(additive.messages)).toBe(false);
		const redeclared = normalizeContext({
			messages: [
				{ role: "system", content: "", toolsAdded: [tool("a")], timestamp: 1 },
				{ role: "system", content: "", toolsAdded: [tool("a", "changed")], timestamp: 2 },
			],
		});
		expect(hasNonAdditiveToolChanges(redeclared.messages)).toBe(true);
		expect(hasToolRedefinitions(redeclared.messages)).toBe(true);
	});
});
