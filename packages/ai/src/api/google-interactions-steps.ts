import type { Interactions } from "@google/genai";
import type {
	AssistantMessage,
	InputContent,
	Model,
	TextContent,
	Tool,
	ToolCall,
	TranscriptContext,
} from "../types.ts";
import { documentPageRange } from "../utils/document.ts";
import type { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { hasVideoMetadata } from "../utils/google-video.ts";
import { shortHash } from "../utils/hash.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import { getSystemMessageText, renderSystemMessageUpdate, renderToolRemovalNotice } from "../utils/text.ts";
import {
	declarationsEqual,
	getCurrentTools,
	getDeclaredTools,
	getInitialSystemMessage,
	getToolStateChanges,
	resolveTranscript,
	withoutInitialSystemMessage,
} from "../utils/transcript.ts";
import {
	supportsGoogleInteractionsMidConvoSystemMessages,
	supportsGoogleInteractionsMidConvoToolChanges,
} from "./google-catalog.ts";
import {
	type GoogleInteractionsHandoff,
	type GoogleInteractionsThreadAnchor,
	hasValidReplayMetadata,
} from "./google-interactions-thread.ts";
import {
	isValidThoughtSignature,
	needsGoogleThoughtSignatureSkip,
	projectGoogleInput,
	projectGoogleToolParameters,
	SKIP_THOUGHT_SIGNATURE_VALIDATOR,
} from "./google-shared.ts";
import { type PlanStrictToolsOptions, planStrictTools } from "./strict-tool-limits.ts";
import { canReplayGoogleThoughtSignature, transformMessages } from "./transform-messages.ts";

type ModelStep = Exclude<Interactions.Step, { type: "user_input" | "function_result" | "system_input" }>;
type ProjectedFunctionResult = Interactions.FunctionResultStep & {
	result: (Interactions.Content | Interactions.Function)[] | string;
};

const TOOL_SEARCH_NAME = "tool_search";
const SYNTHETIC_TOOL_SEARCH_ID_PREFIX = "pi_tool_search_";

export interface GoogleInteractionsReplay {
	/** Verify Pi has not edited the portable content before reusing signed steps. */
	contentHash: string;
	steps: ModelStep[];
	/** Prefix anchor persisted on completed turns so restarted/resumed sessions can continue via previous_interaction_id. */
	thread?: GoogleInteractionsThreadAnchor;
}

function toContentBlocks(
	model: Model<"google-interactions">,
	blocks: readonly InputContent[],
	role: "user" | "toolResult",
): Interactions.Content[] {
	const projected: Interactions.Content[] = [];
	for (const item of blocks) {
		const block = projectGoogleInput(model, item, role);
		if (block.type === "text") {
			const text = sanitizeSurrogates(block.text);
			if (text) projected.push({ type: "text", text });
		} else if (block.type === "document") {
			const range = documentPageRange(block.options);
			projected.push({
				type: "document",
				mime_type: block.mimeType,
				...(block.source ? { uri: block.source.uri } : { data: block.data }),
				...(range && {
					processing: { type: "static", page_options: { start_page: range.startPage, end_page: range.endPage } },
				}),
			});
		} else if (block.type === "video") {
			const { resolution, processing, startSec, endSec, fps, layers } = block.options;
			projected.push({
				type: "video",
				mime_type: block.mimeType,
				...(block.source ? { uri: block.source.uri } : { data: block.data }),
				...(resolution && { resolution }),
				...(hasVideoMetadata(block.options)
					? {
							processing: {
								type: "static",
								...(startSec !== undefined && { start_offset: `${startSec}s` }),
								...(endSec !== undefined && { end_offset: `${endSec}s` }),
								...(fps !== undefined && { fps }),
								...(layers && { content_layers: layers }),
							},
						}
					: processing && { processing }),
			});
		} else {
			projected.push({ type: block.type, mime_type: block.mimeType, data: block.data });
		}
	}
	return projected;
}

function projectToolResult(
	model: Model<"google-interactions">,
	content: readonly InputContent[],
): ProjectedFunctionResult["result"] {
	const blocks = toContentBlocks(model, content, "toolResult");
	if (model.provider !== "google-ai-ultra") return blocks.length > 0 ? blocks : "";
	const texts: string[] = [];
	const media: Interactions.Content[] = [];
	for (const block of blocks) {
		if (block.type === "text") texts.push(block.text);
		else media.push(block);
	}
	const text = texts.join("\n");
	return media.length > 0 ? [...(text ? [{ type: "text" as const, text }] : []), ...media] : text;
}

export function replayMetadata(
	output: AssistantMessage,
	steps: ModelStep[],
	thread?: GoogleInteractionsThreadAnchor,
): GoogleInteractionsReplay {
	return {
		contentHash: shortHash(JSON.stringify(output.content)),
		steps,
		...(thread ? { thread } : {}),
	};
}

/** Project the request transcript using the system and step formats of the destination route. */
export function projectTranscript(
	model: Model<"google-interactions">,
	context: TranscriptContext,
	strictOptions: PlanStrictToolsOptions,
	handoff?: GoogleInteractionsHandoff,
) {
	const midConvoSystem = supportsGoogleInteractionsMidConvoSystemMessages(model);
	const midConvoTools = supportsGoogleInteractionsMidConvoToolChanges(model);
	const project = (inlineTools: boolean) =>
		projectSteps(model, context, strictOptions, { midConvoSystem, inlineTools }, handoff);
	const projected = project(midConvoTools);
	return projected.needsFoldedTools ? project(false) : projected;
}

function projectSteps(
	model: Model<"google-interactions">,
	context: TranscriptContext,
	strictOptions: PlanStrictToolsOptions,
	{ midConvoSystem, inlineTools }: { midConvoSystem: boolean; inlineTools: boolean },
	handoff?: GoogleInteractionsHandoff,
) {
	const plan = model.provider === "google-ai-ultra";
	// Compaction leaves a leading tool update after the initial system message. Keep it inline.
	const transcript = inlineTools ? context : resolveTranscript(context, midConvoSystem);
	const initial = getInitialSystemMessage(
		inlineTools && !midConvoSystem ? resolveTranscript(context, false).messages : transcript.messages,
	);
	const requestTools = getCurrentTools(inlineTools ? transcript.messages.slice(0, 1) : transcript.messages);
	const strict = planStrictTools(inlineTools ? getDeclaredTools(transcript.messages) : requestTools, {
		...strictOptions,
		preserveOptionalProperties: strictOptions.preserveOptionalProperties ?? true,
	});
	const declareFunction = (tool: Tool): Interactions.Function => {
		return {
			type: "function",
			name: tool.name,
			description: tool.description,
			parameters: projectGoogleToolParameters(tool, strict.admit(tool)),
		};
	};
	const clientSearch = inlineTools && requestTools.some((tool) => tool.name === TOOL_SEARCH_NAME);
	const tools = requestTools.map((tool): Interactions.Tool => {
		const declaration = declareFunction(tool);
		if (clientSearch && tool.name === TOOL_SEARCH_NAME) {
			return { ...declaration, type: "tool_search", execution: "client", name: tool.name };
		}
		return declaration;
	});
	// Only function declarations count towards Google's declaredTools. Search-loaded tools
	// are callable immediately but do not join that set until a later system_input.
	const declaredTools = new Map(
		requestTools.filter((tool) => !clientSearch || tool.name !== TOOL_SEARCH_NAME).map((tool) => [tool.name, tool]),
	);
	const searchLoadedTools = new Map<string, Tool>();
	const desiredTools = new Map(requestTools.map((tool) => [tool.name, tool]));
	let previousTools = requestTools;
	let toolStateDirty = false;
	let hasDeferredToolChanges = false;
	let needsFoldedTools = false;
	const steps: Interactions.Step[] = [];
	const pendingText: string[] = [];
	let lastToolResult: ProjectedFunctionResult | undefined;
	let searchResult: ProjectedFunctionResult | undefined;

	const flushUpdates = (beforeCleanUser: boolean): void => {
		let added: Interactions.Function[] = [];
		let removed: { type: "function"; name: string }[] | undefined;
		if (toolStateDirty || (beforeCleanUser && hasDeferredToolChanges)) {
			toolStateDirty = false;
			hasDeferredToolChanges = !beforeCleanUser;
			const visibleTools = beforeCleanUser ? declaredTools : new Map([...declaredTools, ...searchLoadedTools]);
			const desired = [...desiredTools.values()].filter((tool) => !clientSearch || tool.name !== TOOL_SEARCH_NAME);
			const changes = getToolStateChanges([...visibleTools.values()], desired);
			const addedNames = new Set(changes.toolsAdded.map((tool) => tool.name));
			const additions = desired.filter((tool) => addedNames.has(tool.name));
			if (beforeCleanUser) {
				removed = changes.toolsRemoved.map(({ name }) => ({ type: "function", name }));
				for (const name of addedNames) {
					// The API removes first, so a same-name pair replaces the old definition.
					if (declaredTools.has(name)) removed.push({ type: "function", name });
				}
				for (const { name } of removed) declaredTools.delete(name);
				added = additions.map((tool) => {
					declaredTools.set(tool.name, tool);
					return declareFunction(tool);
				});
			} else if (additions.length > 0) {
				if (!hasAssistant && additions.every((tool) => declaredTools.has(tool.name))) {
					// Consecutive user inputs have no legal system_input between them. No model has
					// seen these definitions yet, so replace them in the opening update only.
					const first = steps[0];
					const opening: Interactions.SystemInputStep =
						first?.type === "system_input" ? first : { type: "system_input" };
					if (opening !== first) steps.unshift(opening);
					opening.added_tools ??= [];
					const updates = opening.added_tools;
					for (const tool of additions) {
						const index = updates.findIndex((item) => item.type === "function" && item.name === tool.name);
						if (index >= 0) updates[index] = declareFunction(tool);
						else {
							opening.removed_tools ??= [];
							opening.removed_tools.push({ type: "function", name: tool.name });
							updates.push(declareFunction(tool));
						}
						declaredTools.set(tool.name, tool);
					}
				} else if (clientSearch && (searchResult || lastToolResult)) {
					const declarations = additions.map((tool) => {
						searchLoadedTools.set(tool.name, tool);
						return declareFunction(tool);
					});
					if (searchResult) {
						const result = searchResult.result;
						const existing =
							typeof result === "string" ? (result ? [{ type: "text" as const, text: result }] : []) : result;
						searchResult.result = [...declarations, ...existing];
						// Consume the search result once declarations are attached so later updates
						// across a failed turn or steer cannot inject conflicting definitions into it.
						searchResult = undefined;
					} else if (lastToolResult) {
						const id = `${SYNTHETIC_TOOL_SEARCH_ID_PREFIX}${shortHash(lastToolResult.call_id)}_${steps.length}`;
						const call = {
							type: "function_call" as const,
							id,
							name: TOOL_SEARCH_NAME,
							arguments: { query: [...addedNames].join(" ") },
							signature: SKIP_THOUGHT_SIGNATURE_VALIDATOR,
						};
						steps.push(call, {
							type: "function_result",
							call_id: id,
							name: TOOL_SEARCH_NAME,
							result: declarations,
						});
					}
				} else {
					needsFoldedTools = true;
				}
			}
			const removedWithoutWireChange = previousTools
				.filter((tool) => !desiredTools.has(tool.name) && !removed?.some(({ name }) => name === tool.name))
				.map((tool) => tool.name);
			if (removedWithoutWireChange.length > 0) {
				pendingText.push(renderToolRemovalNotice(removedWithoutWireChange));
				searchResult = undefined;
			}
			for (const name of removedWithoutWireChange) searchLoadedTools.delete(name);
			if (beforeCleanUser) searchLoadedTools.clear();
			previousTools = [...desiredTools.values()];
		}
		const text = pendingText.join("\n\n");
		pendingText.length = 0;
		if (beforeCleanUser && (added.length > 0 || removed?.length || (midConvoSystem && text))) {
			steps.push({
				type: "system_input",
				...(text && { content: [{ type: "text", text }] }),
				...(added.length > 0 && { added_tools: added }),
				...(removed?.length && { removed_tools: removed }),
			});
		} else if (text) {
			steps.push({
				type: "user_input",
				content: [{ type: "text", text: `<system_update>\n${text}\n</system_update>` }],
			});
		}
	};

	// Reconstruct the original prefix before verifying it. A full replay may already have
	// discarded another model's signatures; switching back must not resurrect them.
	const replayModel = handoff ? { ...model, id: handoff.model } : model;
	let afterHandoff = false;
	const conversation = withoutInitialSystemMessage(transcript.messages).map((message) => {
		if (message.role !== "assistant" || !message.googleInteractionsReplay) return message;
		// Compare before transformMessages normalizes portable blocks for the destination API.
		if ((afterHandoff || message.model === replayModel.id) && hasValidReplayMetadata(replayModel, message)) {
			if (handoff && message.responseId === handoff.id) afterHandoff = true;
			return message;
		}
		const { googleInteractionsReplay: _replay, ...portable } = message;
		// Signatures from native steps also appear on the portable blocks. Once the native
		// replay fails its provenance or edit check, do not replay those copies either.
		return {
			...portable,
			content: portable.content.flatMap<AssistantMessage["content"][number]>((block) => {
				if (block.type === "thinking") return [];
				if (block.type === "text") return [{ type: "text", text: block.text }];
				const { thoughtSignature: _signature, ...call } = block;
				return [call];
			}),
		};
	});
	const messages = transformMessages(conversation, replayModel, (id, _, source) =>
		source.googleInteractionsReplay || /^[a-zA-Z0-9_-]{1,64}$/.test(id) ? id : `call_${shortHash(id)}`,
	);
	const needsSkipSignature = needsGoogleThoughtSignatureSkip(model);
	let hasAssistant = false;
	for (const message of messages) {
		switch (message.role) {
			case "system": {
				if (inlineTools && (message.toolsRemoved?.length || message.toolsAdded?.length)) {
					toolStateDirty = true;
					for (const { name } of message.toolsRemoved ?? []) desiredTools.delete(name);
					for (const tool of message.toolsAdded ?? []) desiredTools.set(tool.name, tool);
				}
				if (midConvoSystem) {
					const text = sanitizeSurrogates(renderSystemMessageUpdate(message));
					if (text) pendingText.push(text);
				}
				break;
			}
			case "user": {
				const content = toContentBlocks(
					model,
					typeof message.content === "string"
						? [{ type: "text" as const, text: message.content }]
						: message.content,
					"user",
				);
				if (content.length > 0) {
					const previous = steps.at(-1);
					flushUpdates(previous === undefined || isModelStep(previous));
					steps.push({ type: "user_input", content });
					// Clear lastToolResult so the synthetic search branch never appends calls after
					// user_input, while keeping a genuine searchResult attachable until the next assistant.
					lastToolResult = undefined;
				}
				break;
			}
			case "toolResult":
				lastToolResult = {
					type: "function_result",
					call_id: message.toolCallId,
					name: message.toolName,
					result: projectToolResult(model, message.content),
					...(message.isError ? { is_error: true } : {}),
				};
				steps.push(lastToolResult);
				if (message.toolName === TOOL_SEARCH_NAME && !message.isError) searchResult = lastToolResult;
				break;
			case "assistant": {
				flushUpdates(false);
				lastToolResult = searchResult = undefined;
				hasAssistant = true;
				const replay = message.googleInteractionsReplay;
				// The quota route must group text and mark unsigned calls even when replaying its own output.
				if (!plan && replay) {
					steps.push(...replay.steps);
					break;
				}
				const canReplaySignature = canReplayGoogleThoughtSignature(message, replayModel);
				let firstCall = true;
				let signedThought = false;
				for (const block of message.content) {
					if (block.type === "text") {
						const signature =
							canReplaySignature && isValidThoughtSignature(block.textSignature)
								? block.textSignature
								: undefined;
						if (signature) {
							steps.push({ type: "thought", signature });
							signedThought = true;
						}
						// GenerateContent can end a tool call with an empty text part. Interactions rejects it.
						const text = sanitizeSurrogates(block.text);
						if (!text) continue;
						const part: Interactions.TextContent = { type: "text", text };
						const previous = steps.at(-1);
						if (plan && previous?.type === "model_output" && previous.content) previous.content.push(part);
						else steps.push({ type: "model_output", content: [part] });
					} else if (block.type === "thinking" && canReplaySignature) {
						const signature =
							plan || isValidThoughtSignature(block.thinkingSignature) ? block.thinkingSignature : undefined;
						const thinking = sanitizeSurrogates(block.thinking);
						const hasSummary = Boolean(plan ? thinking.trim() : thinking);
						if (signature || hasSummary) {
							signedThought ||= Boolean(signature);
							steps.push({
								type: "thought",
								signature,
								summary: hasSummary ? [{ type: "text", text: thinking }] : undefined,
							});
						}
					} else if (block.type === "toolCall") {
						// Interactions accepts a GenerateContent tool-call signature in the
						// documented thought step immediately before the corresponding call.
						const signature =
							canReplaySignature && isValidThoughtSignature(block.thoughtSignature)
								? block.thoughtSignature
								: undefined;
						if (signature) {
							steps.push({ type: "thought", signature });
							signedThought = true;
						} else if (plan && !signedThought) {
							steps.push({ type: "thought", signature: SKIP_THOUGHT_SIGNATURE_VALIDATOR });
							signedThought = true;
						}
						const call = {
							type: "function_call" as const,
							id: block.id,
							name: block.name,
							arguments: block.arguments,
							...(!plan && !signature && firstCall && needsSkipSignature
								? { signature: SKIP_THOUGHT_SIGNATURE_VALIDATOR }
								: {}),
						};
						steps.push(call);
						firstCall = false;
					}
				}
				break;
			}
		}
	}
	flushUpdates(false);
	return {
		steps,
		instruction: initial ? sanitizeSurrogates(getSystemMessageText(initial)) : "",
		tools: tools.length > 0 ? tools : undefined,
		hasTools: desiredTools.size > 0,
		usesStrict: [...desiredTools.values()].some((tool) => strict.admit(tool) !== undefined),
		hasPreferred: strict.hasPreferredStrictTools,
		hasUnpromotedSearchTools: [...searchLoadedTools.values()].some((tool) => {
			const declared = declaredTools.get(tool.name);
			return declared !== tool && (declared === undefined || !declarationsEqual(declared, tool));
		}),
		needsFoldedTools,
	};
}

export function valuesEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
		return false;
	}
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
		for (let i = 0; i < left.length; i++) {
			if (!valuesEqual(left[i], right[i])) return false;
		}
		return true;
	}
	const leftRecord = left as Record<string, unknown>;
	const rightRecord = right as Record<string, unknown>;
	let definedLeftCount = 0;
	for (const key of Object.keys(leftRecord)) {
		const value = leftRecord[key];
		if (value === undefined) continue;
		definedLeftCount++;
		if (!Object.hasOwn(rightRecord, key) || !valuesEqual(value, rightRecord[key])) return false;
	}
	let definedRightCount = 0;
	for (const key of Object.keys(rightRecord)) {
		if (rightRecord[key] !== undefined) definedRightCount++;
	}
	return definedLeftCount === definedRightCount;
}

