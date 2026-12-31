import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import type {
	BetaInputTransformation,
	BetaIterationsUsage,
	BetaRequestToolAdditionBlock,
	BetaRequestToolRemovalBlock,
	BetaStopReason,
	BetaSystemMessageParam,
	BetaTextBlockParam,
	BetaTool,
	BetaCacheControlEphemeral as CacheControlEphemeral,
	BetaContentBlockParam as ContentBlockParam,
	BetaMessageParam as MessageParam,
	BetaRawMessageStreamEvent as RawMessageStreamEvent,
	BetaRefusalStopDetails as RefusalStopDetails,
	MessageCreateParamsStreaming as SdkMessageCreateParamsStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import {
	ANTHROPIC_FEDERATION_RULE_ID_ENV,
	ANTHROPIC_IDENTITY_TOKEN_FILE_ENV,
	ANTHROPIC_ORGANIZATION_ID_ENV,
	ANTHROPIC_SERVICE_ACCOUNT_ID_ENV,
	ANTHROPIC_WORKSPACE_ID_ENV,
} from "../env-api-keys.ts";
import { calculateCost, getMidConvoToolSupport, mergeHeaders } from "../models.ts";
import { wroteProviderSummary } from "../provider-summary.ts";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import type {
	Api,
	AssistantMessage,
	CacheRetention,
	DocumentAttachment,
	ImageContent,
	JsonObject,
	Message,
	Model,
	ProviderEnv,
	ProviderHeaders,
	ProviderStreams,
	SimpleStreamOptions,
	StopReason,
	StreamFunction,
	StreamOptions,
	SystemMessage,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolResultMessage,
	Usage,
	VideoContent,
} from "../types.ts";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { DOCUMENT_MIME_TYPES, documentFilename, documentOmission } from "../utils/document.ts";
import { withCauseDetail } from "../utils/error-body.ts";
import { budgetTranscript } from "../utils/estimate.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { shortHash } from "../utils/hash.ts";
import { headersToRecord } from "../utils/headers.ts";
import { type ClientIdentity, getIdentityHeaders } from "../utils/identity.ts";
import { parseJsonWithRepair } from "../utils/json-parse.ts";
import {
	applyOpenRouterReportedCost,
	isOpenRouterModel,
	type OpenRouterUsageAccounting,
} from "../utils/openrouter-cost.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { createAnthropicRequestCompressionFetch } from "../utils/request-compression.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { type ServerSentEvent, SseDecoder } from "../utils/sse.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "../utils/text.ts";
import {
	countLeadingSystemMessages,
	getCurrentTools,
	getInitialSystemMessage,
	resolveTranscript,
	type TranscriptContext,
} from "../utils/transcript.ts";
import { splitErrorToolResultMedia, transformMessages, withoutAudio } from "../utils/transform-messages.ts";
import { videoWireMimeType } from "../utils/video.ts";
import type { UnsupportedStrictSchemaKeywordCheck } from "./constrained-sampling.ts";
import { buildCopilotDynamicHeaders, hasCopilotVisionInput } from "./github-copilot-headers.ts";
import { inlineVideo } from "./inline-video.ts";
import {
	adjustMaxTokensForThinking,
	buildBaseOptions,
	clampClaudeThinkingBudget,
	clampMaxTokensToContext,
	clampThinkingBudgetToAnswerRoom,
	MIN_THINKING_BUDGET_TOKENS,
} from "./simple-options.ts";
import { planStrictTools } from "./strict-tool-limits.ts";
import {
	haveStrictToolsBeenRejected,
	markStrictToolsRejected,
	strictToolRejectionReason,
} from "./strict-tool-rejections.ts";
import { normalizeToolCallId64 } from "./transform-messages.ts";

/**
 * Resolve cache retention preference.
 * Defaults to "short" and uses PI_CACHE_RETENTION for backward compatibility.
 */
function resolveCacheRetention(cacheRetention?: CacheRetention, env?: ProviderEnv): CacheRetention {
	if (cacheRetention) {
		return cacheRetention;
	}
	if (getProviderEnvValue("PI_CACHE_RETENTION", env) === "long") {
		return "long";
	}
	return "short";
}

function getCacheControl(
	model: Model<"anthropic-messages">,
	cacheRetention?: CacheRetention,
	env?: ProviderEnv,
): { retention: CacheRetention; cacheControl?: CacheControlEphemeral } {
	const retention = resolveCacheRetention(cacheRetention, env);
	if (retention === "none") {
		return { retention };
	}
	const ttl = retention === "long" && getAnthropicCompat(model).supportsLongCacheRetention ? "1h" : undefined;
	return {
		retention,
		cacheControl: { type: "ephemeral", ...(ttl && { ttl }) },
	};
}

// Stealth mode: Mimic Claude Code's tool naming exactly
const claudeCodeVersion = "2.1.322";

// Claude Code 2.x tool names (canonical casing)
// Source: https://cchistory.mariozechner.at/data/prompts-2.1.11.md
// To update: https://github.com/badlogic/cchistory
const claudeCodeTools = [
	"Read",
	"Write",
	"Edit",
	"Bash",
	"Grep",
	"Glob",
	"AskUserQuestion",
	"EnterPlanMode",
	"ExitPlanMode",
	"KillShell",
	"NotebookEdit",
	"Skill",
	"Task",
	"TaskOutput",
	"TodoWrite",
	"WebFetch",
	"WebSearch",
];

const ccToolLookup = new Map(claudeCodeTools.map((t) => [t.toLowerCase(), t]));

// Convert tool name to CC canonical casing if it matches (case-insensitive)
const toClaudeCodeName = (name: string) => ccToolLookup.get(name.toLowerCase()) ?? name;
const fromClaudeCodeName = (name: string, tools?: Tool[]) => {
	if (tools && tools.length > 0) {
		const lowerName = name.toLowerCase();
		const matchedTool = tools.find((tool) => tool.name.toLowerCase() === lowerName);
		if (matchedTool) return matchedTool.name;
	}
	return name;
};

function convertInputBlock(block: TextContent | ImageContent | DocumentAttachment, role: "user" | "toolResult") {
	if (block.type === "text") return { type: "text" as const, text: sanitizeSurrogates(block.text) };
	if (block.type === "document") {
		if (block.data === undefined) return documentOmission(role, "model requires inline document data");
		return {
			type: "document" as const,
			title: documentFilename(block.filename),
			source: { type: "base64" as const, media_type: DOCUMENT_MIME_TYPES.pdf, data: block.data },
		};
	}
	return {
		type: "image" as const,
		source: {
			type: "base64" as const,
			media_type: block.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
			data: block.data,
		},
	};
}

function convertVideoBlock(video: Extract<VideoContent, { data: string }>): ContentBlockParam {
	// MiniMax extends the Anthropic Messages API with a base64 video block.
	return {
		type: "video",
		source: { type: "base64", media_type: videoWireMimeType(video.mimeType, "anthropic-messages"), data: video.data },
	} as unknown as ContentBlockParam;
}

function convertToolResultContent(content: (TextContent | ImageContent | DocumentAttachment)[]) {
	if (content.every((block) => block.type === "text")) {
		return sanitizeSurrogates(content.map((block) => block.text).join("\n"));
	}

	const blocks = content.map((block) => convertInputBlock(block, "toolResult"));
	if (content.every((block) => block.type === "image")) {
		blocks.unshift({
			type: "text" as const,
			text: "(see attached image)",
		});
	}

	return blocks;
}

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type AnthropicThinkingDisplay = "summarized" | "omitted";

const FINE_GRAINED_TOOL_STREAMING_BETA = "fine-grained-tool-streaming-2025-05-14";
const INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";
const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MID_CONVERSATION_OUTPUT_CONFIG_BETA = "mid-conversation-output-config-2026-07-01";
const THINKING_BINDING_CONTROLS_BETA = "thinking-binding-controls-2026-08-01";
const INLINE_TOOLS_BETA = "inline-tools-2026-09-15";
const MESSAGE_THREADS_BETA = "message-threads-2026-08-12";
const COMPACTION_BETA = "compact-2026-09-04";
const FAST_MODE_BETA = "fast-mode-2026-02-01";

/**
 * Stable deferred tool declared whenever native tool changes are in use. Anthropic adds
 * hidden prompt scaffolding for mid-conversation tool changes; declaring this placeholder
 * from the first request keeps that scaffolding in the cached prefix, so the first tool
 * change does not invalidate the cache (measured: full miss without it). It is never
 * activated and the model cannot see it.
 */
const DEFERRED_TOOL_PLACEHOLDER: BetaTool = {
	name: "__pi_deferred_placeholder__",
	description: "Reserved placeholder. Never available. Never call this.",
	input_schema: { type: "object", properties: {}, required: [] },
	defer_loading: true,
};

function shouldUseServerSideFallbackBeta(model: Model<"anthropic-messages">): boolean {
	return (model.compat?.allowedFallbackModels?.length ?? 0) > 0;
}

function getAnthropicCompat(model: Model<"anthropic-messages">) {
	const isOpenRouter = model.provider === "openrouter" || model.baseUrl.includes("openrouter.ai");
	return {
		supportsEagerToolInputStreaming: model.compat?.supportsEagerToolInputStreaming ?? true,
		supportsLongCacheRetention: model.compat?.supportsLongCacheRetention ?? true,
		sendSessionAffinityHeaders: model.compat?.sendSessionAffinityHeaders ?? isOpenRouter,
		sessionAffinityFormat: model.compat?.sessionAffinityFormat ?? (isOpenRouter ? "openrouter" : undefined),
		supportsCacheControlOnTools: model.compat?.supportsCacheControlOnTools ?? true,
		supportsTemperature: model.compat?.supportsTemperature ?? true,
		allowEmptySignature: model.compat?.allowEmptySignature ?? false,
		supportsStrictTools: model.compat?.supportsStrictTools ?? false,
		supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages ?? false,
		supportsMidConvoToolChanges: model.compat?.supportsMidConvoToolChanges ?? false,
		// Gateways that drop unknown request fields would silently turn a `continue` into a request
		// without the earlier conversation, so the default is limited to Anthropic's own endpoint.
		// Widen or remove this restriction once proxies generally forward the `thread` field.
		supportsMessageThreads:
			model.compat?.supportsMessageThreads ??
			(URL.canParse(model.baseUrl) && new URL(model.baseUrl).hostname === "api.anthropic.com"),
	};
}

/**
 * Whether tool changes are sent natively. The request-level tool list then stays the list of the
 * leading system message, and every later tool is defined by value in a `tool_addition` block,
 * which also expresses same-name redefinitions. Anthropic rejects a tool list where every tool is
 * deferred, so there must be an initial active tool to anchor the placeholder. Otherwise the
 * current tool list is sent.
 */
function usesNativeToolChanges(
	model: Model<"anthropic-messages">,
	compat: ReturnType<typeof getAnthropicCompat>,
	context: TranscriptContext,
): boolean {
	return (
		getMidConvoToolSupport(model, compat) === "changes" &&
		(getInitialSystemMessage(context.messages)?.toolsAdded?.length ?? 0) > 0
	);
}

function resolveAnthropicTranscript(
	model: Model<"anthropic-messages">,
	compat: ReturnType<typeof getAnthropicCompat>,
	context: TranscriptContext,
): TranscriptContext {
	// Folding would move native leading tool changes into the request-level tool list.
	return usesNativeToolChanges(model, compat, context)
		? context
		: resolveTranscript(context, compat.supportsMidConvoSystemMessages);
}

// Pi still sends the 2023-06-01 API version, which accepts temperature on supported models.
type MessageCreateParamsStreaming = SdkMessageCreateParamsStreaming & { temperature?: number };

interface ThreadEntry {
	/** Number of messages in the last full request as sent plus the converted reply. */
	prefixCount: number;
	/** `hashThreadPrefix()` of the request's settings and those messages. */
	prefixHash: string;
	/** Id of the reply to continue from. */
	replyId: string;
}

/** Per session: where the next request can continue, or "off" after the endpoint rejected threads. */
const threadState = new Map<string, ThreadEntry | "off">();
const MAX_THREAD_STATE_ENTRIES = 10_000;

/** Rejections of a `continue` that a new thread fixes: expired, raced, or a fixed setting changed. */
const NEW_THREAD_ERRORS: ReadonlySet<string> = new Set([
	"thread_not_found",
	"thread_already_continued",
	"thread_continue_in_flight",
	"thread_fingerprint_mismatch",
]);

/**
 * Sets a session's thread state, keeping at most `MAX_THREAD_STATE_ENTRIES` sessions.
 *
 * State is normally freed by `cleanupSessionResources(sessionId)` when a session ends, as pi's
 * coding agent does. The cap bounds memory for library users that never call it, for example a
 * server passing a new `sessionId` per conversation. Dropping the least recently updated session
 * is cheap: its thread has most likely expired on the server already (after a few minutes idle),
 * and otherwise its next request just starts a new thread.
 */
function setThreadState(sessionId: string, value: ThreadEntry | "off"): void {
	// Re-insert so Map order stays oldest-first for the cap.
	threadState.delete(sessionId);
	threadState.set(sessionId, value);
	if (threadState.size > MAX_THREAD_STATE_ENTRIES) {
		const oldest = threadState.keys().next().value;
		if (oldest !== undefined) threadState.delete(oldest);
	}
}

registerSessionResourceCleanup((sessionId) => {
	if (sessionId === undefined) threadState.clear();
	else threadState.delete(sessionId);
});

/**
 * Hash of everything a `continue` builds on: the settings that must stay the same within a thread
 * and the messages the server already holds.
 *
 * - Settings, as sent: the endpoint (a thread exists on one endpoint only), and the fixed request
 *   fields. A `continue` omits `system` and `tools` and the server keeps the thread's own, so only
 *   this check can notice a change to them, including their cache markers. The server rejects
 *   changes to the other fields with `thread_fingerprint_mismatch`; checking them here saves that
 *   rejected request. A fixed field missing here costs only that rejection, which also starts a
 *   new thread.
 * - Messages, normalized so messages that mean the same to the API hash the same.
 */
function hashThreadPrefix(
	model: Model<"anthropic-messages">,
	params: MessageCreateParamsStreaming,
	messages: readonly unknown[],
): string {
	const { system, tools, thinking, output_config, tool_choice, betas, fallbacks, speed } = params;
	const settings = JSON.stringify([
		model.provider,
		model.baseUrl,
		params.model,
		system,
		tools,
		thinking,
		output_config,
		tool_choice,
		betas,
		fallbacks,
		speed,
	]);
	const conversation = JSON.stringify(messages, (key, value: unknown) => {
		// Cache markers don't change what a message means, but they move: pi puts one on the newest
		// message, so the message that had it in the last request has none in this one. Extensions
		// may add markers anywhere too.
		if (key === "cache_control") return undefined;
		// To attach that marker, the newest user message's string content is sent as one text block;
		// the next request sends the same message as a string: "hi" vs [{ type: "text", text: "hi" }].
		if (key === "content" && typeof value === "string") return [{ type: "text", text: value }];
		return value;
	});
	return shortHash(settings + conversation);
}

interface PreparedThreadRequest {
	sessionId: string;
	body: MessageCreateParamsStreaming;
}

function createThreadRequest(sessionId: string, params: MessageCreateParamsStreaming): PreparedThreadRequest {
	return { sessionId, body: { ...params, thread: { type: "create" } } };
}

function prepareThreadRequest(
	model: Model<"anthropic-messages">,
	sessionId: string,
	params: MessageCreateParamsStreaming,
): PreparedThreadRequest | undefined {
	const state = threadState.get(sessionId);
	if (state === "off") return undefined;
	if (
		state !== undefined &&
		params.messages.length > state.prefixCount &&
		hashThreadPrefix(model, params, params.messages.slice(0, state.prefixCount)) === state.prefixHash
	) {
		// Each reply can be continued once; deleting also keeps a concurrent request from trying.
		threadState.delete(sessionId);
		const { system: _system, tools: _tools, ...rest } = params;
		return {
			body: {
				...rest,
				messages: params.messages.slice(state.prefixCount),
				thread: { type: "continue", previous_message_id: state.replyId },
			},
			sessionId,
		};
	}
	return createThreadRequest(sessionId, params);
}

/** The `error_code` Anthropic puts in `error.details` of thread rejections. */
function getThreadErrorCode(error: InstanceType<typeof Anthropic.APIError>): string | undefined {
	const body = error.error as { error?: { details?: { error_code?: unknown } } } | undefined;
	const code = body?.error?.details?.error_code;
	return typeof code === "string" ? code : undefined;
}

/**
 * Sends a thread request. A rejection about the thread (never a started stream) is resent once in
 * full: as a new thread when the old one can't be continued, or without `thread` when the endpoint
 * can't use threads, which also turns threads off for the session. Other errors are passed on.
 * Returns the response and the thread request that produced it, if any.
 */
async function sendThreadRequest(
	thread: PreparedThreadRequest,
	params: MessageCreateParamsStreaming,
	send: (body: MessageCreateParamsStreaming) => Promise<Response>,
	output: AssistantMessage,
	signal: AbortSignal | undefined,
): Promise<{ response: Response; thread: PreparedThreadRequest | undefined }> {
	try {
		return { response: await send(thread.body), thread };
	} catch (error) {
		if (signal?.aborted || !(error instanceof Anthropic.APIError)) throw error;
		const errorCode = getThreadErrorCode(error);
		const startNewThread = errorCode !== undefined && NEW_THREAD_ERRORS.has(errorCode);
		// The endpoint can't use threads: it can't thread this request, or it doesn't know the
		// `thread` field and rejects it without a code ("thread: Extra inputs are not permitted"),
		// e.g. with an `anthropic-beta` header that lacks the threads beta.
		const threadsUnsupported =
			errorCode === "thread_unsupported_request" ||
			(errorCode === undefined && error.status === 400 && error.message.includes("thread"));
		// Any other error (prompt too long, unknown model, strict tool limits, ...) is not about the
		// thread, and resending would only fail again.
		if (!startNewThread && !threadsUnsupported) throw error;
		// Recorded before the resend, so a failed resend keeps it.
		appendAssistantMessageDiagnostic(output, {
			type: "anthropic_thread_fallback",
			timestamp: Date.now(),
			error: { message: error.message },
			details: { reason: errorCode ?? String(error.status) },
		});
		if (startNewThread) {
			const created = createThreadRequest(thread.sessionId, params);
			return { response: await send(created.body), thread: created };
		}
		// With the threads beta, a request without `thread` is a normal request.
		const response = await send(params);
		setThreadState(thread.sessionId, "off");
		return { response, thread: undefined };
	}
}

/**
 * Records where the session's next request can continue: after `output`, the clean reply to the
 * thread request `thread`, whose full request was `params`.
 */
function recordThreadReply(
	model: Model<"anthropic-messages">,
	thread: PreparedThreadRequest,
	params: MessageCreateParamsStreaming,
	output: AssistantMessage,
	claudeCodeToolNames: boolean,
	allowEmptySignature: boolean,
): void {
	// `responseModel` is set only when a fallback model answered; the server does not store those
	// replies, so they cannot be continued.
	if (output.responseId === undefined || output.responseModel !== undefined) return;
	// Convert the reply like the next request will, keeping only the assistant message
	// (transformMessages adds placeholder results for trailing tool calls).
	const reply = convertMessages(
		transformMessages([output], model, normalizeToolCallId64),
		model,
		claudeCodeToolNames,
		undefined,
		allowEmptySignature,
	).messages.filter((message) => message.role === "assistant");
	const prefix = [...params.messages, ...reply];
	setThreadState(thread.sessionId, {
		prefixCount: prefix.length,
		prefixHash: hashThreadPrefix(model, params, prefix),
		replyId: output.responseId,
	});
}

export interface AnthropicOptions extends StreamOptions {
	/**
	 * Enable extended thinking.
	 * For adaptive thinking models: the model decides when/how much to think.
	 * For older models: uses budget-based thinking with thinkingBudgetTokens.
	 * Default: undefined (thinking is omitted unless `streamSimple()` maps
	 * a simple reasoning level to this option, or callers set it explicitly).
	 */
	thinkingEnabled?: boolean;
	/**
	 * Token budget for extended thinking (older models only).
	 * Ignored for adaptive thinking models.
	 * Default: 1024 when `thinkingEnabled` is true and no budget is provided.
	 */
	thinkingBudgetTokens?: number;
	/**
	 * Effort level for adaptive thinking models.
	 * Controls how much thinking Claude allocates:
	 * - "max": Always thinks with no constraints (Opus 4.6 only)
	 * - "xhigh": Highest reasoning level (Opus 4.7+, Fable 5)
	 * - "high": Always thinks, deep reasoning
	 * - "medium": Moderate thinking, may skip for simple queries
	 * - "low": Minimal thinking, skips for simple tasks
	 * Ignored for older models.
	 * Default: omitted unless `streamSimple()` maps a simple reasoning
	 * level to this option.
	 */
	effort?: AnthropicEffort;
	/**
	 * Controls how thinking content is returned in API responses.
	 * - "summarized": Thinking blocks contain summarized thinking text.
	 * - "omitted": Thinking blocks return an empty thinking field; the encrypted
	 *   signature still travels back for multi-turn continuity. Use for faster
	 *   time-to-first-text-token when your UI does not surface thinking.
	 *
	 * Note: Anthropic's API default for Claude Opus 4.7 and Claude Mythos Preview
	 * is "omitted". We default to "summarized" here to keep behavior consistent
	 * with older Claude 4 models. Set this explicitly to "omitted" to opt in.
	 * Default: "summarized" when thinking is enabled.
	 */
	thinkingDisplay?: AnthropicThinkingDisplay;
	/**
	 * Whether to request the interleaved thinking beta header for non-adaptive
	 * thinking models. Adaptive thinking models have interleaved thinking built in,
	 * so the header is skipped for them regardless of this setting.
	 * Default: true.
	 */
	interleavedThinking?: boolean;
	/**
	 * Anthropic tool choice behavior. String values map to Anthropic's built-in
	 * choices; `{ type: "tool", name }` forces a specific tool.
	 * Default: omitted (Anthropic default behavior, currently equivalent to auto).
	 */
	toolChoice?: "auto" | "any" | "none" | { type: "tool"; name: string };
	/**
	 * Pre-built Anthropic client instance. When provided, skips internal client
	 * construction entirely. Use this to inject alternative SDK clients such as
	 * `AnthropicVertex` that shares the same messaging API.
	 */
	client?: Anthropic;
	/**
	 * With an OAuth token (Claude Pro/Max), send tools under Claude Code's names (`bash` as `Bash`, `read` as
	 * `Read`, ...), so the model sees those names. Tool calls in the reply are mapped back to the request's tool names.
	 * Default: true.
	 */
	claudeCodeToolNames?: boolean;
}

/** Settings applied to every request of `anthropicMessagesStreams()`; a request's own options win. */
export type AnthropicMessagesSettings = Pick<AnthropicOptions, "claudeCodeToolNames">;

const versionHeaders = { "anthropic-version": "2023-06-01" };

function hasHeader(headers: ProviderHeaders | undefined, name: string): boolean {
	if (!headers) return false;
	const expected = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === expected && value != null && value.trim().length > 0) return true;
	}
	return false;
}

