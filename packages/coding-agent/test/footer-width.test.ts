import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { handleBillingResponse } from "../src/core/billing.ts";
import type { ReadonlyFooterDataProvider } from "../src/core/footer-data-provider.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { FooterComponent, formatCwdForFooter } from "../src/modes/interactive/components/footer.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness } from "./suite/harness.ts";

type AssistantUsage = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { total: number };
};

function createSession(options: {
	sessionName: string;
	modelId?: string;
	provider?: string;
	reasoning?: boolean;
	thinkingLevel?: string;
	usage?: AssistantUsage;
	branchUsage?: AssistantUsage;
	compactionUsage?: AssistantUsage;
	toolUsage?: AssistantUsage;
	usingSubscription?: boolean;
	routedModel?: { model: { id: string }; thinkingLevel?: string };
}): AgentSession {
	const usage = options.usage;
	const entries: Array<Record<string, unknown>> = [];

	if (usage !== undefined) {
		entries.push({
			type: "message",
			message: {
				role: "assistant",
				usage,
			},
		});
	}

	if (options.branchUsage !== undefined) {
		entries.push({
			type: "branch_summary",
			usage: options.branchUsage,
		});
	}

	if (options.compactionUsage !== undefined) {
		entries.push({
			type: "compaction",
			usage: options.compactionUsage,
		});
	}

	if (options.toolUsage !== undefined) {
		entries.push({
			type: "message",
			message: {
				role: "toolResult",
				usage: options.toolUsage,
			},
		});
	}

	const model = {
		api: options.provider === "radius" ? "pi-messages" : "test",
		id: options.modelId ?? "test-model",
		provider: options.provider ?? "test",
		contextWindow: 200_000,
		reasoning: options.reasoning ?? false,
	};
	const session = {
		state: {
			model,
			thinkingLevel: options.thinkingLevel ?? "off",
		},
		sessionManager: {
			getEntries: () => entries,
			getEntryCount: () => entries.length,
			getSessionId: () => "test-session",
			getLeafId: () => null,
			getSessionName: () => options.sessionName,
			getCwd: () => "/tmp/project",
		},
		getContextUsage: () => ({ contextWindow: 200_000, percent: 12.3 }),
		routedModel: options.routedModel,
		modelRuntime: {
			isUsingSubscription: () => options.usingSubscription ?? false,
		},
	};

	return session as unknown as AgentSession;
}

function createFooterData(providerCount: number): ReadonlyFooterDataProvider {
	const provider = {
		getGitBranch: () => "main",
		getExtensionStatuses: () => new Map<string, string>(),
		getAvailableProviderCount: () => providerCount,
		onBranchChange: (callback: () => void) => {
			void callback;
			return () => {};
		},
	};

	return provider;
}

describe("formatCwdForFooter", () => {
	it("does not abbreviate sibling paths that share the home prefix", () => {
		expect(formatCwdForFooter("/home/user2", "/home/user")).toBe("/home/user2");
	});

	it("abbreviates the home directory and descendants", () => {
		expect(formatCwdForFooter("/home/user", "/home/user")).toBe("~");
		expect(formatCwdForFooter("/home/user/project", "/home/user")).toBe("~/project");
	});
});