export function isModelStep(step: Interactions.Step): step is ModelStep {
	return step.type !== "user_input" && step.type !== "function_result" && step.type !== "system_input";
}

export function isSyntheticToolSearchCall(step: Interactions.FunctionCallStep): boolean {
	return step.name === TOOL_SEARCH_NAME && step.id.startsWith(SYNTHETIC_TOOL_SEARCH_ID_PREFIX);
}

type OpenBlock =
	| { type: "text"; index: number; block: TextContent }
	| { type: "thinking"; index: number; block: Extract<AssistantMessage["content"][number], { type: "thinking" }> }
	| { type: "toolCall"; index: number; block: ToolCall };

interface OpenStep {
	step: ModelStep;
	blocks: OpenBlock[];
	arguments?: ToolCallArgumentsStream;
}

function appendContent(parts: Interactions.Content[], part: Interactions.Content): void {
	const last = parts.at(-1);
	if (last?.type === "text" && part.type === "text" && valuesEqual({ ...last, text: part.text }, part)) {
		last.text += part.text;
	} else {
		parts.push({ ...part });
	}
}

// Google can split the same text differently in SSE and GET. Compare runs without changing signed replay.
function textRuns(parts: Interactions.Content[] | undefined): Interactions.Content[] | undefined {
	if (!parts || parts.length < 2) return parts;
	const runs: Interactions.Content[] = [];
	for (const part of parts) appendContent(runs, part);
	return runs;
}