function hasRequestAuth(apiKey: string | undefined, headers: ProviderHeaders | undefined): boolean {
	return (
		!!apiKey ||
		hasHeader(headers, "authorization") ||
		hasHeader(headers, "x-api-key") ||
		hasHeader(headers, "cf-aig-authorization")
	);
}

function assertRequestAuth(provider: string, apiKey: string | undefined, headers: ProviderHeaders | undefined): void {
	if (!hasRequestAuth(apiKey, headers)) throw new Error(`No API key for provider: ${provider}`);
}

/**
 * Anthropic SDK client that never runs the SDK's own credential chain
 * (ANTHROPIC_PROFILE config files, federation env vars). Without this, every
 * client built with `apiKey: null, authToken: null` for header-owned auth would
 * also resolve and exchange SDK credentials behind pi's auth resolver.
 */
class PiAnthropic extends Anthropic {
	protected override _shouldResolveDefaultCredentials(): boolean {
		return false;
	}
}

type AnthropicFederationConfig = NonNullable<ClientOptions["config"]>;

/**
 * Workload identity federation config from the ANTHROPIC_* variables the
 * Anthropic SDK documents; the SDK performs the token exchange and refresh.
 * Only for the anthropic provider, since the exchange is an Anthropic API
 * endpoint, and only when no key or auth header was resolved.
 */
