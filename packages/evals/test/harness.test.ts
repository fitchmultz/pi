import { homedir } from "node:os";
import { AgentSession, getPackageDir } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getHarnessRunFromError, type JsonValue } from "vitest-evals/harness";
import { buildSystemPrompt } from "../../coding-agent/src/core/system-prompt.ts";
import {
	applyIsolatedEnvironment,
	createPiCodingAgentHarness,
	createPiDocumentationEvalHarness,
	DOCUMENTATION_EVAL_TOOLS,
	excludePiDocumentation,
	resolveDocumentationVariant,
	resolveModelSelection,
	verifySystemPrompt,
} from "../src/harness.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("resolveModelSelection", () => {
	it("prefers an explicit harness model", () => {
		expect(
			resolveModelSelection(
				{ provider: "anthropic", id: "claude-opus-4-6" },
				{ PI_PROVIDER: "openai-codex", PI_MODEL: "gpt-5.6-sol" },
			),
		).toEqual({ provider: "anthropic", id: "claude-opus-4-6" });
	});

	it("uses trimmed environment defaults", () => {
		expect(resolveModelSelection(undefined, { PI_PROVIDER: " openai-codex ", PI_MODEL: " gpt-5.6-sol " })).toEqual({
			provider: "openai-codex",
			id: "gpt-5.6-sol",
		});
	});

	it.each([{}, { PI_PROVIDER: "openai-codex" }, { PI_MODEL: "gpt-5.6-sol" }])(
		"rejects incomplete model selection",
		(environment) => {
			expect(() => resolveModelSelection(undefined, environment)).toThrow("Select a harness model explicitly");
		},
	);
});