/** Return only a verified trailing text suffix; undefined means a different step. */
function missingText(
	streamed: Interactions.Content[] | undefined,
	stored: Interactions.Content[] | undefined,
): string | undefined {
	const prefix = textRuns(streamed);
	const complete = textRuns(stored);
	if (valuesEqual(prefix, complete)) return "";
	const last = complete?.at(-1);
	if (last?.type !== "text") return undefined;
	const partial = prefix?.at(-1);
	if (!partial) return complete?.length === 1 ? last.text : undefined;
	if (partial.type !== "text" || !last.text.startsWith(partial.text)) return undefined;
	if (
		!valuesEqual({ ...partial, text: last.text }, last) ||
		!valuesEqual(prefix?.slice(0, -1), complete?.slice(0, -1))
	)
		return undefined;
	return last.text.slice(partial.text.length);
}

/** Accumulate one hop's indexed SSE steps and expose their portable blocks as they arrive. */
export class InteractionSteps {
	private readonly steps = new Map<number, OpenStep>();
	private readonly events: AssistantMessageEventStream;
	private readonly output: AssistantMessage;

	constructor(events: AssistantMessageEventStream, output: AssistantMessage) {
		this.events = events;
		this.output = output;
	}

	start(index: number, step: Interactions.Step): void {
		if (!isModelStep(step)) return;
		const entry: OpenStep = { step, blocks: [] };
		this.steps.set(index, entry);
		switch (step.type) {
			case "model_output":
				for (const content of step.content ?? []) {
					if (content.type === "text") this.appendText(this.startText(entry), content.text);
				}
				break;
			case "thought": {
				const block = this.startThinking(entry);
				block.block.thinkingSignature = step.signature;
				for (const content of step.summary ?? []) {
					if (content.type === "text") this.appendThinking(block, content.text);
				}
				break;
			}
			case "function_call": {
				const initialArgs =
					step.arguments && typeof step.arguments === "object" && !Array.isArray(step.arguments)
						? step.arguments
						: {};
				const block: ToolCall = { type: "toolCall", id: step.id, name: step.name, arguments: initialArgs };
				if ("signature" in step && typeof step.signature === "string") block.thoughtSignature = step.signature;
				const contentIndex = this.output.content.push(block) - 1;
				entry.blocks.push({ type: "toolCall", index: contentIndex, block });
				this.events.push({ type: "toolcall_start", contentIndex, partial: this.output });
				break;
			}
		}
	}