function getAnthropicFederation(
	model: Model<"anthropic-messages">,
	apiKey: string | undefined,
	headers: ProviderHeaders | undefined,
	env: ProviderEnv | undefined,
): AnthropicFederationConfig | undefined {
	if (model.provider !== "anthropic" || hasRequestAuth(apiKey, headers)) return undefined;
	const federationRuleId = getProviderEnvValue(ANTHROPIC_FEDERATION_RULE_ID_ENV, env);
	const organizationId = getProviderEnvValue(ANTHROPIC_ORGANIZATION_ID_ENV, env);
	const identityTokenFile = getProviderEnvValue(ANTHROPIC_IDENTITY_TOKEN_FILE_ENV, env);
	if (!federationRuleId || !organizationId || !identityTokenFile) return undefined;
	return {
		organization_id: organizationId,
		workspace_id: getProviderEnvValue(ANTHROPIC_WORKSPACE_ID_ENV, env),
		authentication: {
			type: "oidc_federation",
			federation_rule_id: federationRuleId,
			service_account_id: getProviderEnvValue(ANTHROPIC_SERVICE_ACCOUNT_ID_ENV, env),
			identity_token: { source: "file", path: identityTokenFile },
		},
	};
}

/**
 * The SDK caches the federated access token per client, but pi creates a client
 * per request. Keep one client for the current federation config and fetch, and
 * clone it per request with `withOptions()`, which shares the token cache.
 */
let federationClient: { key: string; fetch: typeof globalThis.fetch | undefined; client: Anthropic } | undefined;

type AnthropicSseMessage = ServerSentEvent & { trailingAtEof?: boolean };

const ANTHROPIC_MESSAGE_EVENTS: ReadonlySet<string> = new Set([
	"message_start",
	"message_delta",
	"message_stop",
	"content_block_start",
	"content_block_delta",
	"content_block_stop",
]);

async function* iterateSseMessages(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
): AsyncGenerator<AnthropicSseMessage> {
	const reader = body.getReader();
	const sse = new SseDecoder();
	let cancelPromise: Promise<void> | undefined;
	const cancelReader = () => {
		cancelPromise ??= reader.cancel().catch(() => {});
		return cancelPromise;
	};
	const onAbort = () => {
		void cancelReader();
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}

			const { value, done } = await reader.read();
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			if (done) {
				break;
			}

			yield* sse.push(value);
		}

		for (const trailingEvent of sse.end()) {
			yield { ...trailingEvent, trailingAtEof: true };
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		await cancelReader();
		reader.releaseLock();
	}
}

async function* iterateAnthropicEvents(
	response: Response,
	signal?: AbortSignal,
): AsyncGenerator<RawMessageStreamEvent> {
	if (!response.body) {
		throw new Error("Attempted to iterate over an Anthropic response with no body");
	}

	let sawMessageStart = false;
	let sawTruncatedTrailingFrame = false;

	for await (const sse of iterateSseMessages(response.body, signal)) {
		if (sse.event === "error") {
			throw new Error(sse.data);
		}

		if (!ANTHROPIC_MESSAGE_EVENTS.has(sse.event ?? "")) {
			continue;
		}

		try {
			const event = parseJsonWithRepair<RawMessageStreamEvent>(sse.data);
			if (event.type === "message_start") {
				sawMessageStart = true;
			}
			yield event;
			if (event.type === "message_stop") return;
		} catch (error) {
			if (sse.trailingAtEof) {
				// Per the WHATWG SSE spec, discard an unparseable incomplete trailing event at EOF
				// so premature stream truncation surfaces the existing retryable stream-end error
				// instead of engine-specific JSON.parse wording. Complete unterminated terminal
				// events still parse cleanly above.
				sawTruncatedTrailingFrame = true;
				continue;
			}
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`Could not parse Anthropic SSE event ${sse.event}: ${message}; data=${sse.data}; raw=${sse.raw.join("\\n")}`,
			);
		}
	}

	if (sawMessageStart || sawTruncatedTrailingFrame) {
		throw new Error("Anthropic stream ended before message_stop");
	}
}

/**
 * An Anthropic content block between `content_block_start` and `content_block_stop`: the block emitted in
 * `output.content`, its content index and, for a tool call, the stream of its arguments. Redacted thinking is a
 * thinking block. The stream state stays off the block, so it never reaches partials.
 */
type OpenBlock =
	| { readonly kind: "text"; readonly block: TextContent; readonly contentIndex: number }
	| { readonly kind: "thinking"; readonly block: ThinkingContent; readonly contentIndex: number }
	| {
			readonly kind: "toolCall";
			readonly block: ToolCall;
			readonly contentIndex: number;
			readonly arguments: ToolCallArgumentsStream;
	  };

// Stop reason of Claude 5.6 and later when its output cannot match a strict tool schema or output format. The reply
// holds only thinking, text before the failure, or nothing; Anthropic advises discarding it and sending the request
// again.
// https://platform.claude.com/docs/en/build-with-claude/structured-outputs/output-that-never-matches
const SCHEMA_ENFORCEMENT_FAILED = "schema_enforcement_failed";

export const stream: StreamFunction<"anthropic-messages", AnthropicOptions> = (
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options?: AnthropicOptions,
): AssistantMessageEventStream => {
	const compat = getAnthropicCompat(model);
	return streamResolved(model, resolveAnthropicTranscript(model, compat, context), compat, options);
};

