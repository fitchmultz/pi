import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
	type Api,
	type CacheRetention,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	getMidConvoToolSupport,
	getPromptCacheTtlMs,
	hasApi,
	InMemoryModelsStore,
	type Model,
	normalizeContext,
	type Provider,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { streamSimple as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as generateContentStream } from "@earendil-works/pi-ai/api/google-generative-ai";
import { streamSimple as googleStream } from "@earendil-works/pi-ai/api/google-interactions";
import { streamSimple as codexStream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { streamSimple as completionsStream } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as responsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { getBuiltinModel, getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { Container } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { expect, it, type MockInstance, vi } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import { createCodemodeExtension, createToolSearchExtension, type ExtensionAPI } from "../../src/index.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { claudeSonnet45 } from "../fixtures/models.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, type Harness } from "./harness.ts";

interface Payload {
	input?: unknown[];
	messages?: unknown[];
	tools?: unknown[];
	instructions?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function requireDefined<T>(value: T | undefined, label: string): T {
	if (value === undefined) {
		throw new Error(`expected ${label}`);
	}
	return value;
}

function isPayload(value: unknown): value is Payload {
	if (!isRecord(value)) {
		return false;
	}
	return (
		(value.input === undefined || Array.isArray(value.input)) &&
		(value.messages === undefined || Array.isArray(value.messages)) &&
		(value.tools === undefined || Array.isArray(value.tools)) &&
		(value.instructions === undefined || typeof value.instructions === "string")
	);
}

function parsePayload(value: unknown): Payload {
	const cloned: unknown = JSON.parse(JSON.stringify(value));
	if (!isPayload(cloned)) {
		throw new Error("expected payload object");
	}
	return cloned;
}

function streamForPrefixModel(
	model: Model<Api>,
	context: TranscriptContext,
	options: { apiKey: string; onPayload: (value: unknown) => void },
) {
	if (hasApi(model, "openai-responses")) {
		return responsesStream(model, context, options);
	}
	if (hasApi(model, "openai-codex-responses")) {
		return codexStream(model, context, options);
	}
	if (hasApi(model, "anthropic-messages")) {
		return anthropicStream(model, context, options);
	}
	if (hasApi(model, "openai-completions")) {
		return completionsStream(model, context, options);
	}
	throw new Error(`unsupported test model API: ${model.api}`);
}

async function runToolLoadingPrefixTest(model: Model<Api>, scriptOnly: boolean) {
	const captures: Payload[] = [];
	const capture = async (context: TranscriptContext) => {
		const options = {
			apiKey: `x.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.x`,
			onPayload(value: unknown) {
				captures.push(parsePayload(value));
				throw new Error("offline payload captured");
			},
		};
		const stream = streamForPrefixModel(model, context, options);
		const result = await stream.result();
		expect(result.errorMessage).toContain("offline payload captured");
	};
	let owner!: ExtensionAPI;
	const h = await createHarness({
		initialActiveToolNames: scriptOnly ? ["codemode"] : ["tool_search"],
		extensionFactories: [
			...(scriptOnly ? [createCodemodeExtension({ mode: "only" })] : []),
			createToolSearchExtension(),
			(pi) => {
				owner = pi;
				pi.registerTool({
					name: "browse",
					label: "Browse",
					description: "Inspect a page",
					exposure: "deferred",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "page inspected" }], details: undefined }),
				});
			},
		],
	});
	try {
		await h.session.bindExtensions({});
		// Scripts reach deferred tools without loading them; the model loads them with tool_search.
		const step = (query: string, script: string) =>
			fauxAssistantMessage(
				scriptOnly ? fauxToolCall("codemode", { code: script }) : fauxToolCall("tool_search", { query }),
				{ stopReason: "toolUse" },
			);
		h.setResponses([
			async (context) => {
				await capture(context);
				return step("weather forecast", 'return await searchTools("weather forecast");');
			},
			async (context) => {
				await capture(context);
				return step(
					"inspect page",
					'const [match] = await tools.tool_search({ query: "inspect page" }); return await tools[match.name]({});',
				);
			},
			async (context) => {
				await capture(context);
				return fauxAssistantMessage("done");
			},
			async (context) => {
				await capture(context);
				return fauxAssistantMessage("continued");
			},
			async (context) => {
				await capture(context);
				return fauxAssistantMessage("reconnected");
			},
		]);
		await h.session.prompt("Load browser");
		await h.session.prompt("Continue after loading");
		owner.registerTool({
			name: "late",
			label: "Late",
			description: "Connected later",
			exposure: "deferred",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
		});
		await h.session.prompt("After reconnect");
		expect(captures).toHaveLength(5);
		const [before, listed, enabled, continued, reconnected] = captures;
		const messages = (payload: Payload) => payload.input ?? payload.messages ?? [];
		expect(JSON.stringify(messages(listed).slice(0, messages(before).length))).toBe(JSON.stringify(messages(before)));
		expect(JSON.stringify(listed.tools)).toBe(JSON.stringify(before.tools));
		// Loading a tool and registering a deferred one later only append to the request.
		for (let index = 1; index < captures.length; index++) {
			const previous = captures[index - 1];
			const current = captures[index];
			expect(JSON.stringify(messages(current).slice(0, messages(previous).length))).toBe(
				JSON.stringify(messages(previous)),
			);
			expect(current.instructions).toBe(before.instructions);
		}
		expect(JSON.stringify(reconnected.tools)).toBe(JSON.stringify(continued.tools));
		expect(JSON.stringify(before)).toContain(scriptOnly ? "codemode: " : "tool_search: ");
		expect(JSON.stringify(before)).not.toContain('"name":"browse"');
		expect(JSON.stringify(listed)).not.toContain('"name":"browse"');
		expect(h.session.getActiveToolNames().includes("browse")).toBe(!scriptOnly);
		expect(h.session.getActiveToolNames()).not.toContain("late");
		return { captures, before, enabled };
	} finally {
		h.cleanup();
	}
}

// Serializers stop before transport; this is prefix evidence, not a live cache-hit measurement.
it.each([
	{ model: getBuiltinModel("openai", "gpt-6.1-sol") },
	{ model: getBuiltinModel("openai-codex", "gpt-6.1-sol") },
	{ model: getBuiltinModel("cloudflare-ai-gateway", "gpt-6-astra") },
] as const)(
	"$model.provider/$model.id preserves supported tool-loading prefixes with additional_tools",
	async ({ model }) => {
		const { captures, before, enabled } = await runToolLoadingPrefixTest(model, false);
		for (const payload of captures) {
			expect(JSON.stringify(payload.tools)).toBe(JSON.stringify(before.tools));
		}
		expect(JSON.stringify(enabled.input)).toContain('"type":"additional_tools"');
		expect(JSON.stringify(enabled.input)).toContain('"name":"browse"');
	},
);

