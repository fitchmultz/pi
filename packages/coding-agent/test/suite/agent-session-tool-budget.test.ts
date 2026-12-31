import { getContextToolSupport, type Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { assert, expect, it, onTestFinished } from "vitest";
import {
	estimateContextTokens,
	estimateProjectedContextTokens,
	prepareCompaction,
} from "../../src/core/compaction/index.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createHarness } from "./harness.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

async function conversation(inline: boolean, rules: string[] = []) {
	let description = "x".repeat(80_000);
	let pi!: ExtensionAPI;
	const attempts: number[] = [];
	const h = await createHarness({
		initialActiveToolNames: ["lookup"],
		settings: { compaction: { enabled: false, reserveTokens: 64_000, keepRecentTokens: inline ? 1400 : 30_000 } },
		extensionFactories: [
			(api) => {
				pi = api;
				api.on("before_agent_start", ({ systemPromptOptions }) => {
					systemPromptOptions.promptGuidelines.push(...rules);
				});
				api.registerTool({
					name: "lookup",
					label: "Lookup",
					description: "Lookup",
					parameters: Type.Object({}),
					prepareLoadout: () => ({ descriptions: { lookup: description } }),
					execute: async () => ({ content: [], details: undefined }),
				});
				api.on("session_before_compact", ({ reason, preparation }) => {
					if (reason === "manual") {
						return {
							compaction: {
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
								summary: "Fresh.",
							},
						};
					}
					attempts.push(preparation.tokensBefore);
					return { cancel: true };
				});
			},
		],
	});
	onTestFinished(() => h.cleanup());
	const { session, sessionManager } = h;
	await session.bindExtensions({});
	const model: Model<"openai-completions"> | Model<"mistral-conversations"> = {
		...h.getModel(),
		baseUrl: "https://fixture.invalid/v1",
		contextWindow: 131_072,
		maxTokens: 8192,
		input: ["text", "image"],
		...(inline
			? {
					api: "openai-completions",
					compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
				}
			: { api: "mistral-conversations", compat: { supportsMidConvoSystemMessages: true } }),
	};
	await session.setModel(model);
	const requests: {
		sizes: number[];
		tokens: number | null | undefined;
		estimated: number;
		measured: number;
		billed: number;
		addition: boolean;
	}[] = [];
	session.agent.streamFunction = (target, context, options) =>
		streamSimple(target, context, {
			...options,
			apiKey: "fixture",
			fetch: async (_url, init) => {
				const body = init?.body;
				assert(typeof body === "string");
				const sizes = Array.from(body.matchAll(/x{1000,}/g), ([value]) => value.length);
				const billed = Math.ceil(body.length / 4) + 2;
				const estimate = estimateProjectedContextTokens(sessionManager.buildSessionProjection(), undefined, target);
				requests.push({
					addition: body.includes("Added to system prompt section"),
					sizes,
					tokens: session.getContextUsage()?.tokens,
					estimated: estimate.tokens,
					measured: estimate.usageTokens,
					billed,
				});
				if (description.length === 420_000) {
					return new Response("Invalid tool", { status: 400 });
				}
				const chunk = { id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 0, model: model.id };
				const events = [
					{ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "OK" } }] },
					{
						...chunk,
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						usage: { prompt_tokens: billed - 2, completion_tokens: 2, total_tokens: billed },
					},
				];
				return new Response(
					`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			},
		});
	const select = (size: number) => {
		description = "x".repeat(size);
		pi.setActiveTools(pi.getActiveTools());
	};
	await session.prompt("First.");
	select(20_000);
	await session.prompt("Next.");
	expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	return { session, requests, select, h, model, attempts, pi };
}

it("counts a new prompt guideline once against the last request, not its whole section", async () => {
	const rules = Array.from({ length: 120 }, (_, i) => `Use the support procedure for regional office ${i}.`);
	const { requests, session, model, attempts, h } = await conversation(true, rules);
	const previous = requests.at(-1);
	assert.isDefined(previous);
	await session.setModel({ ...model, contextWindow: 64_000 + previous.billed + 1500 });
	session.setAutoCompactionEnabled(true);
	rules.push("Use local time.");
	await session.sendUserMessage([
		{ type: "text", text: "Next." },
		{ type: "image", data: png, mimeType: "image/png" },
	]);
	const request = requests.at(-1);
	assert.isDefined(request);
	expect(request.addition).toBe(true);
	expect(request.measured).toBe(previous.billed);
	expect(request.tokens).toBeGreaterThan(previous.billed + 1200);
	expect(request.tokens).toBeLessThan(previous.billed + 1500);
	expect(request.estimated).toBeLessThan(previous.billed + 1500);
	expect(attempts).toEqual([]);
	const replay = h.sessionManager.buildSessionProjection().messages.slice(0, -1);
	expect(estimateContextTokens(replay, undefined, model).tokens).toBe(request.tokens);
	// If the base disappears the adapter needs the whole section again.
	expect(estimateContextTokens(replay.slice(1), undefined, model).tokens).toBeGreaterThan(previous.billed + 1500);
});

it("refreshes the same Mistral leaf when only inline prompt support changes", async () => {
	const rules = ["Keep all existing guidance."];
	const { session, h, model, pi } = await conversation(false, rules);
	rules.push("Use local time.");
	await session.prompt("Next.");
	const parent = h.sessionManager.getLeafEntry()?.parentId;
	assert(parent !== null && parent !== undefined);
	h.sessionManager.branch(parent);
	const projection = h.sessionManager.buildSessionProjection();
	const initial = session.getContextUsage()?.tokens;
	assert.isNumber(initial);
	for (const enabled of [false, true]) {
		const updated = { ...model, compat: { supportsMidConvoSystemMessages: enabled } };
		pi.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			apiKey: "fixture",
			models: [updated],
		});
		const fresh = estimateProjectedContextTokens(projection, undefined, updated);
		expect(fresh.tokens === initial).toBe(enabled);
		expect(session.getContextUsage()?.tokens).toBe(fresh.tokens);
	}
});

it("prices the current Mistral tool list and restores its receipt after a rejected redefinition", async () => {
	const { session, requests, select, h, model, attempts } = await conversation(false);
	select(420_000);
	await session.prompt("Rejected.");
	expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	expect(session.getContextUsage()?.tokens).toBeGreaterThan(100_000);
	select(20_000);
	expect(session.getContextUsage()?.tokens).toBeLessThan(10_000);
	session.setAutoCompactionEnabled(true);
	await session.sendUserMessage([
		{ type: "text", text: "Restored." },
		{ type: "image", data: png, mimeType: "image/png" },
	]);
	expect(requests.map(({ sizes }) => sizes)).toEqual([[80_000], [20_000], [420_000], [20_000]]);
	const [, shrunk, , restored] = requests;
	assert.isDefined(shrunk);
	assert.isDefined(restored);
	expect(shrunk.tokens).toBeLessThan(10_000);
	expect(shrunk.measured).toBe(0);
	expect(restored.measured).toBe(shrunk.billed);
	expect(restored.tokens).toBeLessThan(10_000);
	expect(h.eventsOfType("compaction_start")).toEqual([]);
	// The failed definition cannot consume the retained tail, either.
	const cut = () =>
		prepareCompaction(
			h.sessionManager.getBranch(),
			h.settingsManager.getCompactionSettings(model),
			undefined,
			undefined,
			model,
		);
	expect(cut()).toBeUndefined();
	select(180_000);
	await session.prompt("Successful update.");
	select(20_000);
	await session.prompt("Restored again.");
	expect(requests.at(-1)?.measured).toBe(restored.billed);
	expect(cut()).toBeUndefined();
	await session.prompt("more".repeat(32_000));
	select(480_000);
	expect(session.getContextUsage()?.tokens).toBeGreaterThan(120_000);
	await session.prompt("Large.");
	expect(attempts[0]).toBeGreaterThan(120_000);
});

it("keeps inline Completions declarations in place and charges the actual update", async () => {
	const { requests, model, h } = await conversation(true);
	expect(requests.map(({ sizes }) => sizes)).toEqual([[80_000], [80_000, 20_000]]);
	const [first, next] = requests;
	assert.isDefined(first);
	assert.isDefined(next);
	expect(next.measured).toBe(first.billed);
	expect(next.tokens).toBeGreaterThan(first.billed + 5000);
	const projection = h.sessionManager.buildSessionProjection();
	const reader = { ...model, id: "reader" };
	expect(estimateProjectedContextTokens(projection, undefined, reader).tokens).toBeGreaterThan(25_000);
	expect(estimateProjectedContextTokens(projection, undefined, { ...reader, compat: {} }).tokens).toBeLessThan(10_000);
	expect(getContextToolSupport({ ...model, api: "pi-messages" })).toBeUndefined();
	expect(getContextToolSupport(h.getModel())).toBeUndefined();
});

it("folds the leading tool restatement after compaction without dropping genuine in-place updates", async () => {
	const { requests, session, model, attempts } = await conversation(true);
	await session.prompt("third".repeat(1600));
	await session.compact();
	await session.setModel({ ...model, id: "reader", contextWindow: 80_000 });
	session.setAutoCompactionEnabled(true);
	await session.prompt("Continue.".repeat(800));
	expect(requests.at(-1)?.sizes).toEqual([20_000]);
	expect(requests.at(-1)?.tokens).toBeNull();
	expect(requests.at(-1)?.estimated).toBeLessThan(16_000);
	expect(attempts).toEqual([]);
});
