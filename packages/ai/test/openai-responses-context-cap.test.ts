import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { streamSimple as azure } from "../src/api/azure-openai-responses.ts";
import { isRecord } from "../src/api/json-request.ts";
import { streamSimple as codex } from "../src/api/openai-codex-responses.ts";
import { streamSimple as openai } from "../src/api/openai-responses.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type {
	Api,
	Message,
	Model,
	ProviderSummary,
	SimpleStreamOptions,
	StreamFunction,
	SystemMessage,
	Tool,
} from "../src/types.ts";
import { calculateReplayContextTokens, projectToolBudget } from "../src/utils/estimate.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

type WireRequest = Record<string, unknown> & { input: readonly unknown[]; max_output_tokens: number };

const limits = { baseUrl: "https://responses.test/openai/v1", contextWindow: 20_000, maxTokens: 12_000 };
const openaiModel = { ...getBuiltinModel("openai", "gpt-6.2-sol"), ...limits };
const azureModel = { ...getBuiltinModel("azure", "gpt-6.2-sol"), ...limits };
const codexKey = `test.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline" } }))}.test`;

function adapter<TApi extends Api>(
	stream: StreamFunction<TApi, SimpleStreamOptions>,
	model: Model<TApi>,
	apiKey = "sk-test",
) {
	return {
		name: model.api,
		async send(this: void, messages: Message[], maxTokens?: number) {
			let payload: WireRequest | undefined;
			const reply = await stream(model, normalizeContext({ messages }), {
				apiKey,
				cacheRetention: "none",
				transport: "sse",
				...(maxTokens === undefined ? {} : { maxTokens }),
				fetch: async (_, init) => {
					assert(typeof init?.body === "string", "Expected a JSON request");
					const request: unknown = JSON.parse(init.body);
					assert(isRecord(request), "Expected a request object");
					const { input, max_output_tokens } = request;
					assert(Array.isArray(input), "Expected an input item list");
					assert(typeof max_output_tokens === "number", "Expected an output cap");
					payload = { ...request, input, max_output_tokens };
					const events = [
						{
							type: "response.output_item.done",
							output_index: 0,
							item: {
								type: "message",
								id: "msg_test",
								role: "assistant",
								status: "completed",
								content: [{ type: "output_text", text: "Done.", annotations: [] }],
							},
						},
						{
							type: "response.completed",
							response: {
								id: "resp_test",
								status: "completed",
								usage: { input_tokens: 10_000, output_tokens: 2, total_tokens: 10_002 },
							},
						},
					];
					return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
						headers: { "content-type": "text/event-stream" },
					});
				},
			}).result();
			expect(reply.stopReason, reply.errorMessage).toBe("stop");
			assert(payload, "Expected a captured request");
			return { payload, reply };
		},
	};
}

const adapters = [
	adapter(openai, openaiModel),
	adapter(azure, azureModel),
	adapter(codex, { ...getBuiltinModel("openai-codex", "gpt-6.2-sol"), ...limits }, codexKey),
];

const parameters = { type: "object", properties: {}, additionalProperties: false };
const obsoleteTool: Tool = { name: "obsolete_tool", description: " Old".repeat(3200), parameters };
const activeTool: Tool = { name: "active_tool", description: "Current tool.", parameters };
const extraTool: Tool = { name: "extra_tool", description: "Later addition.", parameters };
const initial: SystemMessage = { role: "system", content: "Base.", toolsAdded: [obsoleteTool], timestamp: 0 };
const shorter: SystemMessage = { ...initial, toolsAdded: [{ ...obsoleteTool, description: "Old." }] };
const replacement: SystemMessage = {
	role: "system",
	content: "Updated.",
	toolsRemoved: [{ name: obsoleteTool.name }],
	toolsAdded: [activeTool],
	timestamp: 2,
};
const question = { role: "user", content: " cat".repeat(5400), timestamp: 3 } as const;
const next = { role: "user", content: "Next.", timestamp: 4 } as const;

function declarations({ tools, input }: WireRequest) {
	const names = (entries: readonly unknown[]) =>
		entries.flatMap((tool) => (isRecord(tool) && tool.type === "function" ? [tool.name] : []));
	assert(tools === undefined || Array.isArray(tools), "Expected top-level tool declarations");
	return {
		topLevel: tools ? names(tools) : [],
		inline: input.flatMap((item) => {
			if (!isRecord(item) || (item.type !== "additional_tools" && item.type !== "tool_search_output")) {
				return [];
			}
			assert(Array.isArray(item.tools), "Expected inline tool declarations");
			return [{ type: item.type, tools: names(item.tools) }];
		}),
	};
}