it.each([
	{ model: getBuiltinModel("zai", "glm-5.3") },
	{ model: getBuiltinModel("deepseek", "deepseek-flash") },
] as const)(
	"$model.provider/$model.id preserves supported tool-loading prefixes in script-only mode",
	async ({ model }) => {
		const { captures, before, enabled } = await runToolLoadingPrefixTest(model, true);
		for (const payload of captures) {
			expect(JSON.stringify(payload.tools)).toBe(JSON.stringify(before.tools));
		}
		expect(JSON.stringify(enabled)).toContain("page inspected");
	},
);

it("deepseek/deepseek-v4-pro preserves supported tool-loading prefixes and uses native fallback when needed", async () => {
	const model = getBuiltinModel("deepseek", "deepseek-v4-pro");
	const { captures, before, enabled } = await runToolLoadingPrefixTest(model, false);
	// System-only support still needs the current tools at the top level.
	expect(JSON.stringify(enabled.tools)).toContain('"name":"browse"');
	expect(JSON.stringify(enabled.tools)).not.toBe(JSON.stringify(before.tools));
	for (const payload of captures.slice(2)) {
		expect(JSON.stringify(payload.tools)).toBe(JSON.stringify(enabled.tools));
	}
});

interface AnthropicCapture {
	tools: Array<{ name: string }>;
	system: unknown;
	messages: Array<{ role: string; content: string | Array<{ type: string; cache_control?: unknown }> }>;
}

function isAnthropicCapture(value: unknown): value is AnthropicCapture {
	if (!isRecord(value) || !Array.isArray(value.tools) || !Array.isArray(value.messages)) {
		return false;
	}
	const validTools = value.tools.every((tool: unknown) => isRecord(tool) && typeof tool.name === "string");
	const validMessages = value.messages.every((message: unknown) => {
		if (!isRecord(message) || typeof message.role !== "string") {
			return false;
		}
		if (typeof message.content === "string") {
			return true;
		}
		return (
			Array.isArray(message.content) &&
			message.content.every((block: unknown) => isRecord(block) && typeof block.type === "string")
		);
	});
	return validTools && validMessages;
}

function parseAnthropicCapture(value: unknown): AnthropicCapture {
	const cloned: unknown = JSON.parse(JSON.stringify(value));
	if (!isAnthropicCapture(cloned)) {
		throw new Error("expected Anthropic payload object");
	}
	return cloned;
}

/**
 * Run a session that loads `browse` in its first window, compacts, loads `fetch_page` in the
 * second window and compacts again. `capture` receives the context of every model request.
 */