	delta(index: number, delta: Interactions.StepDelta["delta"]): void {
		const entry = this.steps.get(index);
		if (!entry) return;
		const { step } = entry;
		const block = entry.blocks.at(-1);
		switch (delta.type) {
			case "text": {
				if (step.type !== "model_output") break;
				step.content ??= [];
				appendContent(step.content, delta);
				this.appendText(block?.type === "text" ? block : this.startText(entry), delta.text);
				break;
			}
			case "thought_summary": {
				if (step.type !== "thought" || block?.type !== "thinking" || !delta.content) break;
				const content = delta.content;
				if (content.type !== "text" && content.type !== "image") break;
				step.summary ??= [];
				appendContent(step.summary, content);
				if (content.type === "text") this.appendThinking(block, content.text);
				break;
			}
			case "thought_signature":
				if (step.type === "thought" && block?.type === "thinking") {
					step.signature = delta.signature;
					block.block.thinkingSignature = delta.signature;
				} else if (step.type === "function_call" && block?.type === "toolCall") {
					Object.assign(step, { signature: delta.signature });
					block.block.thoughtSignature = delta.signature;
				}
				break;
			case "arguments_delta":
				if (step.type !== "function_call" || block?.type !== "toolCall" || !delta.arguments) break;
				entry.arguments ??= new ToolCallArgumentsStream();
				block.block.arguments = entry.arguments.append(delta.arguments);
				this.events.push({
					type: "toolcall_delta",
					contentIndex: block.index,
					delta: delta.arguments,
					partial: this.output,
				});
				break;
			case "processing_call":
			case "processing_result":
				if (step.type === delta.type && delta.signature !== undefined) step.signature = delta.signature;
				break;
			case "tool_search_call":
				if (step.type === "tool_search_call") {
					if (delta.arguments !== undefined) step.arguments = delta.arguments;
					if (delta.signature !== undefined) step.signature = delta.signature;
				}
				break;
			case "tool_search_result":
				if (step.type === "tool_search_result") {
					if (delta.result !== undefined) {
						step.result ??= [];
						step.result.push(...delta.result);
					}
					if (delta.signature !== undefined) step.signature = delta.signature;
				}
				break;
		}
	}