describe("isolateProcessEnvironment", () => {
	it("removes runner metadata and restores the process environment", () => {
		vi.stubEnv("PI_EVAL_VARIANT", "with_docs");
		vi.stubEnv("PI_EVAL_ARTIFACT_DIR", "/tmp/artifacts");
		const oldHome = process.env.HOME;
		try {
			const restore = applyIsolatedEnvironment("/tmp/eval-home", "/tmp/eval-agent");
			try {
				expect(homedir()).toBe("/tmp/eval-home");
				expect(process.env.PI_CODING_AGENT_DIR).toBe("/tmp/eval-agent");
				expect(process.env.PI_EVAL_VARIANT).toBeUndefined();
				expect(process.env.PI_EVAL_ARTIFACT_DIR).toBeUndefined();
			} finally {
				restore();
			}
			expect(process.env.HOME).toBe(oldHome);
			expect(process.env.PI_EVAL_VARIANT).toBe("with_docs");
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe("documentation variant", () => {
	it.each(["without_docs", "with_docs"] as const)("accepts %s", (variant) => {
		expect(resolveDocumentationVariant(variant)).toBe(variant);
	});

	it.each([undefined, "", "other"])("rejects invalid variant %s", (variant) => {
		expect(() => resolveDocumentationVariant(variant)).toThrow("PI_EVAL_VARIANT");
	});

	it("strips only the documentation routing section from the default Pi prompt", () => {
		const prompt = buildSystemPrompt({
			cwd: "/workspace",
			selectedTools: [...DOCUMENTATION_EVAL_TOOLS],
		});
		expect(prompt).toContain("\n<docs>\nPi documentation (read only");
		expect(prompt).toContain("\n<rules>\n");
		expect(prompt).toContain("\n<cwd>\n/workspace\n</cwd>");
		expect(prompt).toContain("docs/models.md");

		const stripped = excludePiDocumentation(prompt);
		expect(stripped).toContain("\n<rules>\n");
		expect(stripped).toContain("\n<cwd>\n/workspace\n</cwd>");
		expect(stripped).not.toContain("<docs>");
		expect(stripped).not.toContain("Pi documentation");
		expect(stripped).not.toContain("docs/models.md");
		expect(prompt).toContain(getPackageDir());
		expect(stripped).not.toContain(getPackageDir());
	});

	it("verifies the prompt that was sent", () => {
		const prompt = buildSystemPrompt({
			cwd: "/workspace",
			selectedTools: [...DOCUMENTATION_EVAL_TOOLS],
		});
		const stripped = excludePiDocumentation(prompt);

		expect(verifySystemPrompt(stripped, { name: "without_docs", expectedPiDocumentation: false })).toBe(stripped);
		expect(() => verifySystemPrompt(prompt, { name: "without_docs", expectedPiDocumentation: false })).toThrow(
			"does not match",
		);
	});

	it("fails closed when prompt markers are missing", () => {
		expect(() => excludePiDocumentation("Instructions")).toThrow("no Pi documentation section");
		expect(() => excludePiDocumentation("\n<docs>\nPi documentation\n</docs>")).toThrow(
			"no working-directory section",
		);
	});

	it("rejects documentation harnesses outside the container sandbox", () => {
		expect(() => createPiDocumentationEvalHarness()).toThrow("isolated container sandbox");
	});
});

describe("createPiCodingAgentHarness failure diagnostics (W2-S25-19)", () => {
	const model = { provider: "openai", id: "gpt-4o-mini" };

	it("attaches model usage and transcript diagnostics when a run fails after session creation", async () => {
		vi.stubEnv("OPENAI_API_KEY", "test-key");
		const artifacts: Record<string, JsonValue> = {};
		const harness = createPiCodingAgentHarness({ model, noTools: "all" });
		let caught: unknown;
		try {
			await harness.run([], {
				artifacts,
				setArtifact: (name, value) => {
					artifacts[name] = value;
				},
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(AggregateError);
		expect((caught as AggregateError).errors[0]).toBeInstanceOf(Error);
		expect(((caught as AggregateError).errors[0] as Error).message).toBe(
			"Pi eval input must include at least one prompt step.",
		);
		const partialRun = getHarnessRunFromError(caught);
		expect(partialRun?.usage).toMatchObject({
			provider: model.provider,
			model: model.id,
			inputTokens: 0,
			outputTokens: 0,
			totalTokens: 0,
			toolCalls: 0,
		});
		expect(partialRun?.session.metadata).toEqual(
			expect.objectContaining({ systemPromptSha256: expect.stringMatching(/^[0-9a-f]{64}$/) }),
		);
	});

	it("captures failure diagnostics when prompt fails mid-run and preserves them when output throws", async () => {
		vi.stubEnv("OPENAI_API_KEY", "test-key");
		const promptSpy = vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(async () => {
			throw new Error("provider failure");
		});
		const statsSpy = vi.spyOn(AgentSession.prototype, "getSessionStats");
		const artifacts: Record<string, JsonValue> = {};
		const harness = createPiCodingAgentHarness({ model, noTools: "all" });
		let caught: unknown;
		try {
			await harness.run("hello", {
				artifacts,
				setArtifact: (name, value) => {
					artifacts[name] = value;
				},
			});
		} catch (error) {
			caught = error;
		}
		expect(promptSpy).toHaveBeenCalledOnce();
		expect(statsSpy).toHaveBeenCalledOnce();
		expect(caught).toBeInstanceOf(AggregateError);
		expect(((caught as AggregateError).errors[0] as Error).message).toBe("provider failure");
		const partialRun = getHarnessRunFromError(caught);
		expect(partialRun?.usage).toMatchObject({ provider: model.provider, model: model.id });

		// When options.output throws after runDiagnostics was already built, do not rebuild or overwrite it.
		promptSpy.mockImplementation(async function (this: AgentSession) {
			this.agent.state.messages.push(
				{ role: "user", content: "hello", timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: "hi" }],
					api: "openai-responses",
					provider: model.provider,
					model: model.id,
					usage: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 2,
				},
			);
		});
		statsSpy.mockClear();
		const outputHarness = createPiCodingAgentHarness({
			model,
			noTools: "all",
			output: () => {
				throw new Error("output extraction failed");
			},
		});
		let outputCaught: unknown;
		try {
			await outputHarness.run("hello", {
				artifacts: {},
				setArtifact: () => undefined,
			});
		} catch (error) {
			outputCaught = error;
		}
		expect(statsSpy).toHaveBeenCalledOnce();
		expect(outputCaught).toBeInstanceOf(AggregateError);
		expect(((outputCaught as AggregateError).errors[0] as Error).message).toBe("output extraction failed");
		expect(getHarnessRunFromError(outputCaught)?.usage).toMatchObject({
			provider: model.provider,
			model: model.id,
		});
	});

	it("preserves the original run error when secondary failure diagnostics collection throws", async () => {
		vi.stubEnv("OPENAI_API_KEY", "test-key");
		vi.spyOn(AgentSession.prototype, "getSessionStats").mockImplementation(() => {
			throw new Error("secondary stats boom");
		});
		const artifacts: Record<string, JsonValue> = {};
		const harness = createPiCodingAgentHarness({ model, noTools: "all" });
		let caught: unknown;
		try {
			await harness.run([], {
				artifacts,
				setArtifact: (name, value) => {
					artifacts[name] = value;
				},
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(AggregateError);
		const errors = (caught as AggregateError).errors as Error[];
		expect(errors[0]?.message).toBe("Pi eval input must include at least one prompt step.");
		expect(errors.every((e) => !e.message.includes("secondary stats boom"))).toBe(true);
	});
});