function streamResolved(
	model: Model<"anthropic-messages">,
	normalizedContext: TranscriptContext,
	compat: ReturnType<typeof getAnthropicCompat>,
	options?: AnthropicOptions,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const currentTools = getCurrentTools(normalizedContext.messages);
	const summaryBlock = getSummaryBlock(model, normalizedContext.messages);

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api as Api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "pending",
			timestamp: Date.now(),
		};

		try {
			let client: Anthropic;
			let isOAuth: boolean;
			let usageModel = model;
			const resolveUsageModel = (responseModel: string): Model<"anthropic-messages"> => {
				if (responseModel === model.id) return model;
				const fallbackCost = model.compat?.allowedFallbackModels?.find(
					(fallback) => fallback.provider === model.provider && fallback.model === responseModel,
				)?.cost;
				// Preserve the requested model's pricing if the fallback model isn't in the catalog allowlist.
				return fallbackCost ? { ...model, id: responseModel, cost: fallbackCost } : model;
			};
			let inputTransformations: BetaInputTransformation[] | undefined;
			const cacheRetention = resolveCacheRetention(options?.cacheRetention, options?.env);
			const cacheSessionId = cacheRetention === "none" ? undefined : options?.sessionId;
			// Session whose requests may use threads; undefined when threads don't apply. Sessions where
			// the endpoint rejected threads ("off") still send the threads beta, which the resend that
			// turned them off was accepted with; `prepareThreadRequest()` just sends no `thread`.
			const threadSessionId =
				compat.supportsMessageThreads && cacheSessionId !== undefined
					? (options?.connectionKey ?? cacheSessionId)
					: undefined;

			if (options?.client) {
				client = options.client;
				isOAuth = false;
			} else {
				const apiKey = options?.apiKey;
				const federation = getAnthropicFederation(model, apiKey, options?.headers, options?.env);
				if (!federation) assertRequestAuth(model.provider, apiKey, options?.headers);

				let copilotDynamicHeaders: Record<string, string> | undefined;
				if (model.provider === "github-copilot") {
					const hasImages = hasCopilotVisionInput(normalizedContext.messages);
					copilotDynamicHeaders = buildCopilotDynamicHeaders({
						messages: normalizedContext.messages,
						hasImages,
					});
				}

				const created = createClient(
					model,
					apiKey,
					options?.headers,
					federation ? options?.fetch : createAnthropicRequestCompressionFetch(options?.fetch),
					copilotDynamicHeaders,
					cacheSessionId,
					federation,
					options?.identity,
				);
				client = created.client;
				// Keep the federation owner's shared credential cache and original fetch identity.
				if (federation)
					client = client.withOptions({
						fetch: createAnthropicRequestCompressionFetch(options?.fetch),
					});
				isOAuth = created.isOAuthToken;
			}
			const claudeCodeToolNames = isOAuth && options?.claudeCodeToolNames !== false;
			const requestOptions = {
				...(options?.signal ? { signal: options.signal } : {}),
				...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
				// Keep the beta route used by configured gateways after the SDK stopped adding it.
				query: { beta: true },
				maxRetries: 0,
			};
			// Thinking blocks in the body of the request that was answered, for the journal.
			let thinkingBlocksSent = 0;
			const send = (body: MessageCreateParamsStreaming) => {
				thinkingBlocksSent = countThinkingBlocks(body.messages);
				return retryProviderRequest(() => client.beta.messages.create(body, requestOptions).asResponse(), {
					stream,
					maxRetries: options?.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs,
					signal: options?.signal,
					onErrorResponse: (errorResponse) => options?.onResponse?.(errorResponse, model),
				});
			};
			let disablePreferredStrictTools = haveStrictToolsBeenRejected(options?.sessionId);
			let hasPreferredStrictTools = false;
			let response: Response;
			let params: MessageCreateParamsStreaming;
			// The thread request that produced the response; undefined when no `thread` was sent.
			let thread: PreparedThreadRequest | undefined;
			for (;;) {
				options?.signal?.throwIfAborted();
				const built = buildParams(model, normalizedContext, isOAuth, options, {
					disablePreferredStrictTools,
					messageThreads: threadSessionId !== undefined,
					summaryBlock,
				});
				if (built.providerThinkingLevel) output.providerThinkingLevel = built.providerThinkingLevel;
				hasPreferredStrictTools = built.hasPreferredStrictTools;
				params = built.params;
				const nextParams = await options?.onPayload?.(params, model);
				if (nextParams !== undefined) {
					params = { ...(nextParams as MessageCreateParamsStreaming), stream: true };
				}
				if (params.speed === "fast" && getConfiguredAnthropicBetaHeader(model, options) !== null) {
					const betas = params.betas ?? [];
					if (!betas.includes(FAST_MODE_BETA)) {
						params = { ...params, betas: [...betas, FAST_MODE_BETA] };
					}
				}
				// Anthropic rejects `thread` on a summary request and on a request that carries a summary block.
				const prepared =
					threadSessionId !== undefined &&
					options?.disableContinuation !== true &&
					summaryBlock === undefined &&
					options?.providerSummary === undefined
						? prepareThreadRequest(model, threadSessionId, params)
						: undefined;
				try {
					const sent = prepared
						? await sendThreadRequest(prepared, params, send, output, options?.signal)
						: { response: await send(params), thread: undefined };
					response = sent.response;
					thread = sent.thread;
					break;
				} catch (error) {
					// Only downgrade a rejected request, never an already-started stream.
					if (
						options?.signal?.aborted ||
						disablePreferredStrictTools ||
						!built.hasPreferredStrictTools ||
						!(error instanceof Anthropic.APIError) ||
						error.status !== 400 ||
						error.type !== "invalid_request_error"
					) {
						throw error;
					}
					const reason = strictToolRejectionReason(error.message);
					if (reason === undefined) throw error;
					disablePreferredStrictTools = true;
					markStrictToolsRejected(options?.sessionId);
					appendAssistantMessageDiagnostic(output, {
						type: "anthropic_strict_tools_fallback",
						timestamp: Date.now(),
						error: { message: error.message },
						details: { reason },
					});
				}
			}
			stream.recordResponse();
			try {
				await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
			} catch (error) {
				void response.body?.cancel().catch(() => {});
				throw error;
			}
			stream.push({ type: "start", partial: output });

			const openBlocks = new Map<number, OpenBlock>();
			let fallbackBoundaryIndex = 0;

			for await (const event of iterateAnthropicEvents(response, options?.signal)) {
				await options?.onProviderStreamEvent?.(event, model);
				if (event.type === "message_start") {
					output.responseId = event.message.id;
					const transformations = event.message.input_transformations;
					if (Array.isArray(transformations)) inputTransformations = transformations;
					const responseModel = event.message.model;
					if (responseModel !== model.id) output.responseModel = responseModel;
					usageModel = resolveUsageModel(responseModel);
					// Capture initial token usage from message_start event
					// This ensures we have input token counts even if the stream is aborted early
					output.usage.input = event.message.usage.input_tokens || 0;
					output.usage.output = event.message.usage.output_tokens || 0;
					output.usage.cacheRead = event.message.usage.cache_read_input_tokens || 0;
					output.usage.cacheWrite = event.message.usage.cache_creation_input_tokens || 0;
					output.usage.cacheWrite1h = event.message.usage.cache_creation?.ephemeral_1h_input_tokens || 0;
					if (options?.providerSummary) readSummaryUsage(output.usage, event.message.usage.iterations);
					// Anthropic doesn't provide total_tokens, compute from components
					output.usage.totalTokens =
						output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
					calculateCost(usageModel, output.usage);
				} else if (event.type === "content_block_start") {
					if (event.content_block.type === "fallback") {
						const fallbackBlock = event.content_block;
						const fallbackModel = fallbackBlock.to?.model;
						if (fallbackModel) {
							if (fallbackModel !== model.id) {
								output.responseModel = fallbackModel;
							}
							usageModel = resolveUsageModel(fallbackModel);
						}
						// Anthropic closes any open block before emitting `fallback`. When continuing a
						// conversation after a mid-output fallback, keep pre-fallback `text` blocks and drop
						// pre-fallback `thinking` and client `tool_use` blocks when finalizing the message so
						// streaming `contentIndex` positions stay stable, Turn 2 replay stays valid, and aborted
						// pre-fallback tool calls are never executed.
						const hadPriorContent = output.content.length > 0;
						const droppedBlocks = output.content
							.slice(fallbackBoundaryIndex)
							.filter((block) => block.type !== "text").length;
						fallbackBoundaryIndex = output.content.length;
						if (hadPriorContent) {
							appendAssistantMessageDiagnostic(output, {
								type: "anthropic_mid_output_fallback",
								timestamp: Date.now(),
								details: {
									fromModel: fallbackBlock.from?.model,
									toModel: fallbackModel,
									droppedBlocks,
								},
							});
						}
						continue;
					}
					if (event.content_block.type === "compaction") {
						// The block arrives whole in this event. It is stored as returned and sent back unchanged.
						// Null content marks a summary that Anthropic failed to write. The API reads such a block
						// as nothing, so it is not a summary block.
						if (event.content_block.content !== null) {
							output.providerSummary = {
								provider: model.provider,
								api: model.api,
								model: model.id,
								// Parsed wire JSON; the SDK's interface only lacks the index signature.
								block: event.content_block as unknown as JsonObject,
							};
						}
						continue;
					}
					const contentIndex = output.content.length;
					if (event.content_block.type === "text") {
						const block: TextContent = { type: "text", text: event.content_block.text ?? "" };
						output.content.push(block);
						openBlocks.set(event.index, { kind: "text", block, contentIndex });
						stream.push({ type: "text_start", contentIndex, partial: output });
					} else if (event.content_block.type === "thinking") {
						const block: ThinkingContent = {
							type: "thinking",
							thinking: event.content_block.thinking ?? "",
							thinkingSignature: event.content_block.signature ?? "",
						};
						output.content.push(block);
						openBlocks.set(event.index, { kind: "thinking", block, contentIndex });
						stream.push({ type: "thinking_start", contentIndex, partial: output });
					} else if (event.content_block.type === "redacted_thinking") {
						const block: ThinkingContent = {
							type: "thinking",
							thinking: "[Reasoning redacted]",
							thinkingSignature: event.content_block.data,
							redacted: true,
						};
						output.content.push(block);
						openBlocks.set(event.index, { kind: "thinking", block, contentIndex });
						stream.push({ type: "thinking_start", contentIndex, partial: output });
					} else if (event.content_block.type === "tool_use") {
						const block: ToolCall = {
							type: "toolCall",
							id: event.content_block.id,
							name: claudeCodeToolNames
								? fromClaudeCodeName(event.content_block.name, currentTools)
								: event.content_block.name,
							arguments: (event.content_block.input as ToolCall["arguments"]) ?? {},
						};
						output.content.push(block);
						openBlocks.set(event.index, {
							kind: "toolCall",
							block,
							contentIndex,
							arguments: new ToolCallArgumentsStream(),
						});
						stream.push({ type: "toolcall_start", contentIndex, partial: output });
					}
				} else if (event.type === "content_block_delta") {
					const open = openBlocks.get(event.index);
					if (event.delta.type === "text_delta") {
						if (open?.kind === "text") {
							open.block.text += event.delta.text;
							stream.push({
								type: "text_delta",
								contentIndex: open.contentIndex,
								delta: event.delta.text,
								partial: output,
							});
						}
					} else if (event.delta.type === "thinking_delta") {
						if (open?.kind === "thinking") {
							open.block.thinking += event.delta.thinking;
							stream.push({
								type: "thinking_delta",
								contentIndex: open.contentIndex,
								delta: event.delta.thinking,
								partial: output,
							});
						}
					} else if (event.delta.type === "input_json_delta") {
						if (open?.kind === "toolCall") {
							open.block.arguments = open.arguments.append(event.delta.partial_json);
							stream.push({
								type: "toolcall_delta",
								contentIndex: open.contentIndex,
								delta: event.delta.partial_json,
								partial: output,
							});
						}
					} else if (event.delta.type === "signature_delta") {
						if (open?.kind === "thinking") {
							open.block.thinkingSignature = open.block.thinkingSignature || "";
							open.block.thinkingSignature += event.delta.signature;
						}
					}
				} else if (event.type === "content_block_stop") {
					const open = openBlocks.get(event.index);
					openBlocks.delete(event.index);
					if (open?.kind === "text") {
						stream.push({
							type: "text_end",
							contentIndex: open.contentIndex,
							content: open.block.text,
							partial: output,
						});
					} else if (open?.kind === "thinking") {
						stream.push({
							type: "thinking_end",
							contentIndex: open.contentIndex,
							content: open.block.thinking,
							partial: output,
						});
					} else if (open?.kind === "toolCall") {
						Object.assign(open.block, open.arguments.finish());
						stream.push({
							type: "toolcall_end",
							contentIndex: open.contentIndex,
							toolCall: open.block,
							partial: output,
						});
					}
				} else if (event.type === "message_delta") {
					const transformations = event.input_transformations;
					if (Array.isArray(transformations)) inputTransformations = transformations;
					if (event.delta.stop_reason) {
						output.rawStopReason = event.delta.stop_reason;
						const stopReasonResult = mapStopReason(event.delta.stop_reason, event.delta.stop_details);
						output.stopReason = stopReasonResult.stopReason;
						if (stopReasonResult.errorMessage) {
							output.errorMessage = stopReasonResult.errorMessage;
						}
					}
					// Only update usage fields if present (not null).
					// Preserves input_tokens from message_start when proxies omit it in message_delta.
					if (event.usage) {
						if (event.usage.input_tokens != null) {
							output.usage.input = event.usage.input_tokens;
						}
						if (event.usage.output_tokens != null) {
							output.usage.output = event.usage.output_tokens;
						}
						if (event.usage.cache_read_input_tokens != null) {
							output.usage.cacheRead = event.usage.cache_read_input_tokens;
						}
						if (event.usage.cache_creation_input_tokens != null) {
							output.usage.cacheWrite = event.usage.cache_creation_input_tokens;
						}
						// Vercel AI Gateway includes the TTL breakdown in deltas, though the SDK only types it on message_start.
						const cacheCreation = (
							event.usage as typeof event.usage & { cache_creation?: { ephemeral_1h_input_tokens?: number } }
						).cache_creation;
						if (cacheCreation?.ephemeral_1h_input_tokens != null) {
							output.usage.cacheWrite1h = cacheCreation.ephemeral_1h_input_tokens;
						}
						// Anthropic reports reasoning tokens as a subset of output tokens.
						const thinkingTokens = event.usage.output_tokens_details?.thinking_tokens;
						if (thinkingTokens != null) {
							output.usage.reasoning = thinkingTokens;
						}
						if (options?.providerSummary) readSummaryUsage(output.usage, event.usage.iterations);
					}
					// Anthropic doesn't provide total_tokens, compute from components
					output.usage.totalTokens =
						output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
					calculateCost(usageModel, output.usage);
					if (isOpenRouterModel(model) && event.usage) {
						// OpenRouter adds billing fields to streamed message_delta usage at runtime,
						// although its OpenAPI schema and the Anthropic SDK do not type those fields.
						applyOpenRouterReportedCost(
							output.usage,
							event.usage as typeof event.usage & OpenRouterUsageAccounting,
						);
					}
				}
			}

			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "pending") {
				throw new Error("Anthropic stream ended without a stop reason");
			}
			if (output.rawStopReason === SCHEMA_ENFORCEMENT_FAILED && hasPreferredStrictTools) {
				// The reply is unusable and must be sent again (the error is retryable). Its preferred strict tools go
				// non-strict from now on, so the next attempt cannot fail the same way.
				markStrictToolsRejected(options?.sessionId);
				appendAssistantMessageDiagnostic(output, {
					type: "anthropic_strict_tools_fallback",
					timestamp: Date.now(),
					details: { reason: "schema_enforcement_failed" },
				});
			}
			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new Error(output.errorMessage || "An unknown error occurred");
			}
			if (fallbackBoundaryIndex > 0) {
				output.content = output.content.filter(
					(block, index) => index >= fallbackBoundaryIndex || block.type === "text",
				);
			}
			if (thread) {
				recordThreadReply(model, thread, params, output, claudeCodeToolNames, compat.allowEmptySignature);
			}
			if (inputTransformations && inputTransformations.length > 0) {
				appendAssistantMessageDiagnostic(output, {
					type: "anthropic_input_transformations",
					timestamp: Date.now(),
					details: {
						transformations: inputTransformations.map((transformation) => ({
							type: transformation.type ?? undefined,
							path: transformation.path ?? undefined,
							reason: transformation.reason ?? undefined,
						})),
					},
				});
			}
			// How much earlier reasoning the request carried and how much of it the API dropped. A
			// measurement, recorded with every reply to a request that carried or lost any.
			const thinkingBlocksDropped =
				inputTransformations?.filter((transformation) => transformation.type === "thinking_dropped").length ?? 0;
			if (thinkingBlocksSent > 0 || thinkingBlocksDropped > 0) {
				appendAssistantMessageDiagnostic(output, {
					type: "anthropic_thinking_blocks",
					timestamp: Date.now(),
					details: { sent: thinkingBlocksSent, dropped: thinkingBlocksDropped },
				});
			}

			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? withCauseDetail(error) : JSON.stringify(error);
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
}

