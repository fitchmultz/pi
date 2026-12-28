import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { fauxAssistantMessage, type Usage } from "@earendil-works/pi-ai";
import { Container } from "@earendil-works/pi-tui";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { exportSessionToHtml } from "../../src/core/export-html/index.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { parseSessionUsage } from "../../src/core/session-usage.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import { getUsageCostBreakdown } from "../../src/core/usage-totals.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

const usage: Usage = {
	input: 10,
	cacheRead: 90,
	output: 20,
	cacheWrite: 0,
	totalTokens: 120,
	cost: { input: 0.1, output: 0.1, cacheRead: 0.05, cacheWrite: 0, total: 0.25 },
};
const row = { provider: "test", model: "same", usage };
const source = { id: "children", label: "Subagents", runs: 2, rows: [row] };

async function setup(options?: HarnessOptions) {
	const harness = await createHarness(options);
	onTestFinished(harness.cleanup);
	return harness;
}

function showSession(h: Harness) {
	initTheme("dark");
	const chatContainer = new Container();
	const context = {
		session: h.session,
		sessionManager: h.sessionManager,
		settingsManager: h.settingsManager,
		chatContainer,
		ui: { requestRender: () => undefined },
	};
	const command: unknown = Reflect.get(InteractiveMode.prototype, "handleSessionCommand");
	if (typeof command !== "function") {
		throw new TypeError("Expected the session command");
	}
	const done: unknown = Reflect.apply(command, context, []);
	return { done, output: () => stripAnsi(chatContainer.render(220).join("\n")) };
}