async function runSessionWithLoadsAndCompactions(
	capture: (context: TranscriptContext, request: number) => Promise<void>,
	afterCompaction: (activeToolNames: string[]) => void,
	model?: Model<Api>,
): Promise<void> {
	const deferred = (name: string, description: string) => ({
		name,
		label: name,
		description,
		exposure: "deferred" as const,
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text" as const, text: `${name} done` }], details: undefined }),
	});
	const h = await createHarness({
		initialActiveToolNames: ["tool_search"],
		settings: { cacheWarming: "off", compaction: { keepRecentTokens: 1 } },
		extensionFactories: [
			createToolSearchExtension(),
			(pi) => {
				pi.registerTool(deferred("browse", "Inspect a page"));
				pi.registerTool(deferred("fetch_page", "Download a document"));
				pi.on("session_before_compact", async (event) => ({
					compaction: {
						summary: "Earlier work is summarized here.",
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				}));
			},
		],
	});
	try {
		await h.session.bindExtensions({});
		if (model) {
			await setModelWithFauxResponses(h, model);
		}
		let request = 0;
		const respond = (message: ReturnType<typeof fauxAssistantMessage>) => async (context: TranscriptContext) => {
			await capture(context, request++);
			return message;
		};
		const load = (query: string) =>
			respond(fauxAssistantMessage(fauxToolCall("tool_search", { query }), { stopReason: "toolUse" }));
		const call = (...toolNames: string[]) =>
			respond(
				fauxAssistantMessage(
					toolNames.map((name) => fauxToolCall(name, {})),
					{ stopReason: "toolUse" },
				),
			);
		h.setResponses([
			load("inspect page"),
			call("browse"),
			respond(fauxAssistantMessage("loaded browse")),
			load("download document"),
			call("browse", "fetch_page"),
			respond(fauxAssistantMessage("loaded fetch_page")),
			respond(fauxAssistantMessage("continued")),
		]);
		await h.session.prompt("Load the page inspector");
		await h.session.compact();
		afterCompaction(h.session.getActiveToolNames());
		await h.session.prompt("Load the downloader");
		await h.session.compact();
		afterCompaction(h.session.getActiveToolNames());
		await h.session.prompt("Continue after the second compaction");
		expect(request).toBe(7);
	} finally {
		h.cleanup();
	}
}

// Serializers stop before transport; this is prefix evidence, not a live cache-hit measurement.
it("keeps the start of an Anthropic request across compactions after tools were loaded", async () => {
	const model = getBuiltinModel("anthropic", "claude-opus-5-5");
	expect(model.compat?.supportsMidConvoToolChanges).toBe(true);
	const captures: AnthropicCapture[] = [];
	const activeAfterCompaction: string[][] = [];
	await runSessionWithLoadsAndCompactions(
		async (context) => {
			const result = await anthropicStream(model, context, {
				apiKey: "offline-key",
				onPayload(value: unknown) {
					captures.push(parseAnthropicCapture(value));
					throw new Error("offline payload captured");
				},
			}).result();
			expect(result.errorMessage).toContain("offline payload captured");
		},
		(names) => activeAfterCompaction.push(names),
	);

	const [first, , , afterFirst, , , afterSecond] = captures;
	// Loaded tools used in the previous window stay active across a compaction.
	expect(activeAfterCompaction[0]).toContain("browse");
	expect(activeAfterCompaction[1]).toEqual(expect.arrayContaining(["browse", "fetch_page"]));
	// The request-level tool list is the first thing Anthropic caches. It never changes.
	expect(first.tools.map((tool) => tool.name)).not.toContain("browse");
	for (const capture of captures) {
		expect(JSON.stringify(capture.tools)).toBe(JSON.stringify(first.tools));
	}
	// The loaded definitions follow the first user message, one block per system message, and
	// the last one carries a cache breakpoint.
	const toolChanges = (capture: AnthropicCapture) =>
		capture.messages.flatMap((message) =>
			message.role === "system" && typeof message.content !== "string" && message.content.length > 0
				? [message.content]
				: [],
		);
	const names = (capture: AnthropicCapture) =>
		toolChanges(capture).map((blocks) => JSON.stringify(blocks).match(/"name":"([^"]+)"/)?.[1]);
	expect(afterFirst.messages[0]?.role).toBe("user");
	expect(toolChanges(afterFirst).map((blocks) => blocks.map((block) => block.type))).toEqual([["tool_addition"]]);
	expect(names(afterFirst)).toEqual(["browse"]);
	expect(toolChanges(afterFirst)[0]?.[0]?.cache_control).toBeDefined();
	// The second compaction appends the newer definition after the one already sent.
	expect(toolChanges(afterSecond).map((blocks) => blocks.map((block) => block.type))).toEqual([
		["tool_addition"],
		["tool_addition"],
	]);
	expect(names(afterSecond)).toEqual(["browse", "fetch_page"]);
	expect(toolChanges(afterSecond).map((blocks) => blocks[0]?.cache_control !== undefined)).toEqual([false, true]);
	expect(JSON.stringify(afterSecond.system)).toBe(JSON.stringify(afterFirst.system));
	for (const capture of captures) {
		expect(JSON.stringify(capture).split('"cache_control"').length - 1).toBeLessThanOrEqual(4);
		expect(JSON.stringify(capture)).not.toContain("timestamp");
	}
});

// Before the leading tool list was kept, a compacted session started with one system message that
// held the current tools. Models without native tool changes must still receive that request.
it.each([
	{ model: getBuiltinModel("openai", "gpt-6.1-sol") },
	{ model: getBuiltinModel("openai-codex", "gpt-6.1-sol") },
	{ model: getBuiltinModel("cloudflare-ai-gateway", "gpt-6-astra") },
	{ model: claudeSonnet45 },
	{ model: getBuiltinModel("deepseek", "deepseek-v4-pro") },
] as const)("$model.provider/$model.id starts a compacted request with the current tools", async ({ model }) => {
	const serialize = async (context: TranscriptContext): Promise<string> => {
		let payload = "";
		const options = {
			apiKey: `x.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.x`,
			onPayload(value: unknown) {
				payload = JSON.stringify(value);
				throw new Error("offline payload captured");
			},
		};
		const stream = streamForPrefixModel(model, context, options);
		expect((await stream.result()).errorMessage).toContain("offline payload captured");
		return payload;
	};
	const compacted: Array<{ sent: string; before: string }> = [];
	await runSessionWithLoadsAndCompactions(
		async (context, request) => {
			if (request !== 3 && request !== 6) {
				return;
			}
			const conversationStart = context.messages.findIndex((message) => message.role !== "system");
			// The compacted session starts with the first tool list and the tool update.
			expect(conversationStart).toBe(2);
			const folded = getCurrentSystemMessage(context.messages.slice(0, conversationStart));
			if (!folded) {
				throw new Error("expected a folded system message");
			}
			const foldedContext = normalizeContext({
				messages: [folded, ...context.messages.slice(conversationStart)],
			});
			compacted.push({
				sent: await serialize(context),
				before: await serialize(foldedContext),
			});
		},
		() => undefined,
	);

	expect(compacted).toHaveLength(2);
	for (const { sent, before } of compacted) {
		expect(sent).toBe(before);
		expect(sent).toContain('"name":"browse"');
	}
});

it("keeps abandoned branch usage in /session while reporting cache overlap only from native ancestry", async () => {
	const h = await createHarness({ initialActiveToolNames: [], settings: { cacheWarming: "off" } });
	try {
		initTheme("dark");
		const root = h.sessionManager.appendMessage({ role: "user", content: "root", timestamp: 0 });
		const paidResponse = (model: string, tokens: number, cost: number) => ({
			...fauxAssistantMessage("done"),
			model,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: tokens,
				totalTokens: tokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: cost, total: cost },
			},
		});
		h.sessionManager.appendMessage(paidResponse("direct", 100_000, 0.375));
		h.sessionManager.appendMessage(paidResponse("direct", 110_000, 0.4125));
		h.sessionManager.branch(root);
		h.sessionManager.appendMessage(paidResponse(h.getModel().id, 25_000, 0.09375));
		h.sessionManager.appendMessage(paidResponse("other-model", 30_000, 0.1125));

		const context = {
			session: h.session,
			sessionManager: h.sessionManager,
			settingsManager: h.settingsManager,
			chatContainer: new Container(),
			ui: { requestRender: () => undefined },
		};
		const interactiveProto: unknown = InteractiveMode.prototype;
		if (!isRecord(interactiveProto)) {
			throw new Error("expected InteractiveMode.prototype");
		}
		const showSession = interactiveProto.handleSessionCommand;
		if (typeof showSession !== "function") {
			throw new Error("expected handleSessionCommand method");
		}
		await Reflect.apply(showSession, context, []);
		const output = stripAnsi(context.chatContainer.render(220).join("\n"));
		// Real accounting retains all four recorded responses: 265k tokens and $0.99375.
		expect(h.session.getSessionStats().tokens.cacheWrite).toBe(265_000);
		expect(h.session.getSessionStats().cost).toBeCloseTo(0.99375, 8);
		expect(output).toContain("Total: $0.994");
		// Estimates compare 100k on the old branch and 25k on the new branch, not 25k at its first turn.
		expect(output).toContain("Cache overlap estimate (all branches): 125,000 tokens, 2 requests");
		expect(output).toContain("Includes 1 expected model/provider transition");
		expect(output).toContain("Estimated extra cache cost: unknown");
		expect(output).toContain("Read price unknown for 2 requests");
		expect(output).toContain("not measured waste or provider billing");
		expect(output).not.toMatch(/re-billed/i);
	} finally {
		h.cleanup();
	}
});

interface NativeTool {
	name: string;
	defer_loading?: boolean;
	input_schema: { properties?: Record<string, unknown>; required?: string[] };
}

interface NativeBlock {
	type: string;
	text?: string;
	cache_control?: { type: string; ttl?: string };
	tool?: { type: string; name?: string; definition?: NativeTool };
}

interface NativeMessage {
	role: string;
	content: NativeBlock[];
	output_config?: { effort: string };
}

interface NativePayload {
	model: string;
	system?: NativeBlock[];
	tools?: NativeTool[];
	messages: NativeMessage[];
	output_config?: { effort: string };
	thinking?: { type: string; block_binding?: { prefix_mismatch_behavior: string } };
}

type CatalogSource =
	| "direct"
	| "public-generated"
	| "bundled"
	| "restored"
	| "fetched"
	| "remote-false"
	| "user-false"
	| "custom-endpoint"
	| "unrelated-model"
	| "restored-values"
	| "restored-empty"
	| "restored-short"
	| "user-empty";

const ANTHROPIC_OPT_OUT = {
	supportsMidConvoSystemMessages: false,
	supportsMidConvoToolChanges: false,
	supportsMidConvoEffort: false,
	forceAdaptiveThinking: false,
};

const ANTHROPIC_BETAS = [
	"inline-tools-2026-09-15",
	"mid-conversation-output-config-2026-07-01",
	"thinking-binding-controls-2026-08-01",
] as const;

function parseCacheControl(value: unknown): { type: string; ttl?: string } | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!isRecord(value) || typeof value.type !== "string") {
		throw new Error("expected cache_control object with string type");
	}
	if (value.ttl !== undefined && typeof value.ttl !== "string") {
		throw new Error("expected cache_control.ttl to be a string");
	}
	return { ...value, type: value.type, ...(value.ttl !== undefined ? { ttl: value.ttl } : {}) };
}

function parseOutputConfig(value: unknown): { effort: string } | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!isRecord(value) || typeof value.effort !== "string") {
		throw new Error("expected output_config with string effort");
	}
	return { ...value, effort: value.effort };
}

