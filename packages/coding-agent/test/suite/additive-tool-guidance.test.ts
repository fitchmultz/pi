import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	collapseSystemMessages,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getSystemMessageText,
	normalizeContext,
	renderSystemMessageUpdate,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, test } from "vitest";
import { convertToLlm } from "../../src/core/messages.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import {
	buildSystemPromptSections,
	buildSystemPromptUpdate,
	normalizeBuildSystemPromptOptions,
} from "../../src/core/system-prompt.ts";
import { createToolSearchExtension } from "../../src/extensions/tool-search/index.ts";
import { createHarness } from "./harness.ts";

test("tool_search adds only new guidance in place, including after removal and reload", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tool-guidance-"));
	const h = await createHarness({
		sessionManager: SessionManager.create(dir, dir),
		initialActiveToolNames: ["tool_search"],
		extensionFactories: [
			createToolSearchExtension(),
			(pi) => {
				pi.registerTool({
					name: "forecast",
					label: "Forecast",
					description: "Weather forecast",
					exposure: "deferred",
					promptSnippet: "Get the forecast",
					promptGuidelines: ["Use local time.", "Include °C."],
					parameters: Type.Object({ city: Type.String() }),
					execute: async () => ({ content: [], details: {} }),
				});
				pi.on("before_agent_start", (event) => {
					event.systemPromptOptions.promptGuidelines.push("Keep replies short.");
				});
			},
		],
	});
	try {
		const requests: TranscriptContext[] = [];
		const search = () =>
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "forecast" }), { stopReason: "toolUse" });
		const done = (context: TranscriptContext) => {
			requests.push(context);
			return fauxAssistantMessage("done");
		};
		h.setResponses([search(), done, done, search(), done]);
		await h.session.prompt("Load forecast");
		h.session.setActiveToolsByName(["tool_search"]);
		await h.session.prompt("Remove forecast");
		await h.session.prompt("Load again");
		expect(requests).toHaveLength(3);
		const [head, added, removed, reloaded] = requests[2].messages.filter((message) => message.role === "system");
		expect(requests[0].messages.at(-2)?.role).toBe("toolResult");
		expect(requests[0].messages.at(-1)).toEqual(added);
		expect(added.toolsAdded?.map((tool) => tool.name)).toEqual(["forecast"]);
		expect(added.sections?.tools).toContain("- tool_search:");
		expect(added.sections?.rules).toContain("- Include °C.\n- Keep replies short.\n- Show file paths");
		const expected = [
			'Added to system prompt section "tools":\n\n- forecast: Get the forecast',
			'Added to system prompt section "rules":\n\n- Use local time.\n- Include °C.',
		].join("\n\n");
		expect(renderSystemMessageUpdate(added)).toBe(expected);
		expect(renderSystemMessageUpdate(reloaded)).toBe(expected);
		expect(removed.toolsRemoved).toEqual([{ name: "forecast" }]);
		const headTools = head.sections?.tools ?? "";
		const headRules = head.sections?.rules ?? "";
		expect(renderSystemMessageUpdate(removed)).toBe(
			`Updated system prompt section "tools":\n\n${headTools}\n\nUpdated system prompt section "rules":\n\n${headRules}`,
		);

		const sessionFile = h.sessionManager.getSessionFile();
		if (sessionFile === undefined) {
			throw new Error("Expected session file");
		}
		const restored = SessionManager.open(sessionFile, dir);
		const replay = normalizeContext({ messages: convertToLlm(restored.buildSessionContext().messages) });
		const saved = replay.messages.filter((message) => message.role === "system");
		expect(saved).toEqual([head, added, removed, reloaded]);
		expect(saved.slice(1).map(renderSystemMessageUpdate)).toEqual([
			expected,
			renderSystemMessageUpdate(removed),
			expected,
		]);
		const full = getCurrentSystemPrompt(replay.messages);
		expect(full).toBe(getCurrentSystemPrompt(requests[2].messages));
		expect(full).toContain(added.sections?.rules);
		const collapsed = collapseSystemMessages(replay).messages[0];
		if (collapsed.role !== "system") {
			throw new Error("missing collapsed prompt");
		}
		expect(getSystemMessageText(collapsed)).toBe(full);
		restored.appendCompaction("summary", null, 100);
		const compacted = restored.buildSessionContext().messages;
		expect(getCurrentSystemPrompt(compacted)).toBe(full);
		expect(compacted[0]).not.toHaveProperty("sectionAdditions");
	} finally {
		h.cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("context_with_system turning a new bullet into a continuation sends the full rule", async () => {
	let run = 0;
	const h = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.on("before_agent_start", (event) => {
					const guidelines = ++run === 1 ? ["Old"] : ["Old", "New"];
					event.systemPromptOptions.promptGuidelines.splice(
						0,
						event.systemPromptOptions.promptGuidelines.length,
						...guidelines,
					);
				});
				pi.on("context_with_system", ({ messages }) => {
					for (const message of messages) {
						if (
							message.role === "system" &&
							typeof message.sections?.rules === "string" &&
							message.sections.rules !== ""
						) {
							message.sections.rules = message.sections.rules.replace("- New", "  continuation");
						}
					}
				});
			},
		],
	});
	try {
		const requests: TranscriptContext[] = [];
		h.setResponses([
			fauxAssistantMessage("one"),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("two");
			},
		]);
		await h.session.prompt("one");
		await h.session.prompt("two");
		const update = requests[0].messages.findLast((message) => message.role === "system");
		if (!update) {
			throw new Error("Expected system update message");
		}
		expect(renderSystemMessageUpdate(update)).toContain("- Old\n  continuation");
		const saved = h.session.messages.findLast((message) => message.role === "system");
		if (!saved) {
			throw new Error("Expected saved system message");
		}
		expect(renderSystemMessageUpdate(saved)).toBe('Added to system prompt section "rules":\n\n- New');
	} finally {
		h.cleanup();
	}
});

test("only whole insertions into generated lists use the short form", () => {
	const options = normalizeBuildSystemPromptOptions({
		cwd: "/project",
		selectedTools: ["first", "last"],
		toolSnippets: { first: "One", middle: "Two", last: "Three", extra: "Four" },
		toolGuidelines: { first: ["First"], last: ["Last"], middle: ["Middle"], extra: ["Extra"] },
	});
	const previous = buildSystemPromptSections(options);
	options.selectedTools = ["first", "middle", "last", "extra"];
	const additions = buildSystemPromptUpdate(previous, options);
	if (!additions) {
		throw new Error("Expected system prompt additions");
	}
	expect(renderSystemMessageUpdate(additions)).toBe(
		'Added to system prompt section "tools":\n\n- middle: Two\n- extra: Four\n\nAdded to system prompt section "rules":\n\n- Middle\n- Extra',
	);
	const full = (name: string) => {
		const update = buildSystemPromptUpdate(previous, options);
		if (!update) {
			throw new Error("Expected system prompt update");
		}
		expect(renderSystemMessageUpdate(update)).toContain(
			`Updated system prompt section "${name}":\n\n${buildSystemPromptSections(options)[name]}`,
		);
	};
	options.selectedTools = ["last", "middle", "first", "extra"];
	full("tools");
	full("rules");
	options.selectedTools = ["first", "last", "extra"];
	options.toolSnippets.first = "Changed";
	options.toolGuidelines.extra = ["Line one\n- continuation"];
	full("tools");
	full("rules");
	options.sections.rules = "First";
	full("rules");
	options.sections.tools = previous.tools
		.slice("<tools>\n".length, -"\n</tools>".length)
		.replace("- last", "- fake\n- last");
	full("tools");
});