describe("session usage", () => {
	it("rejects malformed contributions before totals or RPC serialization", () => {
		expect(() => parseSessionUsage({ sources: {} })).toThrow("session_usage");
		const invalid = { ...row, usage: { ...usage, cost: { ...usage.cost, total: Number.NaN } } };
		expect(() => parseSessionUsage({ sources: [{ ...source, rows: [invalid] }] })).toThrow("session_usage");
	});

	it("preserves distinct provider/model pairs with a common display label", async () => {
		const h = await setup();
		for (const [provider, model] of [
			["a/b", "c"],
			["a", "b/c"],
		] as const) {
			h.sessionManager.appendMessage({ ...fauxAssistantMessage("done"), provider, model, usage });
		}
		expect((await h.session.getSessionUsage()).local.rows).toHaveLength(2);
		expect(getUsageCostBreakdown(h.sessionManager.getEntries())).toEqual([{ key: "a/b/c", cost: 0.5, tokens: 240 }]);
	});

	it("collects independent sources, isolates failures, and leaves the journal and gate alone", async () => {
		const waiting = Promise.withResolvers<undefined>();
		const h = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("session_usage", async () => {
						await waiting.promise;
						return { sources: [source] };
					});
					pi.on("session_usage", () => {
						throw new Error("ledger unreadable");
					});
				},
				(pi) => {
					pi.on("session_usage", () => ({
						sources: [{ ...source, rows: [{ ...row, usage: { ...usage, input: -1 } }] }],
					}));
					pi.on("session_usage", () => ({ sources: [{ ...source, id: "other", label: "Other" }] }));
				},
			],
		});
		const errors: string[] = [];
		h.session.extensionRunner.onError((error) => errors.push(error.error));
		const pending = h.session.getSessionUsage();
		expect(h.session.workingSessionGate.busy).toBe(false);
		h.sessionManager.appendMessage({ ...fauxAssistantMessage("done"), ...row, responseModel: "routed" });
		const before = h.session.getSessionStats();
		waiting.resolve(undefined);
		const report = await pending;
		expect(report.local.rows).toEqual([{ ...row, model: "routed" }]);
		expect(report.sources.map((item) => item.id)).toEqual(["children", "other"]);
		expect(report.total).toMatchObject({ totalTokens: 360, cost: { total: 0.75 } });
		expect(report.incomplete).toBe(true);
		expect(errors).toEqual(["ledger unreadable", expect.stringContaining("session_usage")]);
		expect(report.errors).toHaveLength(2);
		expect(report.errors[0]).toContain("ledger unreadable");
		expect(h.session.getSessionStats()).toEqual(before);
		expect(before.cost).toBe(0.25);
	});

	it("keeps the original local-only headings and cost breakdown", async () => {
		const h = await setup();
		h.sessionManager.appendMessage({ ...fauxAssistantMessage("done"), ...row });
		const view = showSession(h);
		await view.done;
		const output = view
			.output()
			.split("\n")
			.map((line) => line.trimEnd())
			.join("\n");
		expect(output).toContain("Tokens\n Input: 100");
		expect(output).toContain("Cost\n Total: $0.250\n   test/same: $0.250 (120 tokens)");
		expect(output).not.toContain("Main session");
	});

	it("separates settled child usage on the same model and snapshots it across renders", async () => {
		const child = { ...source };
		const h = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("session_usage", () => ({ sources: [child] }));
				},
			],
		});
		h.sessionManager.appendMessage({ ...fauxAssistantMessage("done"), ...row });
		const view = showSession(h);
		await view.done;
		child.label = "changed";
		const output = view.output();
		expect(output).toContain("Tokens (main session)");
		expect(output).toContain("Total: $0.500 (Main: $0.250 · Subagents: $0.250)");
		expect(output).toContain("Subagents (2 runs): $0.250");
		expect(output.match(/test\/same: \$0\.250/g)).toHaveLength(2);
		expect(output).toContain("90.0% cache hit");
	});

	it("shows active child spend even with a free main session", async () => {
		const h = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("session_usage", () => ({ sources: [{ ...source, activeRuns: 1, partial: true }] }));
				},
			],
		});
		const view = showSession(h);
		await view.done;
		expect(view.output()).toContain("Total: $0.250 (incomplete)");
		expect(view.output()).toContain("Main session: $0.000");
		expect(view.output()).toContain("Subagents (2 runs, 1 active) (partial): $0.250");
	});

	it("shows missing contributors even without a successful source", async () => {
		const h = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("session_usage", () => {
						throw new Error("missing ledger");
					});
				},
			],
		});
		const view = showSession(h);
		await view.done;
		expect(view.output()).toContain("Total: $0.000 (incomplete)");
		expect(view.output()).toContain("missing ledger");
	});

	it("includes a message committed between usage collection and rendering in both tokens and cost", async () => {
		const h = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("session_usage", () => ({ sources: [source] }));
				},
			],
		});
		const collect = h.session.getSessionUsage.bind(h.session);
		vi.spyOn(h.session, "getSessionUsage").mockImplementationOnce(async () => {
			const collected = await collect();
			h.sessionManager.appendMessage({ ...fauxAssistantMessage("done"), ...row });
			return collected;
		});
		const view = showSession(h);
		await view.done;
		const output = view.output();
		expect(output).toContain("Assistant: 1");
		expect(output).toContain("Total: 120");
		expect(output).toContain("Total: $0.500 (Main: $0.250 · Subagents: $0.250)");
	});

	it("drops the render if the session changes while a handler is pending", async () => {
		const waiting = Promise.withResolvers<undefined>();
		const h = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("session_usage", () => waiting.promise);
				},
			],
		});
		const view = showSession(h);
		h.sessionManager.newSession();
		waiting.resolve(undefined);
		await view.done;
		expect(view.output()).toBe("");
	});

	it.each(["live", "collected"] as const)("matches the exported journal with %s external usage", async (mode) => {
		const dir = mkdtempSync(join(tmpdir(), "usage-export-"));
		try {
			const h = await setup({
				sessionManager: SessionManager.create(dir, dir),
				extensionFactories: [
					(pi) => {
						pi.on("session_usage", () => ({ sources: [source] }));
					},
				],
			});
			const sessionUsage = await h.session.getSessionUsage();
			h.sessionManager.appendMessage({ ...fauxAssistantMessage("done"), ...row });
			const outputPath = join(dir, "report.html");
			const path =
				mode === "live"
					? await h.session.exportToHtml(outputPath)
					: await exportSessionToHtml(h.sessionManager, h.session.state, { outputPath, sessionUsage });
			const html = readFileSync(path, "utf8");
			const match = html.match(
				/<script id="session-data" type="application\/json"( data-encoding="gzip")?>([^<]+)<\/script>/,
			);
			if (match?.[2] === undefined) {
				throw new Error("Missing exported session data");
			}
			const bytes = Buffer.from(match[2], "base64");
			const data: unknown = JSON.parse(
				(match[1] === ' data-encoding="gzip"' ? gunzipSync(bytes) : bytes).toString(),
			);
			expect(data).toHaveProperty("entries", h.sessionManager.getEntries());
			expect(data).toMatchObject({
				sessionUsage: { sources: [source], local: { usage }, total: { cost: { total: 0.5 } } },
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