function parseNativeTool(value: unknown): NativeTool {
	if (!isRecord(value) || typeof value.name !== "string") {
		throw new Error("expected NativeTool with string name");
	}
	if (value.defer_loading !== undefined && typeof value.defer_loading !== "boolean") {
		throw new Error("expected NativeTool.defer_loading to be a boolean");
	}
	if (!isRecord(value.input_schema)) {
		throw new Error("expected NativeTool.input_schema object");
	}
	const { properties, required } = value.input_schema;
	if (properties !== undefined && !isRecord(properties)) {
		throw new Error("expected NativeTool.input_schema.properties object");
	}
	let parsedRequired: string[] | undefined;
	if (required !== undefined) {
		if (!isUnknownArray(required) || !required.every((item): item is string => typeof item === "string")) {
			throw new Error("expected NativeTool.input_schema.required string[]");
		}
		parsedRequired = required;
	}
	return {
		...value,
		name: value.name,
		...(value.defer_loading !== undefined ? { defer_loading: value.defer_loading } : {}),
		input_schema: {
			...value.input_schema,
			...(properties !== undefined ? { properties } : {}),
			...(parsedRequired !== undefined ? { required: parsedRequired } : {}),
		},
	};
}

function parseNativeBlockTool(value: unknown): NonNullable<NativeBlock["tool"]> | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!isRecord(value) || typeof value.type !== "string") {
		throw new Error("expected NativeBlock.tool object with string type");
	}
	if (value.name !== undefined && typeof value.name !== "string") {
		throw new Error("expected NativeBlock.tool.name string");
	}
	const definition = value.definition !== undefined ? parseNativeTool(value.definition) : undefined;
	return {
		...value,
		type: value.type,
		...(value.name !== undefined ? { name: value.name } : {}),
		...(definition !== undefined ? { definition } : {}),
	};
}

function parseNativeBlock(value: unknown): NativeBlock {
	if (!isRecord(value) || typeof value.type !== "string") {
		throw new Error("expected NativeBlock with string type");
	}
	if (value.text !== undefined && typeof value.text !== "string") {
		throw new Error("expected NativeBlock.text string");
	}
	const cacheControl = parseCacheControl(value.cache_control);
	const tool = parseNativeBlockTool(value.tool);
	return {
		...value,
		type: value.type,
		...(value.text !== undefined ? { text: value.text } : {}),
		...(cacheControl !== undefined ? { cache_control: cacheControl } : {}),
		...(tool !== undefined ? { tool } : {}),
	};
}

function parseNativeMessage(value: unknown): NativeMessage {
	if (!isRecord(value) || typeof value.role !== "string" || !isUnknownArray(value.content)) {
		throw new Error("expected NativeMessage with string role and content array");
	}
	const content = value.content.map(parseNativeBlock);
	const outputConfig = parseOutputConfig(value.output_config);
	return {
		...value,
		role: value.role,
		content,
		...(outputConfig !== undefined ? { output_config: outputConfig } : {}),
	};
}

function parseThinking(value: unknown): NativePayload["thinking"] {
	if (value === undefined) {
		return undefined;
	}
	if (!isRecord(value) || typeof value.type !== "string") {
		throw new Error("expected thinking object with string type");
	}
	let blockBinding: { prefix_mismatch_behavior: string } | undefined;
	if (value.block_binding !== undefined) {
		if (!isRecord(value.block_binding) || typeof value.block_binding.prefix_mismatch_behavior !== "string") {
			throw new Error("expected thinking.block_binding with string prefix_mismatch_behavior");
		}
		blockBinding = {
			...value.block_binding,
			prefix_mismatch_behavior: value.block_binding.prefix_mismatch_behavior,
		};
	}
	return {
		...value,
		type: value.type,
		...(blockBinding !== undefined ? { block_binding: blockBinding } : {}),
	};
}

function parseNativePayload(value: unknown): NativePayload {
	if (!isRecord(value) || typeof value.model !== "string" || !isUnknownArray(value.messages)) {
		throw new Error("expected NativePayload with string model and messages array");
	}
	const rawSystem = parseOptionalArray(value.system, "NativePayload.system");
	const rawTools = parseOptionalArray(value.tools, "NativePayload.tools");
	const system = rawSystem?.map(parseNativeBlock);
	const tools = rawTools?.map(parseNativeTool);
	const messages = value.messages.map(parseNativeMessage);
	const outputConfig = parseOutputConfig(value.output_config);
	const thinking = parseThinking(value.thinking);
	return {
		...value,
		model: value.model,
		messages,
		...(system !== undefined ? { system } : {}),
		...(tools !== undefined ? { tools } : {}),
		...(outputConfig !== undefined ? { output_config: outputConfig } : {}),
		...(thinking !== undefined ? { thinking } : {}),
	};
}

function isRestoredCatalogSource(source: CatalogSource): boolean {
	return (
		source === "restored" ||
		source.startsWith("restored-") ||
		source === "remote-false" ||
		source === "custom-endpoint" ||
		source === "unrelated-model"
	);
}

function expectedAnthropicUrl(source: CatalogSource): string {
	if (source === "direct") {
		return "https://api.anthropic.com/v1/messages?beta=true";
	}
	if (source === "custom-endpoint") {
		return "https://proxy.invalid/anthropic/v1/messages?beta=true";
	}
	return "https://gateway.ai.cloudflare.com/v1/offline-account/offline-gateway/anthropic/v1/messages?beta=true";
}

function buildOldCatalogModel(
	source: CatalogSource,
	publicModel: Model<"anthropic-messages">,
): Model<"anthropic-messages"> {
	const old: Model<"anthropic-messages"> = {
		...publicModel,
		compat: { ...publicModel.compat },
		headers: { ...publicModel.headers, "x-catalog-source": source },
	};
	delete old.compat?.supportsMidConvoSystemMessages;
	delete old.compat?.supportsMidConvoToolChanges;
	delete old.compat?.supportsMidConvoEffort;
	delete old.compat?.forceAdaptiveThinking;
	delete old.promptCache;
	if (source === "remote-false") {
		old.compat = { ...old.compat, ...ANTHROPIC_OPT_OUT };
		old.promptCache = { short: 113 };
	} else if (source === "restored-values") {
		old.promptCache = { short: 93, long: 5400 };
	} else if (source === "restored-empty") {
		old.promptCache = {};
	} else if (source === "restored-short") {
		old.promptCache = { short: 79 };
	} else if (source === "custom-endpoint") {
		old.baseUrl = "https://proxy.invalid/anthropic";
	} else if (source === "unrelated-model") {
		old.id = "claude-opus-4-6";
	}
	return old;
}

function writeUserModelsOverride(tempDir: string, provider: string, source: CatalogSource): string | null {
	if (!source.startsWith("user-")) {
		return null;
	}
	const modelsPath = join(tempDir, "models.json");
	writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				[provider]: {
					models:
						source === "user-empty" ? [{ id: "claude-opus-5-5", reasoning: true, promptCache: {} }] : undefined,
					modelOverrides: {
						"claude-opus-5-5": {
							compat: ANTHROPIC_OPT_OUT,
							...(source === "user-false" ? { promptCache: { long: 1800 } } : {}),
							headers: { "x-user-override": "kept" },
						},
					},
				},
			},
		}),
	);
	return modelsPath;
}