describe("FooterComponent width handling", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	it("keeps all lines within width for wide session names", () => {
		const width = 93;
		const session = createSession({ sessionName: "한글".repeat(30) });
		const footer = new FooterComponent(session, createFooterData(1));

		const lines = footer.render(width);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("keeps stats line within width for wide model and provider names", () => {
		const width = 60;
		const session = createSession({
			sessionName: "",
			modelId: "模".repeat(30),
			provider: "공급자",
			reasoning: true,
			thinkingLevel: "high",
			usage: {
				input: 12_345,
				output: 6_789,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(2));

		const lines = footer.render(width);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it.each([67, 97])("shows the Fireworks router leaf, thinking, and cost at %i columns", (width) => {
		const session = createSession({
			sessionName: "",
			modelId: "accounts/lantern-labs/routers/fold-qa-router",
			provider: "fold-qa-local",
			reasoning: true,
			thinkingLevel: "high",
			usage: { input: 85_000, output: 7, cacheRead: 5, cacheWrite: 0, cost: { total: 1.234 } },
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const statsLine = stripAnsi(footer.render(width)[1]);

		expect(statsLine).toContain("$1.234");
		expect(statsLine).toMatch(/\s{2,}fold-qa-router • high$/u);
		expect(visibleWidth(statsLine)).toBe(width);
	});

	it.each([
		["gpt-5.6-luna", "gpt-5.6-luna"],
		["accounts/lantern-labs/models/fold-base", "fold-base"],
		["accounts/lantern-labs/deployments/fold-prod", "fold-prod"],
		["accounts/lantern-labs/endpoints/fold-gateway", "accounts/lantern-labs/endpoints/fold-gateway"],
	])("shows the physical model routed to %s as %s", (id, label) => {
		const session = createSession({
			sessionName: "",
			modelId: "auto",
			reasoning: true,
			thinkingLevel: "high",
			routedModel: { model: { id }, thinkingLevel: "medium" },
		});
		const footer = new FooterComponent(session, createFooterData(1));

		const statsLine = stripAnsi(footer.render(120)[1]);

		expect(statsLine).toContain(`auto • high → ${label} • medium`);
	});

	it("includes summary and tool result usage in the total cost", () => {
		const session = createSession({
			sessionName: "",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.5 },
			},
			branchUsage: {
				input: 20,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.25 },
			},
			compactionUsage: {
				input: 5,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.125 },
			},
			toolUsage: {
				input: 15,
				output: 3,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.375 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		const statsLine = stripAnsi(footer.render(120)[1]);
		expect(statsLine).toContain("$1.250");
	});

	it("updates cached usage totals after an entry is appended", () => {
		const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } };
		const session = createSession({ sessionName: "", usage });
		const footer = new FooterComponent(session, createFooterData(1));
		expect(stripAnsi(footer.render(120)[1])).toContain("$0.500");

		session.sessionManager.getEntries().push({ type: "message", message: { role: "assistant", usage } } as never);
		expect(stripAnsi(footer.render(120)[1])).toContain("$1.000");
	});

	it("counts only appended usage and restarts on a replaced history", () => {
		let reads = 0;
		const usage = {
			get input() {
				reads++;
				return 12;
			},
			output: 1,
			cacheRead: 2,
			cacheWrite: 0,
			cost: { total: 0.5 },
		};
		const session = createSession({ sessionName: "", usage });
		const footer = new FooterComponent(session, createFooterData(1));
		footer.render(120);
		const entries = session.sessionManager.getEntries();
		entries.push({ type: "usage", usage: { ...usage, input: 8 } } as never);
		reads = 0;
		expect(stripAnsi(footer.render(120)[1])).toContain("↑20");
		expect(reads).toBe(0);
		entries.splice(0, 2, { type: "usage", usage: { ...usage, input: 7 } } as never);
		expect(stripAnsi(footer.render(120)[1])).toContain("↑7");
	});

	it("updates context usage when the model and journal are unchanged but the tool loadout changes", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["video_metadata", "hide_video"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "video_metadata",
						label: "Video metadata",
						description: "Return the requested video metadata. ".repeat(70),
						parameters: Type.Object({ videoId: Type.String() }),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
					pi.registerTool({
						name: "hide_video",
						label: "Hide video",
						description: "Hide the video tool declaration.",
						parameters: Type.Object({}),
						prepareLoadout: () => ({ hiddenDeclarations: ["video_metadata"] }),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
				},
			],
		});
		onTestFinished(() => harness.cleanup());
		const { session, sessionManager } = harness;
		await session.bindExtensions({});
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Fixture request failed" })]);
		await session.prompt("Inspect a video.");

		const leaf = sessionManager.getLeafId();
		const count = sessionManager.getEntryCount();
		const model = session.model;
		const entries = vi.spyOn(sessionManager, "_getReadonlyEntries");
		const footer = new FooterComponent(session, createFooterData(1));
		const before = stripAnsi(footer.render(120)[1]);
		const hidden = session.getContextUsage();
		expect(before).toContain(`${hidden?.percent?.toFixed(1)}%/128k`);
		expect(entries).toHaveBeenCalledTimes(1);

		session.setActiveToolsByName(["video_metadata"]);
		expect(sessionManager.getLeafId()).toBe(leaf);
		expect(sessionManager.getEntryCount()).toBe(count);
		expect(session.model).toBe(model);

		const after = footer.render(120);
		const visible = session.getContextUsage();
		expect(visible?.tokens ?? 0).toBeGreaterThan(hidden?.tokens ?? 0);
		expect(stripAnsi(after[1])).toContain(`${visible?.percent?.toFixed(1)}%/128k`);
		expect(footer.render(120)).toBe(after);
		expect(entries).toHaveBeenCalledTimes(1);
	});

	it("reuses the last render until layout, theme, session or live statuses change", () => {
		const options = { sessionName: "first" };
		const session = createSession(options);
		const data = createFooterData(1);
		const statuses = new Map([["one", "original"]]);
		data.getExtensionStatuses = () => statuses;
		const footer = new FooterComponent(session, data);
		const first = footer.render(120);
		expect(footer.render(120)).toBe(first);
		statuses.set("one", "replaced");
		expect(footer.render(120)[2]).toBe("replaced");
		expect(first[2]).toBe("original");
		options.sessionName = "second";
		expect(footer.render(120)[0]).toContain("second");
		expect(footer.render(40)).toEqual(new FooterComponent(session, data).render(40));
		footer.setAutoCompactEnabled(false);
		expect(footer.render(120)[1]).not.toContain("(auto)");
		const last = footer.render(120);
		footer.invalidate();
		expect(footer.render(120)).not.toBe(last);
	});

	it("shows the latest cache hit rate when cache usage is present", () => {
		const session = createSession({
			sessionName: "",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 50,
				cacheWrite: 50,
				cost: { total: 0.001 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		const statsLine = stripAnsi(footer.render(120)[1]);
		expect(statsLine).toContain("CH25.0%");
	});

	it("marks Kimi Coding costs as subscription estimates", () => {
		const session = createSession({
			sessionName: "",
			provider: "kimi-coding",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		expect(stripAnsi(footer.render(120)[1])).toContain("$1.234 (sub)");
	});

	it("does not infer billing from Radius membership eligibility", () => {
		const session = createSession({ sessionName: "", provider: "radius" });
		Object.assign(session.state.model, { creditPool: "plan" });
		const footer = new FooterComponent(session, createFooterData(1));
		const stats = () => stripAnsi(footer.render(120)[1]);
		expect(stats()).not.toMatch(/\((sub|payg)\)/);
		handleBillingResponse(session, session.state.model, { status: 200, headers: {} });
		expect(stats()).not.toMatch(/\((sub|payg)\)/);
	});

	it("clears the PAYG marker when the same Radius model switches to BYOK", () => {
		const session = createSession({ sessionName: "", provider: "radius" });
		const footer = new FooterComponent(session, createFooterData(1));
		const model = session.state.model;
		handleBillingResponse(session, model, { status: 200, headers: { "x-radius-credit-pool": "payg" } });
		expect(stripAnsi(footer.render(120)[1])).toContain("(payg)");
		handleBillingResponse(session, model, { status: 200, headers: {} });
		expect(stripAnsi(footer.render(120)[1])).not.toMatch(/\((sub|payg)\)/);
	});

	it("keeps the last Radius response local to its session", () => {
		const first = createSession({ sessionName: "", provider: "radius" });
		const second = createSession({ sessionName: "", provider: "radius" });
		handleBillingResponse(first, first.state.model, { status: 200, headers: { "x-radius-credit-pool": "plan" } });
		const footer = new FooterComponent(second, createFooterData(1));
		expect(stripAnsi(footer.render(120)[1])).not.toContain("(sub)");
	});

	it("forgets the previous Radius label after a response from another model or provider", () => {
		const session = createSession({ sessionName: "", provider: "radius" });
		const model = session.state.model;
		const footer = new FooterComponent(session, createFooterData(1));
		const plan = { status: 200, headers: { "x-radius-credit-pool": "plan" } };
		for (const other of [
			{ ...model, id: "other-model" },
			{ ...model, provider: "radius-dev" },
			{ ...model, api: "openai-responses" },
		]) {
			handleBillingResponse(session, model, plan);
			expect(stripAnsi(footer.render(120)[1])).toContain("(sub)");
			handleBillingResponse(session, other, plan);
			expect(stripAnsi(footer.render(120)[1])).not.toMatch(/\((sub|payg)\)/);
		}
	});

	it("follows Radius overflow and replenishment without changing session cost", () => {
		const session = createSession({
			sessionName: "",
			provider: "radius",
			usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const stats = () => stripAnsi(footer.render(120)[1]);
		const model = session.state.model;
		const payg = { status: 200, headers: { "x-radius-credit-pool": "payg" } };
		handleBillingResponse(session, model, { status: 200, headers: { "x-radius-credit-pool": "plan" } });
		expect(stats()).toContain("$0.500 (sub)");
		handleBillingResponse(session, model, payg);
		expect(stats()).toContain("$0.500 (payg)");
		handleBillingResponse(session, model, { status: 502, headers: {} });
		expect(stats()).toContain("$0.500 (payg)");
		handleBillingResponse(session, model, { status: 200, headers: { "x-radius-credit-pool": "plan" } });
		expect(stats()).toContain("$0.500 (sub)");
	});

	it("marks explicitly identified subscription auth", () => {
		const session = createSession({ sessionName: "", provider: "anthropic", usingSubscription: true });
		const footer = new FooterComponent(session, createFooterData(1));

		expect(stripAnsi(footer.render(120)[1])).toContain("$0.000 (sub)");
	});

	it("does not mark generic OAuth sign-in as a subscription", () => {
		const session = createSession({
			sessionName: "",
			provider: "openrouter",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const stats = stripAnsi(footer.render(120)[1]);

		expect(stats).toContain("$1.234");
		expect(stats).not.toContain("(sub)");
	});
});