describe("Responses output cap", () => {
	it.each(adapters)("prices the folded transcript after context edits on $name", async ({ name, send }) => {
		const measuredPrefix: Message[] = [
			initial,
			{ role: "user", content: "Earlier turn.", timestamp: 1 },
			replacement,
			question,
		];
		const { reply } = await send(measuredPrefix);
		const stable = await send([...measuredPrefix, reply, next]);
		// The measured 10,002 tokens, two estimated suffix tokens, and 4,096 reserved.
		expect(stable.payload.max_output_tokens).toBe(5900);

		// Omitting the earlier user message makes the system updates adjacent at the start of the replay.
		const tail: Message[] = [replacement, question, { ...reply, contextUsage: "stale-prefix" }, next];
		const { payload } = await send([initial, ...tail]);
		const equivalent = await send([shorter, ...tail]);
		expect(declarations(payload)).toEqual(
			name === "azure-openai-responses"
				? { topLevel: ["active_tool"], inline: [] }
				: { topLevel: [], inline: [{ type: "additional_tools", tools: ["active_tool"] }] },
		);
		expect(payload).toEqual(equivalent.payload);
		expect(payload.max_output_tokens).toBeGreaterThan(stable.payload.max_output_tokens);
		expect((await send([initial, ...tail], 2048)).payload).toEqual({ ...payload, max_output_tokens: 2048 });
	});

	it("reprices a measured prefix when Azure replaces its request-level tool declaration", async () => {
		const { send } = adapter(azure, azureModel);
		const { reply, payload: first } = await send([initial, question]);
		const update = { ...replacement, timestamp: reply.timestamp };
		const { payload } = await send([initial, question, reply, update, next]);
		const { payload: unmeasured } = await send([
			initial,
			question,
			{ ...reply, contextUsage: "stale-prefix" },
			update,
			next,
		]);
		expect(declarations(first)).toEqual({ topLevel: ["obsolete_tool"], inline: [] });
		expect(declarations(payload)).toEqual({ topLevel: ["active_tool"], inline: [] });
		expect(payload).toEqual(unmeasured);
	});

	it.each([
		{
			mode: "current tools",
			compat: {},
			topLevel: ["active_tool", "extra_tool"],
			inline: [],
		},
		{
			mode: "additions",
			compat: { supportsToolSearch: true },
			topLevel: ["active_tool"],
			inline: [{ type: "tool_search_output", tools: ["extra_tool"] }],
		},
		{
			mode: "changes",
			compat: { supportsAdditionalTools: true },
			topLevel: [],
			inline: [
				{ type: "additional_tools", tools: ["obsolete_tool"] },
				{ type: "additional_tools", tools: ["active_tool"] },
				{ type: "additional_tools", tools: ["extra_tool"] },
			],
		},
	])(
		"prices the actual tool declarations with native system messages and $mode",
		async ({ mode, compat, topLevel, inline }) => {
			const { send } = adapter(openai, {
				...openaiModel,
				compat: { supportsMidConvoSystemMessages: true, ...compat },
			});
			const tail: Message[] = [
				{ role: "user", content: "Earlier turn.", timestamp: 1 },
				replacement,
				question,
				{ role: "system", content: "", toolsAdded: [extraTool], timestamp: 3 },
				next,
			];
			const { payload } = await send([initial, ...tail]);
			const shortened = await send([shorter, ...tail]);
			expect(declarations(payload)).toEqual({ topLevel, inline });
			expect(isDeepStrictEqual(payload, shortened.payload)).toBe(mode !== "changes");
			expect(Math.sign(payload.max_output_tokens - shortened.payload.max_output_tokens)).toBe(
				mode === "changes" ? -1 : 0,
			);
		},
	);

	it("keeps the existing inline tool prefix when replaying a provider summary", async () => {
		const { send } = adapter(openai, openaiModel);
		const providerSummary: ProviderSummary = {
			provider: openaiModel.provider,
			api: openaiModel.api,
			model: openaiModel.id,
			block: { type: "compaction", encrypted_content: "opaque" },
			scope: "window",
			outputTokens: 50,
		};
		const source = [{ ...initial, providerSummary }, replacement, question];
		const { payload } = await send(source);
		const shortened = await send([{ ...shorter, providerSummary }, replacement, question]);
		expect(payload.input).toContainEqual(providerSummary.block);
		expect(declarations(payload)).toEqual({
			topLevel: [],
			inline: [
				{ type: "additional_tools", tools: ["obsolete_tool"] },
				{ type: "additional_tools", tools: ["active_tool"] },
			],
		});
		expect(payload.max_output_tokens).toBeLessThan(shortened.payload.max_output_tokens);
		// Roam exposes a local alias for budgeting, then dispatches to the physical provider.
		const alias = { ...openaiModel, provider: "catalog-alias", underlyingProvider: openaiModel.provider };
		const projected = projectToolBudget(source, alias);
		expect(calculateReplayContextTokens(projected.messages, { model: alias })).toBe(
			calculateReplayContextTokens(source, { model: openaiModel }),
		);
	});

	it("folds all leading tools when an aliased route cannot replay the summary", async () => {
		const { send } = adapter(openai, openaiModel);
		const alias = { ...openaiModel, provider: "catalog-alias", underlyingProvider: openaiModel.provider };
		const providerSummary: ProviderSummary = {
			provider: alias.provider,
			api: openaiModel.api,
			model: openaiModel.id,
			block: { type: "compaction", encrypted_content: "foreign" },
			scope: "window",
		};
		const addition: SystemMessage = { role: "system", content: "", toolsAdded: [extraTool], timestamp: 3 };
		const source = [{ ...initial, providerSummary }, replacement, addition, next];
		const { payload } = await send(source);
		expect(payload.input).not.toContainEqual(providerSummary.block);
		expect(declarations(payload)).toEqual({
			topLevel: [],
			inline: [{ type: "additional_tools", tools: ["active_tool", "extra_tool"] }],
		});
		expect(projectToolBudget(source, alias).messages).toEqual(projectToolBudget(source, openaiModel).messages);
	});
});