function createOfflineAnthropicFetch(
	id: string,
	urls: string[],
	headers: Headers[],
	captures: NativePayload[],
): typeof globalThis.fetch {
	return async (input, init) => {
		const request = new Request(input, init);
		urls.push(request.url);
		headers.push(request.headers);
		const payload: unknown =
			request.headers.get("content-encoding") === "gzip"
				? JSON.parse(gunzipSync(Buffer.from(await request.arrayBuffer())).toString("utf8"))
				: await request.json();
		captures.push(parseNativePayload(payload));
		const events = [
			{
				type: "message_start",
				message: {
					id: "offline",
					type: "message",
					role: "assistant",
					content: [],
					model: id,
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 1, output_tokens: 0 },
				},
			},
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 1 },
			},
			{ type: "message_stop" },
		];
		return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	};
}

function payloadBlocks(payload: NativePayload): NativeBlock[] {
	return payload.messages.flatMap((message) => message.content);
}

function semanticAnthropicMessages(payload: NativePayload): NativeMessage[] {
	const parsed: unknown = JSON.parse(
		JSON.stringify(payload.messages.slice(0, -1), (key, value: unknown) =>
			key === "cache_control" ? undefined : value,
		),
	);
	if (!isUnknownArray(parsed)) {
		throw new Error("expected NativeMessage[]");
	}
	return parsed.map(parseNativeMessage);
}

function assertNativeAnthropicCaptures(captures: NativePayload[]): void {
	const [prime, , append, discovered, redefined, removed] = captures;
	for (const payload of captures.slice(1)) {
		expect(JSON.stringify(payload.tools)).toBe(JSON.stringify(prime.tools));
		expect(JSON.stringify(payload.system)).toBe(JSON.stringify(prime.system));
	}
	expect(prime.tools).toEqual([
		expect.objectContaining({ name: "tool_search" }),
		expect.objectContaining({ name: "__pi_deferred_placeholder__", defer_loading: true }),
	]);
	expect(prime.tools?.[0].defer_loading).toBeUndefined();
	// Moving cache breakpoints and the final request-local effort control are not semantic history.
	for (let index = 1; index < captures.length; index++) {
		const before = semanticAnthropicMessages(captures[index - 1]);
		const after = semanticAnthropicMessages(captures[index]);
		expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before));
	}
	expect(payloadBlocks(append).some((block) => block.type === "tool_addition")).toBe(false);
	const addition = payloadBlocks(discovered).find((block) => block.type === "tool_addition");
	expect(addition?.tool?.definition).toMatchObject({
		name: "browse",
		input_schema: { properties: { url: { type: "string" } }, required: ["url"] },
	});
	const additionIndex = discovered.messages.findIndex((message) =>
		message.content.some((block) => block.type === "tool_addition"),
	);
	const discoveryResultIndex = discovered.messages.findIndex((message) =>
		message.content.some((block) => block.type === "tool_result"),
	);
	expect(discoveryResultIndex).toBeGreaterThan(-1);
	expect(additionIndex).toBeGreaterThan(discoveryResultIndex);
	expect(discovered.messages[additionIndex].role).toBe("system");
	const additions = payloadBlocks(redefined).filter((block) => block.type === "tool_addition");
	expect(additions).toHaveLength(2);
	expect(additions[1].tool?.definition).toMatchObject({
		name: "browse",
		input_schema: { properties: { selector: { type: "string" } }, required: ["selector"] },
	});
	expect(additions[1].tool?.definition?.input_schema.properties).not.toHaveProperty("url");
	const redefinitionIndex = redefined.messages.findIndex((message) =>
		message.content.some((block) => Object.hasOwn(block.tool?.definition?.input_schema.properties ?? {}, "selector")),
	);
	expect(redefinitionIndex).toBeGreaterThan(
		redefined.messages.findIndex((message) => message.content.some((block) => block.text === "discovered")),
	);
	expect(payloadBlocks(removed).find((block) => block.type === "tool_removal")?.tool).toEqual({
		type: "tool_reference",
		name: "browse",
	});
	const removalIndex = removed.messages.findIndex((message) =>
		message.content.some((block) => block.type === "tool_removal"),
	);
	expect(removalIndex).toBeGreaterThan(
		removed.messages.findIndex((message) => message.content.some((block) => block.text === "redefined")),
	);
	for (const [index, payload] of captures.entries()) {
		expect(payload.output_config).toEqual({ effort: "low" });
		expect(payload.thinking).toMatchObject({
			type: "adaptive",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
		expect(payload.messages.at(-1)).toEqual({
			role: "system",
			content: [],
			output_config: { effort: index >= 6 ? "low" : "high" },
		});
	}
}

function assertFallbackAnthropicCaptures(captures: NativePayload[]): void {
	const [prime, , , discovered, redefined, removed] = captures;
	expect(discovered.tools?.find((tool) => tool.name === "browse")?.input_schema).toMatchObject({
		properties: { url: { type: "string" } },
	});
	expect(redefined.tools?.find((tool) => tool.name === "browse")?.input_schema).toMatchObject({
		properties: { selector: { type: "string" } },
	});
	expect(removed.tools?.some((tool) => tool.name === "browse")).toBe(false);
	expect(redefined.system).toEqual(prime.system);
	for (const payload of captures) {
		expect(payload.tools?.some((tool) => Boolean(tool.defer_loading))).toBe(false);
		expect(
			payloadBlocks(payload).some((block) => block.type === "tool_addition" || block.type === "tool_removal"),
		).toBe(false);
	}
}

async function setupAnthropicCatalogRuntime(
	tempDir: string,
	source: CatalogSource,
	catalogFetch: MockInstance<typeof globalThis.fetch>,
) {
	const provider = source === "direct" ? "anthropic" : "cloudflare-ai-gateway";
	const publicModel = getBuiltinModel(provider, "claude-opus-5-5");
	const old = buildOldCatalogModel(source, publicModel);
	const generatedAt = requireDefined(getBuiltinModelDataGeneratedAt(), "bundled catalog generation timestamp");
	const newer = generatedAt + 2000;
	const store = new InMemoryModelsStore();
	const restored = isRestoredCatalogSource(source);
	if (restored) {
		await store.write(provider, { models: [old], lastModified: newer });
	}
	const credentials = AuthStorage.inMemory();
	await credentials.modify(provider, async () => ({
		type: "api_key",
		key: "offline-gateway-key",
		env: { CLOUDFLARE_ACCOUNT_ID: "offline-account", CLOUDFLARE_GATEWAY_ID: "offline-gateway" },
	}));
	const modelsPath = writeUserModelsOverride(tempDir, provider, source);
	const runtime = await ModelRuntime.create({
		credentials,
		modelsPath,
		modelsStore: store,
		allowModelNetwork: false,
		catalogBaseUrl: "https://catalog.invalid",
	});
	const fetchedPaths: string[] = [];
	let refreshErrorCount = 0;
	if (source === "fetched") {
		catalogFetch.mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			fetchedPaths.push(new URL(request.url).pathname);
			return new Response(JSON.stringify([old]), {
				headers: { "last-modified": new Date(newer).toUTCString() },
			});
		});
		runtime.setOffline(false);
		const refreshed = await runtime.refresh({ providers: [provider], allowNetwork: true, force: true });
		refreshErrorCount = refreshed.errors.size;
		runtime.setOffline(true);
	}
	expect(refreshErrorCount).toBe(0);
	expect(catalogFetch).toHaveBeenCalledTimes(source === "fetched" ? 1 : 0);
	expect(fetchedPaths).toEqual(source === "fetched" ? ["/api/models/providers/cloudflare-ai-gateway"] : []);

	const id = source === "unrelated-model" ? "claude-opus-4-6" : "claude-opus-5-5";
	const model =
		source === "public-generated" || source === "direct" ? publicModel : runtime.getPhysicalModel(provider, id);
	if (!model || !hasApi(model, "anthropic-messages")) {
		throw new Error("Missing native Cloudflare model");
	}
	const preparedProvider = requireDefined(runtime.getProvider(provider), "prepared provider");
	return { id, model, runtime, preparedProvider, restored };
}