	stop(index: number): void {
		const entry = this.steps.get(index);
		if (!entry) return;
		for (const { type, block, index: contentIndex } of entry.blocks) {
			switch (type) {
				case "text":
					this.events.push({ type: "text_end", contentIndex, content: block.text, partial: this.output });
					break;
				case "thinking":
					this.events.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: this.output });
					break;
				case "toolCall":
					if (entry.step.type === "function_call" && entry.arguments !== undefined) {
						Object.assign(block, entry.arguments.finish());
						entry.step.arguments = block.arguments;
					}
					this.events.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: this.output });
					break;
			}
		}
		entry.blocks.length = 0;
	}

	finish(completeSteps?: Interactions.Step[]): ModelStep[] {
		const finalSteps = completeSteps?.filter(isModelStep);
		if (this.steps.size === 0 && finalSteps) {
			for (const [index, step] of finalSteps.entries()) this.start(index, step);
		}
		const streamed: ModelStep[] = [];
		for (const [index, entry] of [...this.steps].sort(([left], [right]) => left - right)) {
			this.stop(index);
			streamed.push(entry.step);
		}
		return finalSteps?.length ? finalSteps : streamed;
	}

	/** A new foreground hop must not commit an unfinished call from the disconnected hop. */
	hasOpenToolCall(): boolean {
		for (const entry of this.steps.values()) {
			if (entry.step.type === "function_call" && entry.blocks.length > 0) return true;
		}
		return false;
	}

	/** A final GET can echo all submitted steps. Confirm this turn's prefix before emitting its missing tail. */
	finishStored(
		steps: Interactions.Step[],
		input: Interactions.InteractionCreateParams.CreateModelInteractionParams["input"],
	): ModelStep[] {
		// Even include_input=false can echo the request, including historical function calls.
		const current =
			Array.isArray(input) && valuesEqual(steps.slice(0, input.length), input) ? steps.slice(input.length) : steps;
		if (!current.every(isModelStep)) {
			throw new Error("The stored Google interaction does not match the submitted input");
		}
		const streamed = [...this.steps].sort(([a], [b]) => a - b);
		for (const [i, [index, entry]] of streamed.entries()) {
			const stored = current[i];
			const { step } = entry;
			const block = entry.blocks.at(-1);
			if (
				step.type === "model_output" &&
				stored?.type === "model_output" &&
				valuesEqual({ ...step, content: stored.content }, stored)
			) {
				const suffix = missingText(step.content, stored.content);
				if (suffix !== undefined && (!suffix || block?.type === "text" || !step.content?.length)) {
					if (suffix) this.appendText(block?.type === "text" ? block : this.startText(entry), suffix);
					this.stop(index);
					continue;
				}
			}
			if (step.type === "thought" && stored?.type === "thought") {
				const signature = step.signature ?? (block?.type === "thinking" ? stored.signature : undefined);
				const suffix = missingText(step.summary, stored.summary);
				if (
					suffix !== undefined &&
					(!suffix || block?.type === "thinking") &&
					valuesEqual({ ...step, signature, summary: stored.summary }, stored)
				) {
					if (block?.type === "thinking") {
						this.appendThinking(block, suffix);
						block.block.thinkingSignature = signature;
					}
					this.stop(index);
					continue;
				}
			}
			if (
				block?.type === "toolCall" &&
				step.type === "function_call" &&
				stored?.type === "function_call" &&
				valuesEqual({ ...step, arguments: stored.arguments }, stored)
			) {
				const parsed = entry.arguments?.finish();
				if (parsed && !parsed.argumentsError) {
					step.arguments = parsed.arguments;
				} else if (entry.arguments || !Object.keys(step.arguments ?? {}).length) {
					// Append only the missing bytes of the same argument stream, before publishing toolcall_end.
					const prefix = entry.arguments?.text ?? "";
					const encoded = JSON.stringify(stored.arguments);
					if (!encoded.startsWith(prefix)) throw new Error("Stored Google tool arguments do not match the stream");
					this.delta(index, { type: "arguments_delta", arguments: encoded.slice(prefix.length) });
					step.arguments = stored.arguments;
				}
			}
			if (!valuesEqual(step, stored)) {
				throw new Error("The stored Google interaction does not match the streamed output");
			}
			this.stop(index);
		}
		for (let i = streamed.length; i < current.length; i++) {
			this.start(i, current[i]);
			this.stop(i);
		}
		return current;
	}

	private startText(entry: OpenStep): Extract<OpenBlock, { type: "text" }> {
		const block: TextContent = { type: "text", text: "" };
		const index = this.output.content.push(block) - 1;
		const active = { type: "text" as const, block, index };
		entry.blocks.push(active);
		this.events.push({ type: "text_start", contentIndex: index, partial: this.output });
		return active;
	}

	private startThinking(entry: OpenStep): Extract<OpenBlock, { type: "thinking" }> {
		const block: Extract<AssistantMessage["content"][number], { type: "thinking" }> = {
			type: "thinking",
			thinking: "",
		};
		const index = this.output.content.push(block) - 1;
		const active = { type: "thinking" as const, block, index };
		entry.blocks.push(active);
		this.events.push({ type: "thinking_start", contentIndex: index, partial: this.output });
		return active;
	}

	private appendText({ block, index }: Extract<OpenBlock, { type: "text" }>, delta: string): void {
		if (!delta) return;
		block.text += delta;
		this.events.push({ type: "text_delta", contentIndex: index, delta, partial: this.output });
	}

	private appendThinking({ block, index }: Extract<OpenBlock, { type: "thinking" }>, delta: string): void {
		if (!delta) return;
		block.thinking += delta;
		this.events.push({ type: "thinking_delta", contentIndex: index, delta, partial: this.output });
	}
}
