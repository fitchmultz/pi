import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	getSystemMessageText,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, test } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	buildSystemPromptSections,
	buildSystemPromptState,
	diffSystemPromptSections,
	GPT_6_2_MODEL_GUIDANCE,
	isGpt62Model,
} from "../src/core/system-prompt.ts";
import type { ExtensionFactory } from "../src/index.ts";
import { claudeSonnet45 } from "./fixtures/models.ts";
import { createHarness } from "./suite/harness.ts";

describe("system prompt updates", () => {
	test("declares the prompt and tools once and reuses them across resume", async () => {
		const harness = await createHarness();
		try {
			harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await harness.session.prompt("one");
			await harness.session.prompt("two");
			const systemEntries = harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "message" && entry.message.role === "system");
			expect(systemEntries).toHaveLength(1);
			expect(harness.session.messages.map((message) => message.role)).toEqual([
				"system",
				"user",
				"assistant",
				"user",
				"assistant",
			]);
			const head = harness.session.messages[0];
			if (head?.role !== "system") throw new Error("expected system message");
			expect(head.content).toBe("");
			expect(Object.keys(head.sections ?? {})).toEqual([
				"preamble",
				"tools",
				"rules",
				"docs",
				"model",
				"cwd",
				"host",
			]);
			expect(head.toolsAdded?.map((tool) => tool.name)).toEqual(["read", "bash", "edit", "write"]);
			expect(getSystemMessageText(head)).toBe(harness.session.systemPrompt);
		} finally {
			harness.cleanup();
		}
	});

	test("names the request's model and patches only that section after a model switch", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One" },
				{ id: "faux-2", name: "Two" },
			],
		});
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses(
				["first", "second"].map((text) => (providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage(text);
				}),
			);
			const { provider } = harness.getModel("faux-1")!;
			await harness.session.prompt("one");
			const head = requests[0]?.messages[0];
			if (head?.role !== "system") throw new Error("expected system message");
			expect(head.sections?.model).toBe(
				`<model>\nYou are powered by the model One (id: faux-1, provider: ${provider}).\n</model>`,
			);

			await harness.session.setModel(harness.getModel("faux-2")!);
			expect(harness.session.systemPrompt).toContain("You are powered by the model Two (id: faux-2");
			await harness.session.prompt("two");
			const update = requests[1]?.messages.filter((message) => message.role === "system").at(-1);
			expect(update?.sections).toEqual({
				model: `<model>\nYou are powered by the model Two (id: faux-2, provider: ${provider}).\n</model>`,
			});
			expect(getCurrentSystemPrompt(harness.session.messages)).toBe(harness.session.systemPrompt);
		} finally {
			harness.cleanup();
		}
	});

	test("before_agent_start sees the model of the request after a model switch", async () => {
		const seen: { prompt: string; options: string | undefined; ctx: string }[] = [];
		const extension: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", (event, ctx) => {
				seen.push({
					prompt: event.systemPrompt,
					options: event.systemPromptOptions.model?.id,
					ctx: ctx.getSystemPrompt(),
				});
				// Extensions that extend the prompt send the text they were given.
				return { systemPrompt: `${event.systemPrompt}\nextended` };
			});
		};
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One" },
				{ id: "faux-2", name: "Two" },
			],
			extensionFactories: [extension],
		});
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("ok");
				},
			]);
			await harness.session.setModel(harness.getModel("faux-2")!);
			await harness.session.prompt("which model?");
			const named = "You are powered by the model Two (id: faux-2";
			expect(seen[0]?.prompt).toContain(named);
			expect(seen[0]?.options).toBe("faux-2");
			expect(seen[0]?.ctx).toContain(named);
			const head = requests[0]?.messages[0];
			if (head?.role !== "system") throw new Error("expected system message");
			expect(head.content).toContain(named);
			expect(head.content).not.toContain("model One");
		} finally {
			harness.cleanup();
		}
	});

	// #11495
	test("does not patch the prompt when the active tools are only reordered", async () => {
		const harness = await createHarness();
		try {
			harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await harness.session.prompt("one");
			const before = harness.session.getActiveToolNames();
			harness.session.setActiveToolsByName([...before].reverse());
			expect(harness.session.getActiveToolNames()).toEqual(before);
			await harness.session.prompt("two");
			const systemMessages = harness.session.messages.filter((message) => message.role === "system");
			expect(systemMessages).toHaveLength(1);
		} finally {
			harness.cleanup();
		}
	});

	test("opens a transcript without a system message and declares the prompt on the first request", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-system-prompt-migration-"));
		try {
			const sessionManager = SessionManager.inMemory(tempDir);
			sessionManager.appendMessage({ role: "user", content: "existing", timestamp: 1 });
			const created = await createAgentSession({
				cwd: tempDir,
				agentDir: join(tempDir, "agent"),
				model: claudeSonnet45,
				settingsManager: SettingsManager.inMemory(),
				sessionManager,
				noTools: "all",
			});
			try {
				// Nothing is synthesized or persisted until a request needs it.
				expect(created.session.messages.map((message) => message.role)).toEqual(["user"]);
				expect(sessionManager.buildSessionContext().messages.map((message) => message.role)).toEqual(["user"]);
				expect(getCurrentSystemMessage(created.session.messages)).toBeUndefined();
			} finally {
				created.session.dispose();
			}
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("diffs sections into a patch", () => {
		const previous = buildSystemPromptSections({ cwd: "/tmp", sections: { plan_mode: "Plan only." } });
		const current = buildSystemPromptSections({ cwd: "/tmp", sections: { plan_mode: "Implementation allowed." } });
		expect(diffSystemPromptSections(previous, current)).toEqual({
			plan_mode: "<plan_mode>\nImplementation allowed.\n</plan_mode>",
		});
		expect(diffSystemPromptSections(previous, previous)).toBeUndefined();
		expect(diffSystemPromptSections(previous, buildSystemPromptSections({ cwd: "/tmp" }))).toEqual({
			plan_mode: null,
		});
	});

	test("keeps the preamble untagged and replaces it like any section", () => {
		const previous = buildSystemPromptSections({ customPrompt: "You are A.", cwd: "/tmp" });
		const current = buildSystemPromptSections({ customPrompt: "You are B.", cwd: "/tmp" });
		expect(previous.preamble).toBe("You are A.");
		expect(diffSystemPromptSections(previous, current)).toEqual({ preamble: "You are B." });

		expect(buildSystemPromptState({ forceSystemPrompt: "Exact prompt.", cwd: "/tmp" })).toEqual({
			content: "Exact prompt.",
		});
		expect(buildSystemPromptState({ cwd: "/tmp" })).toEqual({
			content: "",
			sections: buildSystemPromptSections({ cwd: "/tmp" }),
		});
		expect(() => buildSystemPromptSections({ cwd: "/tmp", sections: { preamble: "x" } })).toThrow(
			"Invalid system prompt section name",
		);
	});

	test("a forced prompt is sent as the leading prompt for the run and never recorded", async () => {
		let turn = 0;
		const extension: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", (event) => {
				if (++turn === 3) event.systemPromptOptions.sections.plan_mode = "Plan only.";
				return turn === 2 || turn === 3 ? { systemPrompt: "Exact prompt." } : undefined;
			});
		};
		const harness = await createHarness({ extensionFactories: [extension] });
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses(
				["one", "two", "three", "four"].map((text) => (providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage(text);
				}),
			);
			for (const text of ["one", "two", "three", "four"]) await harness.session.prompt(text);
			const systemMessages = requests.map((request) =>
				request.messages.filter((message) => message.role === "system"),
			);
			// Forced turns collapse to one leading message; the unforced fourth turn passes the
			// recorded head and both plan_mode patches through.
			expect(systemMessages.map((messages) => messages.length)).toEqual([1, 1, 1, 3]);

			const forced = systemMessages[1]?.at(-1);
			expect(forced).toEqual({
				role: "system",
				content: "Exact prompt.",
				toolsAdded: systemMessages[0]?.[0]?.toolsAdded,
				timestamp: systemMessages[0]?.[0]?.timestamp,
			});
			expect(systemMessages[2]?.at(-1)).toEqual(forced);
			expect(getCurrentSystemPrompt(requests[2]!.messages)).toBe("Exact prompt.");
			expect(requests[2]!.messages.map((message) => message.role)).toEqual([
				"system",
				"user",
				"assistant",
				"user",
				"assistant",
				"user",
			]);

			// The transcript only records the structured sections, never the forced text.
			const recorded = harness.session.messages.flatMap((message) =>
				message.role === "system" ? [message.sections] : [],
			);
			expect(recorded).toEqual([
				systemMessages[0]?.[0]?.sections,
				{ plan_mode: "<plan_mode>\nPlan only.\n</plan_mode>" },
				{ plan_mode: null },
			]);
			expect(getCurrentSystemPrompt(harness.session.messages)).toBe(harness.session.systemPrompt);
		} finally {
			harness.cleanup();
		}
	});

	test("setActiveTools emits prompt sections and tool changes before the next request", async () => {
		const extension: ExtensionFactory = (pi) => {
			for (const name of ["first", "second"]) {
				pi.registerTool({
					name,
					label: name,
					description: `${name} description`,
					promptSnippet: `${name} prompt snippet`,
					promptGuidelines: [`Use ${name} carefully.`],
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
				});
			}
		};
		const harness = await createHarness({ extensionFactories: [extension], initialActiveToolNames: ["first"] });
		try {
			// Faux response callbacks swallow thrown assertions, so capture and assert afterwards.
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("first");
				},
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage([fauxToolCall("first", {})], { stopReason: "toolUse" });
				},
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("second");
				},
			]);
			await harness.session.prompt("first");
			harness.session.setActiveToolsByName(["second"]);
			await harness.session.prompt("second");
			expect(requests).toHaveLength(3);

			expect(Object.keys(requests[0] ?? {})).toEqual(["messages"]);
			const initial = requests[0]?.messages[0];
			if (initial?.role !== "system") throw new Error("expected initial system message");
			expect(initial.toolsAdded?.map((value) => value.name)).toEqual(["first", "second"]);
			expect(initial.sections?.tools).toContain("first prompt snippet");

			const update = requests[1]?.messages.filter((message) => message.role === "system").at(-1);
			expect(update).toEqual({
				role: "system",
				content: "",
				sections: { tools: expect.stringContaining("second prompt snippet"), rules: expect.any(String) },
				toolsRemoved: [{ name: "first" }],
				timestamp: expect.any(Number),
			});
			expect(update?.sections?.tools).not.toContain("first prompt snippet");
			expect(update?.sections?.rules).not.toContain("Use first carefully.");

			const result = requests[2]?.messages.filter((message) => message.role === "toolResult").at(-1);
			expect(result).toMatchObject({ role: "toolResult", toolName: "first", isError: true });

			const current = getCurrentSystemMessage(harness.session.messages);
			expect(current?.toolsAdded?.map((value) => value.name)).toEqual(["second"]);
			expect(getSystemMessageText(current!)).toBe(harness.session.systemPrompt);
		} finally {
			harness.cleanup();
		}
	});

	test("setActiveTools in before_agent_start controls the same request", async () => {
		const extension: ExtensionFactory = (pi) => {
			for (const name of ["first", "second"]) {
				pi.registerTool({
					name,
					label: name,
					description: `${name} description`,
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
				});
			}
			let turn = 0;
			pi.on("before_agent_start", () => {
				if (turn++ === 1) pi.setActiveTools(["second"]);
			});
		};
		const harness = await createHarness({ extensionFactories: [extension], initialActiveToolNames: ["first"] });
		try {
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("first");
				},
				(providerContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("second");
				},
			]);
			await harness.session.prompt("first");
			await harness.session.prompt("second");
			expect(requests).toHaveLength(2);
			const update = requests[1]?.messages.filter((message) => message.role === "system").at(-1);
			expect(update?.toolsRemoved).toEqual([{ name: "first" }]);
			expect(update?.toolsAdded).toBeUndefined();
			expect(harness.session.getActiveToolNames()).toEqual(["second"]);
		} finally {
			harness.cleanup();
		}
	});

	test("keeps tool declarations stable across a session JSON round-trip", async () => {
		const executableTool: AgentTool = {
			name: "plain",
			label: "Plain",
			description: "Plain tool",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: {} }),
		};
		const harness = await createHarness({ tools: [executableTool], initialActiveToolNames: ["plain"] });
		try {
			harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await harness.session.prompt("one");
			const head = harness.session.messages[0];
			if (head?.role !== "system") throw new Error("expected system message");
			const declaration = head.toolsAdded?.[0];
			if (!declaration) throw new Error("expected tool declaration");
			expect(Object.hasOwn(declaration, "constrainedSampling")).toBe(false);
			expect(Object.hasOwn(declaration, "execute")).toBe(false);

			// Simulate a resume: the persisted JSON must replay to the same declarations.
			harness.session.agent.state.messages = JSON.parse(JSON.stringify(harness.session.messages));
			await harness.session.prompt("two");
			expect(harness.session.messages.filter((message) => message.role === "system")).toHaveLength(1);
		} finally {
			harness.cleanup();
		}
	});

	test("applies model_guidance and omits generic conciseness only for GPT-6.2 models", () => {
		expect(isGpt62Model("gpt-6.2-astra")).toBe(true);
		expect(isGpt62Model("gpt-6.3-astra")).toBe(true);
		expect(isGpt62Model("openai/gpt-6.3-astra")).toBe(true);
		expect(isGpt62Model("gpt-6.2-sol")).toBe(true);
		expect(isGpt62Model("openai/gpt-6.2-sol")).toBe(true);
		expect(isGpt62Model("gpt-6.1-sol")).toBe(false);
		expect(isGpt62Model("gemini-4-neon")).toBe(false);
		expect(isGpt62Model("claude-opus-5-5")).toBe(false);
		expect(isGpt62Model(undefined)).toBe(false);

		const baseline = buildSystemPromptSections({ cwd: "/tmp" });
		const gemini = buildSystemPromptSections({
			cwd: "/tmp",
			model: { id: "gemini-4-neon", name: "Gemini 4 Neon", provider: "google" },
		});
		const claude = buildSystemPromptSections({
			cwd: "/tmp",
			model: { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" },
		});
		expect(gemini.model_guidance).toBeUndefined();
		expect(claude.model_guidance).toBeUndefined();
		expect(gemini.rules).toBe(baseline.rules);
		expect(claude.rules).toBe(baseline.rules);
		expect(baseline.model_guidance).toBeUndefined();
		expect(baseline.rules).toContain("Be concise in your responses");

		const astra = buildSystemPromptSections({
			cwd: "/tmp",
			model: { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai" },
		});
		const sol = buildSystemPromptSections({
			cwd: "/tmp",
			model: { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", provider: "openai" },
		});
		expect(astra.model_guidance).toBe(`<model_guidance>\n${GPT_6_2_MODEL_GUIDANCE}\n</model_guidance>`);
		expect(sol.model_guidance).toBe(astra.model_guidance);
		expect(astra.rules).not.toContain("Be concise in your responses");
		expect(sol.rules).toBe(astra.rules);
		expect(Object.keys(diffSystemPromptSections(astra, sol) ?? {})).toEqual(["model"]);

		const enterGpt62 = diffSystemPromptSections(gemini, sol);
		expect(enterGpt62?.model_guidance).toBe(sol.model_guidance);
		expect(enterGpt62?.rules).toBe(sol.rules);

		const leaveGpt62 = diffSystemPromptSections(sol, gemini);
		expect(leaveGpt62?.model_guidance).toBeNull();
		expect(leaveGpt62?.rules).toBe(gemini.rules);

		const customPromptSections = buildSystemPromptSections({
			cwd: "/tmp",
			customPrompt: "Custom instructions.",
			model: { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", provider: "openai" },
		});
		expect(customPromptSections.model_guidance).toBeUndefined();

		const overridden = buildSystemPromptSections({
			cwd: "/tmp",
			model: { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", provider: "openai" },
			sections: { model_guidance: "Custom guidance." },
		});
		expect(overridden.model_guidance).toBe("<model_guidance>\nCustom guidance.\n</model_guidance>");
	});

	test("diffs GPT-6.2 model_guidance cleanly across mid-session model switches", async () => {
		const harness = await createHarness();
		try {
			const originalModel = harness.session.model;
			if (!originalModel) throw new Error("expected initial faux model");
			const gpt62Model = { ...originalModel, id: "gpt-6.2-sol" };
			const gpt62Astra = { ...originalModel, id: "gpt-6.2-astra" };
			harness.setResponses([
				fauxAssistantMessage("turn 1"),
				fauxAssistantMessage("turn 2"),
				fauxAssistantMessage("turn 3"),
				fauxAssistantMessage("turn 4"),
			]);

			await harness.session.prompt("start on baseline");
			expect(harness.session.messages.filter((message) => message.role === "system")).toHaveLength(1);
			expect(harness.session.systemPrompt).not.toContain("<model_guidance>");

			// Switching into GPT-6.2 appends a mid-conversation system update without mutating the leading message.
			harness.session.agent.state.model = gpt62Model;
			expect(harness.session.systemPrompt).toContain("<model_guidance>");
			await harness.session.prompt("switch to gpt-6.2-sol");
			const afterEnter = harness.session.messages.filter((message) => message.role === "system");
			expect(afterEnter).toHaveLength(2);
			expect(afterEnter[0]?.sections?.model_guidance).toBeUndefined();
			expect(afterEnter[1]?.sections?.model_guidance).toContain(GPT_6_2_MODEL_GUIDANCE);

			// Switching between GPT-6.2 models updates only the model section without re-emitting model_guidance or rules.
			harness.session.agent.state.model = gpt62Astra;
			await harness.session.prompt("switch to gpt-6.2-astra");
			const afterAstra = harness.session.messages.filter((message) => message.role === "system");
			expect(afterAstra).toHaveLength(3);
			expect(Object.keys(afterAstra[2]?.sections ?? {})).toEqual(["model"]);
			expect(afterAstra[2]?.sections?.model).toContain("gpt-6.2-astra");

			// Switching back out of GPT-6.2 removes model_guidance and restores baseline rules.
			harness.session.agent.state.model = originalModel;
			await harness.session.prompt("switch back");
			const afterLeave = harness.session.messages.filter((message) => message.role === "system");
			expect(afterLeave).toHaveLength(4);
			expect(afterLeave[3]?.sections?.model_guidance).toBeNull();
			expect(afterLeave[3]?.sections?.rules).toContain("Be concise in your responses");
		} finally {
			harness.cleanup();
		}
	});

	test("refreshes event.systemPrompt after a prior before_agent_start handler switches models", async () => {
		let switchedToGpt62: Awaited<ReturnType<typeof createHarness>>["session"]["model"];
		const switchModelExtension: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", async () => {
				if (switchedToGpt62) await pi.setModel(switchedToGpt62);
			});
		};
		const forcePromptExtension: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", async (event) => ({
				systemPrompt: `${event.systemPrompt}\n\n[forced-tail]`,
			}));
		};
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "Baseline" },
				{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
			],
			extensionFactories: [switchModelExtension, forcePromptExtension],
		});
		try {
			switchedToGpt62 = harness.getModel("gpt-6.2-sol");
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("done");
				},
			]);
			await harness.session.prompt("hello");
			const promptText = getCurrentSystemPrompt(requests[0]?.messages ?? []);
			expect(promptText).toContain("gpt-6.2-sol");
			expect(promptText).toContain("<model_guidance>");
			expect(promptText).toContain("[forced-tail]");
			expect(promptText).not.toContain("faux-1");
		} finally {
			harness.cleanup();
		}
	});

	test("projects the physical routed model's identity and GPT-6.2 guidance onto virtual-model requests without mutating the saved selection", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "Baseline" },
				{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
			],
		});
		try {
			const baseline = harness.getModel("faux-1")!;
			const gpt62 = harness.getModel("gpt-6.2-sol")!;
			let routeTarget = gpt62;
			harness.session.modelRuntime.registerVirtualModel({
				provider: "router",
				id: "auto",
				name: "Auto Router",
				route: () => ({ model: routeTarget, thinkingLevel: "off" }),
			});
			const virtualModel = harness.session.modelRuntime.getModel("router", "auto")!;
			await harness.session.setModel(virtualModel);

			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("routed turn 1");
				},
				(providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("routed turn 2");
				},
			]);

			await harness.session.prompt("first routed turn");
			const firstPrompt = getCurrentSystemPrompt(requests[0]?.messages ?? []);
			expect(firstPrompt).toContain("gpt-6.2-sol");
			expect(firstPrompt).toContain("<model_guidance>");
			expect(firstPrompt).not.toContain("id: auto, provider: router");
			expect(harness.session.model?.id).toBe("auto");
			expect(harness.session.model?.provider).toBe("router");

			routeTarget = baseline;
			await harness.session.prompt("second routed turn");
			const secondPrompt = getCurrentSystemPrompt(requests[1]?.messages ?? []);
			expect(secondPrompt).toContain("faux-1");
			expect(secondPrompt).not.toContain("<model_guidance>");
			expect(harness.session.model?.id).toBe("auto");
		} finally {
			harness.cleanup();
		}
	});

	test("applies routed model prompt after pending turn system updates when switching from physical to virtual mid-conversation", async () => {
		const harness = await createHarness({
			models: [
				{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
				{ id: "faux-1", name: "Baseline" },
			],
		});
		try {
			const gpt62 = harness.getModel("gpt-6.2-sol")!;
			await harness.session.setModel(gpt62);
			harness.session.modelRuntime.registerVirtualModel({
				provider: "router",
				id: "auto",
				name: "Auto Router",
				route: () => ({ model: gpt62, thinkingLevel: "off" }),
			});
			const virtualModel = harness.session.modelRuntime.getModel("router", "auto")!;

			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("physical turn 1");
				},
				(providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("virtual turn 2");
				},
			]);

			await harness.session.prompt("first physical turn");
			expect(getCurrentSystemPrompt(requests[0]?.messages ?? [])).toContain("<model_guidance>");

			// Switching from physical gpt-6.2-sol to virtual router/auto records a turn system update that drops
			// model_guidance for router/auto; the request-only routed patch must apply after it.
			await harness.session.setModel(virtualModel);
			await harness.session.prompt("second turn via virtual router");
			const secondPrompt = getCurrentSystemPrompt(requests[1]?.messages ?? []);
			expect(secondPrompt).toContain("gpt-6.2-sol");
			expect(secondPrompt).toContain("<model_guidance>");
			expect(secondPrompt).not.toContain("id: auto, provider: router");
		} finally {
			harness.cleanup();
		}
	});
});