function assertCommonAnthropicHeadersAndMetadata({
	source,
	id,
	native,
	restored,
	urls,
	headers,
	captures,
}: {
	source: CatalogSource;
	id: string;
	native: boolean;
	restored: boolean;
	urls: string[];
	headers: Headers[];
	captures: NativePayload[];
}): void {
	const expectedUrl = expectedAnthropicUrl(source);
	for (const url of urls) {
		expect(url).toBe(expectedUrl);
	}
	const expectedHeaderEntries: Array<[string, string]> = [];
	if (restored || source === "fetched") {
		expectedHeaderEntries.push(["x-catalog-source", source]);
	}
	if (source.startsWith("user-")) {
		expectedHeaderEntries.push(["x-user-override", "kept"]);
	}
	for (const [index, payload] of captures.entries()) {
		expect(payload.model).toBe(id);
		expect(headers[index].get("cf-aig-authorization")).toBe(
			source === "direct" ? null : "Bearer offline-gateway-key",
		);
		expect(headers[index].has("authorization")).toBe(false);
		expect(headers[index].get("x-api-key")).toBe(source === "direct" ? "offline-gateway-key" : null);
		expect(expectedHeaderEntries.map(([name]) => [name, headers[index].get(name)])).toEqual(expectedHeaderEntries);
	}
	for (const header of headers) {
		for (const beta of ANTHROPIC_BETAS) {
			expect((header.get("anthropic-beta") ?? "").includes(beta)).toBe(native);
		}
	}
}

async function runAnthropicCatalogScenario({
	source,
	native,
	shortTtlMs,
	longTtlMs,
}: {
	source: CatalogSource;
	native: boolean;
	shortTtlMs: number | undefined;
	longTtlMs: number | undefined;
}) {
	let owner!: ExtensionAPI;
	const h = await createHarness({
		models: [{ id: "journal-driver", reasoning: true }],
		settings: { cacheWarming: "off", compaction: { enabled: false } },
		initialActiveToolNames: ["tool_search"],
		extensionFactories: [
			createToolSearchExtension(),
			(pi) => {
				owner = pi;
				pi.registerTool({
					name: "browse",
					label: "Browse",
					description: "Inspect a page",
					exposure: "deferred",
					parameters: Type.Object({ url: Type.String() }),
					execute: async () => ({ content: [{ type: "text", text: "inspected" }], details: undefined }),
				});
			},
		],
	});
	let sdk: Awaited<ReturnType<typeof createAgentSession>> | undefined;
	let preparation: MockInstance<Provider["streamSimple"]> | undefined;
	const catalogFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		throw new Error("Unexpected network request");
	});
	try {
		const { id, model, runtime, preparedProvider, restored } = await setupAnthropicCatalogRuntime(
			h.tempDir,
			source,
			catalogFetch,
		);
		preparation = vi.spyOn(preparedProvider, "streamSimple");
		sdk = await createAgentSession({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			model,
			modelRuntime: runtime,
			thinkingLevel: "high",
			settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
			sessionManager: SessionManager.inMemory(h.tempDir),
			resourceLoader: createTestResourceLoader(),
			tools: [],
		});
		const activeSdk = sdk;
		const captures: NativePayload[] = [];
		const headers: Headers[] = [];
		const urls: string[] = [];
		const failures: string[] = [];
		const fetch = createOfflineAnthropicFetch(id, urls, headers, captures);
		const capture = async (
			context: TranscriptContext,
			reasoning: "high" | "low" = "high",
			cacheRetention: CacheRetention = "short",
		) => {
			const stream = await activeSdk.session.agent.streamFunction(model, context, {
				fetch,
				reasoning,
				cacheRetention,
			});
			const result = await stream.result();
			if (result.stopReason !== "stop") {
				failures.push(result.errorMessage ?? result.stopReason);
			}
		};
		let continuationContext: TranscriptContext | undefined;
		await h.session.bindExtensions({});
		h.setResponses([
			async (context) => {
				await capture(context);
				return fauxAssistantMessage(fauxToolCall("tool_search", { query: "weather forecast" }), {
					stopReason: "toolUse",
				});
			},
			async (context) => {
				await capture(context);
				return fauxAssistantMessage("listed");
			},
			async (context) => {
				await capture(context);
				return fauxAssistantMessage(fauxToolCall("tool_search", { query: "inspect page" }), {
					stopReason: "toolUse",
				});
			},
			async (context) => {
				await capture(context);
				return fauxAssistantMessage("discovered");
			},
			async (context) => {
				await capture(context);
				return fauxAssistantMessage("redefined");
			},
			async (context) => {
				await capture(context);
				return fauxAssistantMessage("removed");
			},
			async (context) => {
				continuationContext = context;
				await capture(context, "low");
				return fauxAssistantMessage("continued");
			},
			async (context) => {
				continuationContext = context;
				await capture(context, "low");
				return fauxAssistantMessage("reconnected");
			},
		]);
		await h.session.prompt("Prime");
		await h.session.prompt("Load browser");
		owner.registerTool({
			name: "browse",
			label: "Browse",
			description: "Find an element",
			exposure: "deferred",
			parameters: Type.Object({ selector: Type.String() }),
			execute: async () => ({ content: [{ type: "text", text: "found" }], details: undefined }),
		});
		await h.session.prompt("Use the new definition");
		h.session.setActiveToolsByName(["tool_search"]);
		await h.session.prompt("Withdraw browser");
		await h.session.prompt("Continue at low effort");
		owner.registerTool({
			name: "late",
			label: "Late",
			description: "Connected later",
			exposure: "deferred",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
		});
		await h.session.prompt("After reconnect");
		expect(failures).toEqual([]);
		expect(captures).toHaveLength(8);
		const [prime, listed, , , , , low, reconnected] = captures;
		expect(JSON.stringify(prime.system)).toContain("tool_search: ");
		expect(JSON.stringify(listed)).not.toContain('"name":"browse"');
		expect(reconnected.system).toEqual(prime.system);
		expect(reconnected.tools).toEqual(low.tools);
		expect(h.session.getActiveToolNames()).not.toContain("late");
		assertCommonAnthropicHeadersAndMetadata({ source, id, native, restored, urls, headers, captures });
		const [preparedModel, , preparedOptions] = preparation.mock.calls[0];
		expect(getPromptCacheTtlMs(preparedModel, preparedOptions)).toBe(shortTtlMs);
		expect(prime.system?.[0].cache_control).toEqual({ type: "ephemeral" });
		const activeContinuation = requireDefined(continuationContext, "continuation context");
		for (const retention of ["long", "none"] as const) {
			await capture(activeContinuation, "low", retention);
			const [requestModel, , requestOptions] = requireDefined(
				preparation.mock.calls.at(-1),
				"last preparation call",
			);
			expect(getPromptCacheTtlMs(requestModel, requestOptions)).toBe(retention === "long" ? longTtlMs : undefined);
			expect(captures.at(-1)?.system?.[0].cache_control).toEqual(
				retention === "long" ? { type: "ephemeral", ttl: "1h" } : undefined,
			);
		}
		expect(failures).toEqual([]);
		expect(captures).toHaveLength(10);
		return { captures: captures.slice(0, 8), low };
	} finally {
		preparation?.mockRestore();
		await sdk?.session.dispose();
		catalogFetch.mockRestore();
		h.cleanup();
	}
}