/**
 * Map ThinkingLevel to Anthropic effort levels for adaptive thinking.
 * Note: effort "max" is available on all adaptive-thinking Claude models, while native
 * "xhigh" is only available on Opus 4.7/4.8, Sonnet 5, and Fable 5.
 */
function mapThinkingLevelToEffort(
	model: Model<"anthropic-messages">,
	level: SimpleStreamOptions["reasoning"],
): AnthropicEffort {
	const mapped = level ? model.thinkingLevelMap?.[level] : undefined;
	if (typeof mapped === "string") return mapped as AnthropicEffort;

	switch (level) {
		case "minimal":
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "high":
			return "high";
		default:
			return "high";
	}
}

export const streamSimple: StreamFunction<"anthropic-messages", SimpleStreamOptions> = (model, context, options) =>
	streamSimpleWith(model, context, {}, options);

/** `stream` and `streamSimple` with `settings` applied to every request; a request's own options win. */
export function anthropicMessagesStreams(settings: AnthropicMessagesSettings): ProviderStreams {
	return {
		stream: (model: Model<"anthropic-messages">, context: TranscriptContext, options?: AnthropicOptions) =>
			stream(model, context, { ...settings, ...options }),
		streamSimple: (model: Model<"anthropic-messages">, context: TranscriptContext, options?: SimpleStreamOptions) =>
			streamSimpleWith(model, context, settings, options),
	};
}

function getThinkingMode(model: Model<"anthropic-messages">): "budget" | "adaptive" | "managed" {
	// A proxy can opt out even when the built-in model still advertises per-message effort.
	if (model.compat?.forceAdaptiveThinking === false) return "budget";
	if (model.compat?.supportsMidConvoEffort) return "managed";
	return model.compat?.forceAdaptiveThinking ? "adaptive" : "budget";
}

function streamSimpleWith(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	settings: AnthropicMessagesSettings,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	if (!getAnthropicFederation(model, options?.apiKey, options?.headers, options?.env)) {
		assertRequestAuth(model.provider, options?.apiKey, options?.headers);
	}

	const compat = getAnthropicCompat(model);
	const normalizedContext = resolveAnthropicTranscript(model, compat, context);
	const budgetMessages = (candidate: TranscriptContext) => {
		const resolved = candidate === context ? normalizedContext : resolveAnthropicTranscript(model, compat, candidate);
		return usesNativeToolChanges(model, compat, resolved) ? resolved.messages : budgetTranscript(resolved, "none");
	};
	const base = {
		...settings,
		...buildBaseOptions(model, context, options, options?.apiKey, budgetMessages),
		toolChoice: options?.toolChoice,
		...(options?.thinkingDisplay !== undefined ? { thinkingDisplay: options.thinkingDisplay } : {}),
	} satisfies AnthropicOptions;
	if (!options?.reasoning) {
		return streamResolved(model, normalizedContext, compat, {
			...base,
			thinkingEnabled: false,
		} satisfies AnthropicOptions);
	}

	// For models with adaptive thinking: use an effort level.
	// For older models: use budget-based thinking.
	if (getThinkingMode(model) !== "budget") {
		const effort = mapThinkingLevelToEffort(model, options.reasoning);
		return streamResolved(model, normalizedContext, compat, {
			...base,
			thinkingEnabled: true,
			effort,
		} satisfies AnthropicOptions);
	}

	// Undefined means the caller did not request an output cap; let the helper use the model cap.
	// Do not coerce to 0 here, or the thinking budget would become the entire max_tokens value.
	const adjusted = adjustMaxTokensForThinking(
		base.maxTokens,
		model.maxTokens,
		options.reasoning,
		options.thinkingBudgets,
	);

	const maxTokens = clampMaxTokensToContext(model, context, adjusted.maxTokens, budgetMessages);
	const thinkingBudgetTokens = clampClaudeThinkingBudget(
		clampThinkingBudgetToAnswerRoom(adjusted.thinkingBudget, maxTokens),
		maxTokens,
	);
	if (thinkingBudgetTokens === undefined) {
		return streamResolved(model, normalizedContext, compat, {
			...base,
			maxTokens: Math.min(base.maxTokens ?? maxTokens, maxTokens),
			thinkingEnabled: false,
		} satisfies AnthropicOptions);
	}

	return streamResolved(model, normalizedContext, compat, {
		...base,
		maxTokens,
		thinkingEnabled: true,
		thinkingBudgetTokens,
	} satisfies AnthropicOptions);
}

function isOAuthToken(apiKey: string): boolean {
	return apiKey.includes("sk-ant-oat");
}