// Real SDK/provider serialization, with offline transport; this does not qualify signed replay or live cache hits.
it.each([
	{ source: "direct", shortTtlMs: 300_000, longTtlMs: 3_600_000 },
	{ source: "public-generated", shortTtlMs: 300_000, longTtlMs: 3_600_000 },
	{ source: "bundled", shortTtlMs: 300_000, longTtlMs: 3_600_000 },
	{ source: "restored", shortTtlMs: 300_000, longTtlMs: 3_600_000 },
	{ source: "fetched", shortTtlMs: 300_000, longTtlMs: 3_600_000 },
	{ source: "restored-values", shortTtlMs: 93_000, longTtlMs: 5_400_000 },
	{ source: "restored-empty", shortTtlMs: undefined, longTtlMs: undefined },
	{ source: "restored-short", shortTtlMs: 79_000, longTtlMs: undefined },
] as const)(
	"$source Anthropic catalog preserves native SDK prefixes and cache lifetimes",
	async ({ source, shortTtlMs, longTtlMs }) => {
		const { captures } = await runAnthropicCatalogScenario({ source, native: true, shortTtlMs, longTtlMs });
		expect(captures).toHaveLength(8);
		assertNativeAnthropicCaptures(captures);
	},
);

it.each([
	{ source: "remote-false", shortTtlMs: 113_000, longTtlMs: undefined },
	{ source: "user-false", shortTtlMs: 300_000, longTtlMs: 1_800_000 },
] as const)(
	"$source Anthropic catalog respects opt-outs and disables adaptive thinking",
	async ({ source, shortTtlMs, longTtlMs }) => {
		const { captures, low } = await runAnthropicCatalogScenario({ source, native: false, shortTtlMs, longTtlMs });
		expect(captures).toHaveLength(8);
		assertFallbackAnthropicCaptures(captures);
		expect(low.thinking?.type).toBe("enabled");
	},
);

it.each([
	{ source: "custom-endpoint", shortTtlMs: undefined, longTtlMs: undefined },
	{ source: "unrelated-model", shortTtlMs: undefined, longTtlMs: undefined },
	{ source: "user-empty", shortTtlMs: undefined, longTtlMs: undefined },
] as const)("$source Anthropic catalog respects non-native fallbacks", async ({ source, shortTtlMs, longTtlMs }) => {
	const { captures } = await runAnthropicCatalogScenario({ source, native: false, shortTtlMs, longTtlMs });
	expect(captures).toHaveLength(8);
	assertFallbackAnthropicCaptures(captures);
});

it("keeps Gemini 4 Interactions system instruction and steps stable across mid-session system updates", async () => {
	const model = getBuiltinModel("google", "gemini-4-neon");
	const captures: GoogleCapture[] = [];
	let currentCwd = "/tmp/initial-cwd";
	const h = await createHarness({
		initialActiveToolNames: ["tool_search"],
		extensionFactories: [
			createToolSearchExtension(),
			(pi) => {
				pi.on("before_agent_start", (event) => {
					event.systemPromptOptions.cwd = currentCwd;
				});
			},
		],
	});
	try {
		await h.session.bindExtensions({});
		h.setResponses(
			["turn 1 done", "turn 2 done", "turn 3 done"].map((text) => async (context: TranscriptContext) => {
				captures.push(await captureGoogleRequest(model, context));
				return fauxAssistantMessage(text);
			}),
		);
		await h.session.prompt("First turn");
		// Changing cwd mid-session emits a system prompt section diff (e.g. change_dir).
		currentCwd = "/tmp/updated-cwd";
		await h.session.prompt("Second turn after system update");
		await h.session.prompt("Third turn steady state");

		expectStableGooglePrefix(captures);
		const systemInput = captures[1].input.at(-2);
		if (!isRecord(systemInput) || !Array.isArray(systemInput.content)) {
			throw new Error("expected system_input entry");
		}
		const firstPart: unknown = systemInput.content[0];
		if (!isRecord(firstPart) || typeof firstPart.text !== "string") {
			throw new Error("expected text content block");
		}
		expect(firstPart.text).toContain("/tmp/updated-cwd");
		expect(systemInput).toEqual({
			type: "system_input",
			content: [{ type: "text", text: firstPart.text }],
		});
	} finally {
		h.cleanup();
	}
});

async function runGeminiToolSearchScenario(
	modelId: "gemini-4-neon" | "gemini-4-carbon" | "gemini-3.8-flash",
	toolSupport: "changes" | "none",
) {
	const model = getBuiltinModel("google", modelId);
	expect(getMidConvoToolSupport(model)).toBe(toolSupport);
	const captures: GoogleCapture[] = [];
	const h = await createHarness({
		settings: { cacheWarming: "off" },
		initialActiveToolNames: ["codemode", "tool_search"],
		extensionFactories: [
			createCodemodeExtension(),
			createToolSearchExtension(),
			(pi) => {
				pi.registerTool({
					name: "linear_get_issue",
					label: "linear_get_issue",
					description: "Fetch a Linear issue by ID.",
					exposure: "deferred",
					parameters: Type.Object({ id: Type.String() }),
					execute: async (_id, { id: issueId }) => ({
						content: [{ type: "text", text: `issue:${issueId}` }],
						details: {},
					}),
				});
			},
		],
	});
	try {
		await h.session.bindExtensions({});
		await setModelWithFauxResponses(h, model);
		h.setResponses([
			async (context) => {
				captures.push(await captureGoogleRequest(model, context));
				return fauxAssistantMessage(fauxToolCall("tool_search", { query: "linear issue" }), {
					stopReason: "toolUse",
				});
			},
			async (context) => {
				captures.push(await captureGoogleRequest(model, context));
				return fauxAssistantMessage(
					toolSupport === "changes"
						? fauxToolCall("linear_get_issue", { id: "LIN-1" })
						: fauxToolCall("codemode", { code: 'return await tools.linear_get_issue({ id: "LIN-1" });' }),
					{ stopReason: "toolUse" },
				);
			},
			async (context) => {
				captures.push(await captureGoogleRequest(model, context));
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("Look up LIN-1");

		expectStableGooglePrefix(captures);
		const [first, second, third] = captures;
		expect(JSON.stringify(first.tools)).not.toContain('"linear_get_issue"');
		expect(JSON.stringify(third.input.at(-1))).toContain("issue:LIN-1");
		return { first, second, activeTools: h.session.getActiveToolNames() };
	} finally {
		h.cleanup();
	}
}

it.each(["gemini-4-neon", "gemini-4-carbon"] as const)(
	"keeps %s tools and prefix stable across tool_search when codemode is active",
	async (id) => {
		const { first, second, activeTools } = await runGeminiToolSearchScenario(id, "changes");
		expect(first.tools).toContainEqual(expect.objectContaining({ type: "tool_search", execution: "client" }));
		expect(second.input.at(-1)).toMatchObject({
			type: "function_result",
			name: "tool_search",
			result: [
				expect.objectContaining({ type: "function", name: "linear_get_issue" }),
				expect.objectContaining({ type: "text" }),
			],
		});
		expect(activeTools).toEqual(["codemode", "tool_search", "linear_get_issue"]);
	},
);

it("keeps gemini-3.8-flash tools and prefix stable across tool_search when codemode is active", async () => {
	const { second, activeTools } = await runGeminiToolSearchScenario("gemini-3.8-flash", "none");
	expect(JSON.stringify(second.input.at(-1))).toContain("declare const tools: { linear_get_issue(");
	expect(activeTools).toEqual(["codemode", "tool_search"]);
});

it("keeps the Gemini 4 Neon tool list across compactions and replays the active tools in the first system input", async () => {
	const model = getBuiltinModel("google", "gemini-4-neon");
	const captures: GoogleCapture[] = [];
	const activeAfterCompaction: string[][] = [];
	await runSessionWithLoadsAndCompactions(
		async (context) => {
			captures.push(await captureGoogleRequest(model, context));
		},
		(names) => activeAfterCompaction.push(names),
		model,
	);
	expect(activeAfterCompaction[0]).toContain("browse");
	expect(activeAfterCompaction[1]).toEqual(expect.arrayContaining(["browse", "fetch_page"]));
	const [first, , , afterFirst, , , afterSecond] = captures;
	expect(first.tools).toEqual([expect.objectContaining({ name: "tool_search", type: "tool_search" })]);
	for (const capture of captures) {
		expect(capture.tools).toEqual(first.tools);
	}
	for (const [capture, names] of [
		[afterFirst, ["browse"]],
		[afterSecond, ["browse", "fetch_page"]],
	] as const) {
		const [systemInput, userInput] = capture.input.slice(0, 2);
		if (!isRecord(systemInput) || !Array.isArray(systemInput.added_tools) || !isRecord(userInput)) {
			throw new Error("expected system_input and user_input entries");
		}
		expect(Object.keys(systemInput).sort()).toEqual(["added_tools", "type"]);
		expect(systemInput.type).toBe("system_input");
		expect(
			systemInput.added_tools.map((tool: unknown) => {
				if (!isRecord(tool)) {
					throw new Error("expected added_tools item");
				}
				return { type: tool.type, name: tool.name };
			}),
		).toEqual(names.map((name) => ({ type: "function", name })));
		expect(userInput.type).toBe("user_input");
	}
});

interface GoogleCapture {
	input: unknown[];
	instruction?: unknown;
	tools?: unknown[];
}

function streamForGoogleModel(
	model: Model<Api>,
	context: TranscriptContext,
	options: { apiKey: string; onPayload: (value: unknown) => void },
) {
	if (hasApi(model, "google-interactions")) {
		return googleStream(model, context, options);
	}
	if (hasApi(model, "google-generative-ai")) {
		return generateContentStream(model, context, options);
	}
	throw new Error(`unsupported Google model API: ${model.api}`);
}

function isUnknownArray(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

function parseOptionalArray(value: unknown, label: string): unknown[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!isUnknownArray(value)) {
		throw new Error(`Expected ${label} to be an array`);
	}
	return value;
}

async function captureGoogleRequest(model: Model<Api>, context: TranscriptContext): Promise<GoogleCapture> {
	let capture: GoogleCapture | undefined;
	const options = {
		apiKey: "offline-key",
		onPayload(value: unknown) {
			const body: unknown = structuredClone(value);
			if (!isRecord(body)) {
				throw new Error("Expected a Google payload object");
			}
			if (body.config !== undefined && !isRecord(body.config)) {
				throw new Error("Expected Google payload config to be an object");
			}
			const config = isRecord(body.config) ? body.config : undefined;
			const bodyInput = parseOptionalArray(body.input, "Google payload input");
			const bodyContents = parseOptionalArray(body.contents, "Google payload contents");
			const input = bodyInput ?? bodyContents;
			if (!input) {
				throw new Error("Expected a Google conversation");
			}
			const bodyTools = parseOptionalArray(body.tools, "Google payload tools");
			const configTools = parseOptionalArray(config?.tools, "Google payload config.tools");
			const tools = bodyTools ?? configTools;
			capture = {
				input,
				tools,
				instruction: body.system_instruction ?? config?.systemInstruction,
			};
			throw new Error("offline payload captured");
		},
	};
	const stream = streamForGoogleModel(model, context, options);
	expect((await stream.result()).errorMessage).toContain("offline payload captured");
	if (!capture) {
		throw new Error("No Google payload was captured");
	}
	return capture;
}

function expectStableGooglePrefix(captures: GoogleCapture[]): void {
	expect(captures).toHaveLength(3);
	const [first, second, third] = captures;
	expect(second.instruction).toEqual(first.instruction);
	expect(third.instruction).toEqual(first.instruction);
	expect(second.tools).toEqual(first.tools);
	expect(third.tools).toEqual(first.tools);
	expect(second.input.slice(0, first.input.length)).toEqual(first.input);
	expect(third.input.slice(0, second.input.length)).toEqual(second.input);
}

async function setModelWithFauxResponses(h: Harness, model: Model<Api>): Promise<void> {
	const fauxDispatch = h.session.agent.streamFunction;
	h.session.agent.streamFunction = (_model, context, options) => fauxDispatch(h.getModel(), context, options);
	await h.authStorage.modify(model.provider, async () => ({ type: "api_key", key: "offline-key" }));
	await h.session.setModel(model);
}