function createClient(
	model: Model<"anthropic-messages">,
	apiKey: string | undefined,
	optionsHeaders?: ProviderHeaders,
	fetch?: typeof globalThis.fetch,
	dynamicHeaders?: Record<string, string>,
	sessionId?: string,
	federation?: AnthropicFederationConfig,
	identity?: ClientIdentity,
): { client: Anthropic; isOAuthToken: boolean } {
	// Copilot: Bearer auth.
	if (model.provider === "github-copilot") {
		const client = new PiAnthropic({
			apiKey: null,
			authToken: apiKey ?? null,
			baseURL: model.baseUrl,
			dangerouslyAllowBrowser: true,
			fetch,
			defaultHeaders: mergeHeaders(
				versionHeaders,
				getIdentityHeaders(model, identity),
				{
					accept: "application/json",
					"anthropic-dangerous-direct-browser-access": "true",
				},
				model.headers,
				dynamicHeaders,
				optionsHeaders,
			),
		});

		return { client, isOAuthToken: false };
	}

	// OAuth: Bearer auth, Claude Code identity headers instead of the client identity.
	if (apiKey && isOAuthToken(apiKey)) {
		const client = new PiAnthropic({
			apiKey: null,
			authToken: apiKey,
			baseURL: model.baseUrl,
			dangerouslyAllowBrowser: true,
			fetch,
			defaultHeaders: mergeHeaders(
				versionHeaders,
				{
					accept: "application/json",
					"anthropic-dangerous-direct-browser-access": "true",
					"user-agent": `claude-cli/${claudeCodeVersion}`,
					"x-app": "cli",
				},
				model.headers,
				optionsHeaders,
			),
		});

		return { client, isOAuthToken: true };
	}

	// API key, header-owned auth, or workload identity federation.
	const compat = getAnthropicCompat(model);
	const sessionAffinityHeaders: ProviderHeaders = {};
	if (sessionId && compat.sendSessionAffinityHeaders) {
		const header = compat.sessionAffinityFormat === "openrouter" ? "x-session-id" : "x-session-affinity";
		sessionAffinityHeaders[header] = sessionId;
	}
	const defaultHeaders = mergeHeaders(
		versionHeaders,
		getIdentityHeaders(model, identity),
		{
			accept: "application/json",
			"anthropic-dangerous-direct-browser-access": "true",
		},
		sessionAffinityHeaders,
		model.headers,
		optionsHeaders,
	);
	if (federation) {
		const key = JSON.stringify([model.baseUrl, federation]);
		if (federationClient?.key !== key || federationClient.fetch !== fetch) {
			const client = new PiAnthropic({
				apiKey: null,
				authToken: null,
				config: federation,
				baseURL: model.baseUrl,
				dangerouslyAllowBrowser: true,
				fetch,
			});
			federationClient = { key, fetch, client };
		}
		return { client: federationClient.client.withOptions({ defaultHeaders }), isOAuthToken: false };
	}

	// The SDK now sends API keys as Bearer tokens. Gateways may require the old header;
	// an explicit provider or request header can still replace or remove the resolved key.
	if (apiKey && !Object.keys(defaultHeaders).some((name) => name.toLowerCase() === "x-api-key")) {
		defaultHeaders["x-api-key"] = apiKey;
	}
	// Under @anthropic-ai/sdk 1.10+, validateHeaders() only recognizes explicit auth omission via
	// `authorization: null` (not `x-api-key: null`). When neither auth header is sent, omit
	// authorization so custom or gateway auth headers pass SDK validation.
	if (
		!hasHeader(defaultHeaders, "x-api-key") &&
		!Object.keys(defaultHeaders).some((name) => name.toLowerCase() === "authorization")
	) {
		defaultHeaders.authorization = null;
	}
	const client = new PiAnthropic({
		apiKey: null,
		authToken: null,
		baseURL: model.baseUrl,
		dangerouslyAllowBrowser: true,
		fetch,
		defaultHeaders,
	});

	return { client, isOAuthToken: false };
}

interface BetaFeatureFlags {
	isOAuthToken: boolean;
	/** Extended thinking is effectively active for this request. */
	thinkingEnabled: boolean;
	/** Tool changes are sent as native `tool_addition` / `tool_removal` blocks. */
	nativeToolChanges: boolean;
	/** The session uses message threads. */
	messageThreads: boolean;
	/** The request asks for a summary block or carries one. */
	summary: boolean;
}

function getConfiguredAnthropicBetaHeader(
	model: Model<"anthropic-messages">,
	options: AnthropicOptions | undefined,
): string | null | undefined {
	let configuredFeatures: string | null | undefined;
	for (const headers of [model.headers, options?.headers]) {
		for (const [name, value] of Object.entries(headers ?? {})) {
			if (name.toLowerCase() === "anthropic-beta") configuredFeatures = value;
		}
	}
	return configuredFeatures;
}

function getBetaFeatures(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options: AnthropicOptions | undefined,
	{ isOAuthToken, thinkingEnabled, nativeToolChanges, messageThreads, summary }: BetaFeatureFlags,
): NonNullable<MessageCreateParamsStreaming["betas"]> {
	const configuredFeatures = getConfiguredAnthropicBetaHeader(model, options);
	if (configuredFeatures === null) return [];
	if (configuredFeatures !== undefined) {
		return [
			...new Set(
				configuredFeatures
					.split(",")
					.map((feature) => feature.trim())
					.filter((feature) => feature.length > 0),
			),
		];
	}

	const features: NonNullable<MessageCreateParamsStreaming["betas"]> = [];
	if (isOAuthToken) features.push("claude-code-20250219", "oauth-2025-04-20");
	if (shouldUseFineGrainedToolStreamingBeta(model, context)) features.push(FINE_GRAINED_TOOL_STREAMING_BETA);
	const thinkingMode = getThinkingMode(model);
	if (thinkingEnabled && thinkingMode === "budget" && (options?.interleavedThinking ?? true)) {
		features.push(INTERLEAVED_THINKING_BETA);
	}
	if (shouldUseServerSideFallbackBeta(model)) features.push(SERVER_SIDE_FALLBACK_BETA);
	if (thinkingMode === "managed") {
		features.push(MID_CONVERSATION_OUTPUT_CONFIG_BETA, THINKING_BINDING_CONTROLS_BETA);
	}
	if (nativeToolChanges) features.push(INLINE_TOOLS_BETA);
	if (messageThreads) features.push(MESSAGE_THREADS_BETA);
	if (summary) features.push(COMPACTION_BETA);
	return [...new Set(features)];
}

interface BuildParamsFlags {
	/** Send `strict: "prefer"` tools without strict schemas, after Anthropic rejected them in this request or session. */
	disablePreferredStrictTools: boolean;
	/** The session uses message threads, so the threads beta is sent. */
	messageThreads: boolean;
	/** The summary block that leads the request, if the transcript carries one this model wrote. */
	summaryBlock: JsonObject | undefined;
}

function buildParams(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	isOAuthToken: boolean,
	options: AnthropicOptions | undefined,
	flags: BuildParamsFlags,
): {
	params: MessageCreateParamsStreaming;
	hasPreferredStrictTools: boolean;
	/** Effort of the final effort marker, recorded on the reply so later requests can replay it. */
	providerThinkingLevel: AnthropicEffort | undefined;
} {
	const { cacheControl } = getCacheControl(model, options?.cacheRetention, options?.env);
	const compat = getAnthropicCompat(model);
	const claudeCodeToolNames = isOAuthToken && options?.claudeCodeToolNames !== false;
	const initialSystemMessage = getInitialSystemMessage(context.messages);
	const initialSystemText = initialSystemMessage ? getSystemMessageText(initialSystemMessage) : "";
	const transformedMessages = transformMessages(context.messages, model, normalizeToolCallId64);
	const conversationMessages = initialSystemMessage ? transformedMessages.slice(1) : transformedMessages;
	const nativeToolChanges = usesNativeToolChanges(model, compat, context);
	const requestToolList = nativeToolChanges
		? (initialSystemMessage?.toolsAdded ?? [])
		: getCurrentTools(context.messages);
	// Claude's strict tool limits cover the whole request: the request-level tools and every inline definition.
	// Required tools anywhere in it are budgeted before the first preferred tool.
	const inlineTools = nativeToolChanges
		? conversationMessages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
		: [];
	const strictPlan = planStrictTools([...requestToolList, ...inlineTools], {
		supportsStrictMode: compat.supportsStrictTools,
		disablePreferred: flags.disablePreferredStrictTools,
		isUnsupportedKeyword: isAnthropicStrictUnsupportedKeyword,
	});
	const convertToolDefinitions = (tools: Tool[], toolCacheControl?: CacheControlEphemeral): BetaTool[] =>
		convertTools(
			tools,
			claudeCodeToolNames,
			compat.supportsEagerToolInputStreaming,
			strictPlan.admit,
			toolCacheControl,
		);
	const requestTools = convertToolDefinitions(
		requestToolList,
		compat.supportsCacheControlOnTools ? cacheControl : undefined,
	);
	const maxTokens = options?.maxTokens ?? model.maxTokens;
	const thinkingMode = getThinkingMode(model);
	const budgetThinkingTokens =
		model.reasoning && options?.thinkingEnabled && thinkingMode === "budget"
			? clampClaudeThinkingBudget(options.thinkingBudgetTokens ?? MIN_THINKING_BUDGET_TOKENS, maxTokens)
			: undefined;
	const effectiveThinkingEnabled = Boolean(
		model.reasoning && options?.thinkingEnabled && (thinkingMode !== "budget" || budgetThinkingTokens !== undefined),
	);
	const thinkingDisabled =
		model.reasoning &&
		options?.thinkingEnabled !== undefined &&
		!effectiveThinkingEnabled &&
		model.thinkingLevelMap?.off !== null;
	// Effort cannot change between messages while thinking is disabled, so "off" sends no effort markers.
	const effortMessages = thinkingMode === "managed" && !thinkingDisabled;
	// The tool changes of system messages before the first kept message restate what the summarized
	// conversation changed. The block restores those itself (`tool_changes`), and any message between
	// the block and the first kept message makes Anthropic drop the kept thinking (both measured). So
	// they are not sent; their definitions only take the strict shares they had when first sent.
	// Text that an extension put there is sent, at the cost of the kept thinking.
	const sentMessages = flags.summaryBlock ? conversationMessages.slice() : conversationMessages;
	if (flags.summaryBlock) {
		const firstKept = sentMessages.findIndex((message) => message.role !== "system");
		const end = firstKept < 0 ? sentMessages.length : firstKept;
		for (let index = 0; index < end; index++) {
			const message = sentMessages[index] as SystemMessage;
			if (nativeToolChanges) {
				for (const tool of message.toolsAdded ?? []) strictPlan.consume(tool);
			}
			const { toolsAdded: _added, toolsRemoved: _removed, ...withoutToolChanges } = message;
			sentMessages[index] = withoutToolChanges;
		}
	}
	const converted = convertMessages(
		sentMessages,
		model,
		claudeCodeToolNames,
		cacheControl,
		compat.allowEmptySignature,
		effortMessages ? model.provider : undefined,
		nativeToolChanges ? convertToolDefinitions : undefined,
		nativeToolChanges ? countLeadingSystemMessages(context.messages) - 1 : 0,
	);
	const activeEffort = options?.effort ?? "high";
	const summaryRequest = options?.providerSummary;
	const betaFeatures = getBetaFeatures(model, context, options, {
		isOAuthToken,
		thinkingEnabled: effectiveThinkingEnabled,
		nativeToolChanges,
		messageThreads: flags.messageThreads,
		summary: flags.summaryBlock !== undefined || summaryRequest !== undefined,
	});
	// The block stands for every message before the first kept one, including the effort marker that
	// ended the request it summarizes. Sending that marker again between the block and the first kept
	// assistant message makes Anthropic drop the kept thinking (measured).
	if (flags.summaryBlock) converted.assistantLevels.delete(0);
	const messages = effortMessages ? insertThinkingLevelMessages(converted, activeEffort) : converted.messages;
	const params: MessageCreateParamsStreaming = {
		model: model.id,
		messages: flags.summaryBlock
			? // Opaque: the block is the JSON Anthropic returned, sent back as it is.
				[{ role: "assistant", content: [flags.summaryBlock as unknown as ContentBlockParam] }, ...messages]
			: messages,
		max_tokens: maxTokens,
		stream: true,
		...(betaFeatures.length > 0 ? { betas: betaFeatures } : {}),
		...(summaryRequest
			? {
					compaction: {
						type: "summarize",
						...(summaryRequest.instructions ? { instructions: summaryRequest.instructions } : {}),
					},
				}
			: {}),
	};

	// For OAuth tokens, we MUST include Claude Code identity
	if (isOAuthToken) {
		// Anthropic accepts four cache breakpoints: tools, identity, prompt and last message use
		// them all. A breakpoint on the leading tool changes takes the identity's; the prompt's
		// breakpoint caches the identity block as well.
		const identityCacheControl = converted.cachesLeadingToolChanges && initialSystemText ? undefined : cacheControl;
		params.system = [
			{
				type: "text",
				text: "You are Claude Code, Anthropic's official CLI for Claude.",
				...(identityCacheControl ? { cache_control: identityCacheControl } : {}),
			},
		];
		if (initialSystemText) {
			params.system.push({
				type: "text",
				text: sanitizeSurrogates(initialSystemText),
				...(cacheControl ? { cache_control: cacheControl } : {}),
			});
		}
	} else if (initialSystemText) {
		// Add cache control to system prompt for non-OAuth tokens
		params.system = [
			{
				type: "text",
				text: sanitizeSurrogates(initialSystemText),
				...(cacheControl ? { cache_control: cacheControl } : {}),
			},
		];
	}

	// Temperature is incompatible with extended thinking and unsupported on Claude Opus 4.7+.
	if (
		options?.temperature !== undefined &&
		!effectiveThinkingEnabled &&
		thinkingMode !== "managed" &&
		compat.supportsTemperature
	) {
		params.temperature = options.temperature;
	}

	if (nativeToolChanges) {
		// Initial tools stay active with the cache breakpoint on the last one, followed by the
		// placeholder. The list never changes afterwards: later tools are defined by value in
		// `tool_addition` blocks and withdrawn by `tool_removal`, so the cached prefix survives
		// every tool change.
		params.tools = [...requestTools, DEFERRED_TOOL_PLACEHOLDER];
	} else if (requestTools.length > 0) {
		params.tools = requestTools;
	}

	if (thinkingDisabled) {
		// No effort is sent, so the model default applies. Anthropic rejects `block_binding`
		// with disabled thinking.
		params.thinking = { type: "disabled" };
	} else if (effortMessages) {
		// Managed effort models use adaptive thinking so prefix mismatches can
		// be dropped instead of surfacing as persistent 400 responses.
		params.thinking = {
			type: "adaptive",
			display: options?.thinkingDisplay ?? "summarized",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		};
		// Effort markers set the level for every reply. The top-level effort is part of the cached
		// prompt, so it stays fixed. It is "low" because organizations can cap effort and reject
		// requests containing any level above the cap.
		params.output_config = { effort: "low" };
	} else if (effectiveThinkingEnabled) {
		// Default to "summarized" so Opus 4.7 and Mythos Preview behave like
		// older Claude 4 models (whose API default is also "summarized").
		const display: AnthropicThinkingDisplay = options?.thinkingDisplay ?? "summarized";
		if (thinkingMode === "adaptive") {
			// Adaptive thinking: Claude decides when and how much to think.
			params.thinking = { type: "adaptive", display };
			if (options?.effort) {
				params.output_config = { effort: options.effort };
			}
		} else if (budgetThinkingTokens !== undefined) {
			// Budget-based thinking for older models
			params.thinking = {
				type: "enabled",
				budget_tokens: budgetThinkingTokens,
				display,
			};
		}
	}

	if (options?.metadata) {
		const userId = options.metadata.user_id;
		if (typeof userId === "string") {
			params.metadata = { user_id: userId };
		}
	}

	if (options?.toolChoice) {
		if (typeof options.toolChoice === "string") {
			params.tool_choice = { type: options.toolChoice };
		} else {
			params.tool_choice = options.toolChoice;
		}
	}

	const allowedFallbackModels = model.compat?.allowedFallbackModels;
	if (allowedFallbackModels && allowedFallbackModels.length > 0) {
		params.fallbacks = allowedFallbackModels.map((fallback) => ({ model: fallback.model }));
	}

	return {
		params,
		hasPreferredStrictTools: strictPlan.hasPreferredStrictTools,
		providerThinkingLevel: effortMessages ? activeEffort : undefined,
	};
}

interface ConvertedAnthropicMessages {
	messages: MessageParam[];
	assistantLevels: Map<number, AnthropicEffort>;
	/** The tool changes of the leading system messages end with a cache breakpoint. */
	cachesLeadingToolChanges: boolean;
}

type ToolChangeBlock = BetaRequestToolRemovalBlock | BetaRequestToolAdditionBlock;

function convertMessages(
	transformedMessages: Message[],
	model: Model<"anthropic-messages">,
	claudeCodeToolNames: boolean,
	cacheControl?: CacheControlEphemeral,
	allowEmptySignature = false,
	managedProvider?: string,
	/** Converts tool definitions for native `tool_addition` blocks; undefined when tool changes are not native. */
	convertToolDefinitions?: (tools: Tool[]) => BetaTool[],
	/**
	 * Number of system messages at the start of `transformedMessages` that follow the leading system
	 * message without a conversation message in between; 0 when tool changes are not native.
	 */
	leadingUpdates = 0,
): ConvertedAnthropicMessages {
	const params: MessageParam[] = [];
	const assistantLevels = new Map<number, AnthropicEffort>();
	// Later system messages are held back and emitted directly before the next assistant
	// message that is sent (or at the end of the transcript). Assistant messages that convert to
	// no blocks are dropped, so holding past them keeps an update from landing before a user
	// message (#11091). Anthropic requires `tool_result` blocks to
	// immediately follow their `tool_use`, so a system message between them is rejected; this
	// also mirrors where the managed-effort system messages are inserted. As a result an
	// update placed before a user message in the transcript lands after it on the wire.
	const pendingSystemMessages: BetaSystemMessageParam[] = [];
	const flushPendingSystemMessages = (): void => {
		params.push(...pendingSystemMessages);
		pendingSystemMessages.length = 0;
	};
	// The system messages that follow the leading one directly restate what changed before the
	// conversation: a compacted session carries its loaded tools there. The request-level tool
	// list stays the session's first, so these definitions are the next part of the prompt that
	// every request repeats, and the last of them gets a cache breakpoint.
	//
	// Each of their blocks is sent as its own system message. Anthropic writes a cache entry only
	// at a breakpoint, and a later request reads it only if the entry's last message ends at most
	// about 20 messages before one of its own breakpoints (measured in November 2026: read from 21
	// messages back, not from 25; definitions appended to the same message are not read). So a
	// later compaction that appends definitions still reads the earlier ones. If it appends more
	// than that, or changes an earlier block, these messages are written again and nothing before
	// them is. Each extra system message costs 42 input tokens (measured).
	let leadingToolChangesEnd: ToolChangeBlock | undefined;

	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i];

		if (msg.role === "system") {
			// Later system messages only reach this point when the model accepts them natively;
			// otherwise the transcript was collapsed into the leading message before conversion.
			const text = renderSystemMessageUpdate(msg);
			const toolBlocks: ToolChangeBlock[] = [];
			if (convertToolDefinitions) {
				const added = msg.toolsAdded ?? [];
				const redefined = new Set(added.map((tool) => tool.name));
				for (const tool of msg.toolsRemoved ?? []) {
					// A new definition under the same name replaces the old one, so no removal is needed.
					if (redefined.has(tool.name)) continue;
					toolBlocks.push({
						type: "tool_removal",
						tool: {
							type: "tool_reference",
							name: claudeCodeToolNames ? toClaudeCodeName(tool.name) : tool.name,
						},
					});
				}
				for (const definition of convertToolDefinitions(added)) {
					toolBlocks.push({ type: "tool_addition", tool: { type: "tool_definition", definition } });
				}
			}
			const blocks: (BetaTextBlockParam | ToolChangeBlock)[] =
				text.length > 0 ? [{ type: "text", text: sanitizeSurrogates(text) }, ...toolBlocks] : toolBlocks;
			if (i < leadingUpdates) {
				for (const block of blocks) pendingSystemMessages.push({ role: "system", content: [block] });
				leadingToolChangesEnd = toolBlocks.at(-1) ?? leadingToolChangesEnd;
			} else if (blocks.length > 0) {
				pendingSystemMessages.push({ role: "system", content: blocks });
			}
		} else if (msg.role === "user") {
			if (typeof msg.content === "string") {
				if (msg.content.trim().length > 0) {
					params.push({
						role: "user",
						content: sanitizeSurrogates(msg.content),
					});
				}
			} else {
				const blocks: ContentBlockParam[] = withoutAudio(msg.content, msg.role).map((item) => {
					if (item.type === "video") {
						const video = inlineVideo(item, "user", model);
						return video.type === "text" ? video : convertVideoBlock(video);
					}
					return convertInputBlock(item, "user");
				});
				const filteredBlocks = blocks.filter((b) => {
					if (b.type === "text") {
						return b.text.trim().length > 0;
					}
					return true;
				});
				if (filteredBlocks.length === 0) continue;
				params.push({
					role: "user",
					content: filteredBlocks,
				});
			}
		} else if (msg.role === "assistant") {
			const blocks: ContentBlockParam[] = [];

			for (const block of msg.content) {
				if (block.type === "text") {
					if (block.text.trim().length === 0) continue;
					blocks.push({
						type: "text",
						text: sanitizeSurrogates(block.text),
					});
				} else if (block.type === "thinking") {
					// Redacted thinking: pass the opaque payload back as redacted_thinking
					if (block.redacted) {
						blocks.push({
							type: "redacted_thinking",
							data: block.thinkingSignature!,
						});
						continue;
					}
					const thinkingSignature = block.thinkingSignature;
					const hasThinkingSignature = !!thinkingSignature && thinkingSignature.trim().length > 0;
					if (block.thinking.trim().length === 0 && !hasThinkingSignature) continue;
					// If thinking signature is missing/empty (e.g., from aborted stream),
					// convert to plain text for Anthropic. Some compatible providers emit
					// and accept empty signatures, so let marked models preserve the block.
					if (!hasThinkingSignature) {
						blocks.push(
							allowEmptySignature
								? {
										type: "thinking",
										thinking: sanitizeSurrogates(block.thinking),
										signature: "",
									}
								: {
										type: "text",
										text: sanitizeSurrogates(block.thinking),
									},
						);
					} else {
						blocks.push({
							type: "thinking",
							thinking: sanitizeSurrogates(block.thinking),
							signature: thinkingSignature,
						});
					}
				} else if (block.type === "toolCall") {
					blocks.push({
						type: "tool_use",
						id: block.id,
						name: claudeCodeToolNames ? toClaudeCodeName(block.name) : block.name,
						input: block.arguments ?? {},
					});
				}
			}
			if (blocks.length === 0) continue;
			flushPendingSystemMessages();
			const messageIndex = params.length;
			params.push({
				role: "assistant",
				content: blocks,
			});
			if (
				managedProvider !== undefined &&
				msg.api === "anthropic-messages" &&
				msg.provider === managedProvider &&
				isAnthropicEffort(msg.providerThinkingLevel)
			) {
				assistantLevels.set(messageIndex, msg.providerThinkingLevel);
			}
		} else if (msg.role === "toolResult") {
			// Collect all consecutive toolResult messages, needed for z.ai Anthropic endpoint.
			const toolResults: ContentBlockParam[] = [];
			// MiniMax videos and attachments from Anthropic error results (#10794) belong outside
			// tool_result, after every result in this turn.
			const attachments: ContentBlockParam[] = [];
			let j = i;
			while (j < transformedMessages.length && transformedMessages[j].role === "toolResult") {
				const toolMsg = transformedMessages[j] as ToolResultMessage;
				const content = withoutAudio(toolMsg.content, toolMsg.role).map((item) => {
					if (item.type !== "video") return item;
					const video = inlineVideo(item, toolMsg.role, model);
					if (video.type === "text") return video;
					attachments.push(convertVideoBlock(video));
					return { type: "text" as const, text: "(see attached video)" };
				});
				const split = splitErrorToolResultMedia({ ...toolMsg, content });
				toolResults.push({
					type: "tool_result",
					tool_use_id: toolMsg.toolCallId,
					content: convertToolResultContent(split?.content ?? content),
					is_error: toolMsg.isError,
				});
				if (split) {
					attachments.push(
						{ type: "text", text: split.caption },
						...split.attachments.map((item) => convertInputBlock(item, "toolResult")),
					);
				}
				j++;
			}

			// Skip the messages we've already processed.
			i = j - 1;

			params.push({
				role: "user",
				content: [...toolResults, ...attachments],
			});
		}
	}

	flushPendingSystemMessages();

	if (cacheControl && leadingToolChangesEnd) leadingToolChangesEnd.cache_control = cacheControl;

	// Add cache_control to the last user or system message to cache conversation history
	if (cacheControl && params.length > 0) {
		const lastMessage = params[params.length - 1];
		if (lastMessage.role === "user" || lastMessage.role === "system") {
			if (Array.isArray(lastMessage.content)) {
				const lastBlock = lastMessage.content[lastMessage.content.length - 1];
				if (
					lastBlock &&
					(lastBlock.type === "text" ||
						lastBlock.type === "image" ||
						lastBlock.type === "document" ||
						lastBlock.type === "tool_result" ||
						lastBlock.type === "tool_addition" ||
						lastBlock.type === "tool_removal")
				) {
					lastBlock.cache_control = cacheControl;
				}
			} else if (typeof lastMessage.content === "string") {
				lastMessage.content = [
					{
						type: "text",
						text: lastMessage.content,
						cache_control: cacheControl,
					},
				];
			}
		}
	}

	return {
		messages: params,
		assistantLevels,
		cachesLeadingToolChanges: cacheControl !== undefined && leadingToolChangesEnd !== undefined,
	};
}

function isAnthropicEffort(value: unknown): value is AnthropicEffort {
	return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}

function insertThinkingLevelMessages(
	converted: ConvertedAnthropicMessages,
	activeEffort: AnthropicEffort,
): MessageParam[] {
	const messages: MessageParam[] = [];
	for (let index = 0; index < converted.messages.length; index++) {
		const historicalEffort = converted.assistantLevels.get(index);
		if (historicalEffort !== undefined) {
			messages.push({ role: "system", content: [], output_config: { effort: historicalEffort } });
		}
		messages.push(converted.messages[index]);
	}
	messages.push({ role: "system", content: [], output_config: { effort: activeEffort } });
	return messages;
}

function shouldUseFineGrainedToolStreamingBeta(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
): boolean {
	return getCurrentTools(context.messages).length > 0 && !getAnthropicCompat(model).supportsEagerToolInputStreaming;
}

// Keywords Anthropic strict tool use rejects with a 400 for the whole request.
// https://platform.claude.com/docs/en/build-with-claude/structured-outputs#json-schema-limitations
const ANTHROPIC_STRICT_UNSUPPORTED_KEYWORDS = new Set([
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"maxItems",
	"uniqueItems",
	"minContains",
	"maxContains",
	"minProperties",
	"maxProperties",
]);
const ANTHROPIC_STRICT_STRING_FORMATS = new Set([
	"date-time",
	"time",
	"date",
	"duration",
	"email",
	"hostname",
	"uri",
	"ipv4",
	"ipv6",
	"uuid",
]);

const isAnthropicStrictUnsupportedKeyword: UnsupportedStrictSchemaKeywordCheck = (key, value) => {
	if (ANTHROPIC_STRICT_UNSUPPORTED_KEYWORDS.has(key)) return true;
	if (key === "minItems") return value !== 0 && value !== 1;
	if (key === "format") return typeof value !== "string" || !ANTHROPIC_STRICT_STRING_FORMATS.has(value);
	return false;
};

function convertTools(
	tools: Tool[],
	claudeCodeToolNames: boolean,
	supportsEagerToolInputStreaming: boolean,
	/** Returns the strict schema when a definition is sent strict. Called once per definition, in declaration order. */
	resolveStrictParameters: (tool: Tool) => Tool["parameters"] | undefined,
	cacheControl?: CacheControlEphemeral,
): BetaTool[] {
	if (!tools) return [];

	return tools.map((tool, index) => {
		const strictParameters = resolveStrictParameters(tool);
		const strict = strictParameters !== undefined;
		const parameters = strictParameters ?? tool.parameters;
		const schema = parameters as {
			properties?: unknown;
			required?: string[];
			additionalProperties?: unknown;
			$schema?: string;
			$defs?: unknown;
			definitions?: unknown;
		};
		// Keep the declared dialect so nested keywords (such as Draft 7 tuple items) are read correctly.
		// Keep shared definitions for property $refs and additionalProperties for extra arguments.
		// Other root keywords stay out: Anthropic rejects root anyOf/oneOf/allOf with a 400.
		const legacyInputSchema = {
			type: "object" as const,
			properties: schema.properties ?? {},
			required: schema.required ?? [],
			...(schema.additionalProperties === undefined ? {} : { additionalProperties: schema.additionalProperties }),
			...(schema.$schema === undefined ? {} : { $schema: schema.$schema }),
			...(schema.$defs === undefined ? {} : { $defs: schema.$defs }),
			...(schema.definitions === undefined ? {} : { definitions: schema.definitions }),
		};
		const inputSchema = strict
			? {
					...(parameters as Record<string, unknown>),
					...legacyInputSchema,
				}
			: legacyInputSchema;

		return {
			name: claudeCodeToolNames ? toClaudeCodeName(tool.name) : tool.name,
			description: tool.description,
			...(supportsEagerToolInputStreaming ? { eager_input_streaming: true } : {}),
			...(strict ? { strict: true } : {}),
			input_schema: inputSchema,
			...(cacheControl && index === tools.length - 1 ? { cache_control: cacheControl } : {}),
		};
	});
}

/** Number of reasoning blocks in the messages of a request body. */
function countThinkingBlocks(messages: MessageParam[]): number {
	let count = 0;
	for (const message of messages) {
		if (message.role === "system" || typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type === "thinking" || block.type === "redacted_thinking") count++;
		}
	}
	return count;
}

/** The summary block to send first: the one on the leading system message, if this model wrote it. */
function getSummaryBlock(
	model: Model<"anthropic-messages">,
	messages: TranscriptContext["messages"],
): JsonObject | undefined {
	const summary = getInitialSystemMessage(messages)?.providerSummary;
	return summary && wroteProviderSummary(model, summary) ? summary.block : undefined;
}

/**
 * Read the usage of a summary request. No reply is generated, so the top-level counts are zero and
 * Anthropic reports the summarization call as the `compaction` entries of `iterations`.
 */
function readSummaryUsage(usage: Usage, iterations: BetaIterationsUsage | null | undefined): void {
	const calls = (iterations ?? []).filter((iteration) => iteration.type === "compaction");
	if (calls.length === 0) return;
	usage.input = 0;
	usage.output = 0;
	usage.cacheRead = 0;
	usage.cacheWrite = 0;
	usage.cacheWrite1h = 0;
	for (const call of calls) {
		usage.input += call.input_tokens;
		usage.output += call.output_tokens;
		usage.cacheRead += call.cache_read_input_tokens;
		usage.cacheWrite += call.cache_creation_input_tokens;
		usage.cacheWrite1h += call.cache_creation?.ephemeral_1h_input_tokens ?? 0;
	}
}

function mapStopReason(
	reason: BetaStopReason | string,
	stopDetails?: RefusalStopDetails | null,
): { stopReason: StopReason; errorMessage?: string } {
	switch (reason) {
		case "end_turn":
			return { stopReason: "stop" };
		case "max_tokens":
			return { stopReason: "length" };
		case "tool_use":
			return { stopReason: "toolUse" };
		case "refusal":
			return {
				stopReason: "error",
				errorMessage: stopDetails?.explanation || `The model refused to complete the request`,
			};
		case "pause_turn": // Stop is good enough -> resubmit
			return { stopReason: "stop" };
		case "compaction": // The reply to a summary request: one summary block, no other content
			return { stopReason: "stop" };
		case "stop_sequence":
			return { stopReason: "stop" }; // We don't supply stop sequences, so this should never happen
		case "sensitive": // Content flagged by safety filters (not yet in SDK types)
			return { stopReason: "error", errorMessage: "Provider stopped with: sensitive" };
		case SCHEMA_ENFORCEMENT_FAILED:
			return {
				stopReason: "error",
				errorMessage: `Claude's output did not match a strict schema (${SCHEMA_ENFORCEMENT_FAILED}); the request can be sent again`,
			};
		default:
			// Handle unknown stop reasons gracefully (API may add new values)
			throw new Error(`Unhandled stop reason: ${reason}`);
	}
}
