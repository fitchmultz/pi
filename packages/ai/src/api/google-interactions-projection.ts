import type { Interactions } from "@google/genai";
import type {
	AssistantMessage,
	InputContent,
	Message,
	Model,
	SystemMessage,
	Tool,
	ToolCall,
	TranscriptContext,
} from "../types.ts";
import { documentPageRange } from "../utils/document.ts";
import { budgetTranscript } from "../utils/estimate.ts";
import { hasVideoMetadata } from "../utils/google-video.ts";
import { shortHash } from "../utils/hash.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";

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
import { type GoogleInteractionsHandoff, hasValidReplayMetadata } from "./google-interactions-thread.ts";
import {
	isValidThoughtSignature,
	needsGoogleThoughtSignatureSkip,
	projectGoogleInput,
	projectGoogleToolParameters,
	SKIP_THOUGHT_SIGNATURE_VALIDATOR,
} from "./google-shared.ts";
import { type PlanStrictToolsOptions, planStrictTools } from "./strict-tool-limits.ts";
import { canReplayGoogleThoughtSignature, transformMessages } from "./transform-messages.ts";

export type ModelStep = Exclude<Interactions.Step, { type: "user_input" | "function_result" | "system_input" }>;
type ProjectedFunctionResult = Interactions.FunctionResultStep & {
	result: (Interactions.Content | Interactions.Function)[] | string;
};

const TOOL_SEARCH_NAME = "tool_search";
const SYNTHETIC_TOOL_SEARCH_ID_PREFIX = "pi_tool_search_";

export function isModelStep(step: Interactions.Step): step is ModelStep {
	return step.type !== "user_input" && step.type !== "function_result" && step.type !== "system_input";
}

export function isSyntheticToolSearchCall(step: Interactions.FunctionCallStep): boolean {
	return step.name === TOOL_SEARCH_NAME && step.id.startsWith(SYNTHETIC_TOOL_SEARCH_ID_PREFIX);
}

function videoPart(block: Extract<ReturnType<typeof projectGoogleInput>, { type: "video" }>): Interactions.Content {
	const { resolution, processing, startSec, endSec, fps, layers } = block.options;
	return {
		type: "video",
		mime_type: block.mimeType,
		...(block.source ? { uri: block.source.uri } : { data: block.data }),
		...(Boolean(resolution) && { resolution }),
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
			: Boolean(processing) && { processing }),
	};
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
			if (text.length > 0) {
				projected.push({ type: "text", text });
			}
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
			projected.push(videoPart(block));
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
	if (model.provider !== "google-ai-ultra") {
		return blocks.length > 0 ? blocks : "";
	}
	const texts: string[] = [];
	const media: Interactions.Content[] = [];
	for (const block of blocks) {
		if (block.type === "text") {
			texts.push(block.text);
		} else {
			media.push(block);
		}
	}
	const text = texts.join("\n");
	return media.length > 0 ? [...(text.length > 0 ? [{ type: "text" as const, text }] : []), ...media] : text;
}

/** Project the request transcript using the system and step formats of the destination route. */
export function projectTranscript(
	model: Model<"google-interactions">,
	context: TranscriptContext,
	strictOptions: PlanStrictToolsOptions,
	handoff?: GoogleInteractionsHandoff,
): ReturnType<typeof projectSteps> {
	const midConvoSystem = supportsGoogleInteractionsMidConvoSystemMessages(model);
	const midConvoTools = supportsGoogleInteractionsMidConvoToolChanges(model);
	const project = (inlineTools: boolean) =>
		projectSteps(model, context, strictOptions, { midConvoSystem, inlineTools }, handoff);
	const projected = project(midConvoTools);
	return projected.needsFoldedTools ? project(false) : projected;
}

function prepareTranscript(
	context: TranscriptContext,
	strictOptions: PlanStrictToolsOptions,
	midConvoSystem: boolean,
	inlineTools: boolean,
) {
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
	return { transcript, initial, requestTools, strict, declareFunction };
}

function replayConversation(
	model: Model<"google-interactions">,
	transcript: TranscriptContext,
	handoff: GoogleInteractionsHandoff | undefined,
	sourceIndices: (number | undefined)[] | undefined,
) {
	// Reconstruct the original prefix before verifying it. A full replay may already have
	// discarded another model's signatures; switching back must not resurrect them.
	const replayModel = handoff ? { ...model, id: handoff.model } : model;
	let afterHandoff = false;
	const prepareReplay = (message: TranscriptContext["messages"][number]) => {
		if (message.role !== "assistant" || !message.googleInteractionsReplay) {
			return message;
		}
		// Compare before transformMessages normalizes portable blocks for the destination API.
		if ((afterHandoff || message.model === replayModel.id) && hasValidReplayMetadata(replayModel, message)) {
			if (handoff && message.responseId === handoff.id) {
				afterHandoff = true;
			}
			return message;
		}
		const { googleInteractionsReplay: _replay, ...portable } = message;
		// Signatures from native steps also appear on the portable blocks. Once the native
		// replay fails its provenance or edit check, do not replay those copies either.
		return {
			...portable,
			content: portable.content.flatMap<AssistantMessage["content"][number]>((block) => {
				if (block.type === "thinking") {
					return [];
				}
				if (block.type === "text") {
					return [{ type: "text", text: block.text }];
				}
				const { thoughtSignature: _signature, ...call } = block;
				return [call];
			}),
		};
	};
	const sourceMessages = withoutInitialSystemMessage(transcript.messages);
	const messages = transformMessages(
		sourceMessages.map(prepareReplay),
		replayModel,
		(id, _, source) =>
			source.googleInteractionsReplay || /^[a-zA-Z0-9_-]{1,64}$/.test(id) ? id : `call_${shortHash(id)}`,
		sourceIndices,
	);
	return { messages, replayModel, sourceMessages };
}

type PortableBlock = AssistantMessage["content"][number];
function projectAssistant(
	steps: Interactions.Step[],
	message: AssistantMessage,
	replayModel: Model<"google-interactions">,
	plan: boolean,
	needsSkipSignature: boolean,
): void {
	const replay = message.googleInteractionsReplay;
	// The quota route must group text and mark unsigned calls even when replaying its own output.
	if (!plan && replay) {
		steps.push(...replay.steps);
		return;
	}
	const canReplaySignature = canReplayGoogleThoughtSignature(message, replayModel);
	let firstCall = true;
	let signedThought = false;
	const appendText = (block: Extract<PortableBlock, { type: "text" }>) => {
		const signature =
			canReplaySignature && isValidThoughtSignature(block.textSignature) ? block.textSignature : undefined;
		if (signature !== undefined) {
			steps.push({ type: "thought", signature });
			signedThought = true;
		}
		// GenerateContent can end a tool call with an empty text part. Interactions rejects it.
		const text = sanitizeSurrogates(block.text);
		if (text.length === 0) {
			return;
		}
		const part: Interactions.TextContent = { type: "text", text };
		const previous = steps.at(-1);
		if (plan && previous?.type === "model_output" && previous.content) {
			previous.content.push(part);
		} else {
			steps.push({ type: "model_output", content: [part] });
		}
	};
	const appendThought = (block: Extract<PortableBlock, { type: "thinking" }>) => {
		const signature = plan || isValidThoughtSignature(block.thinkingSignature) ? block.thinkingSignature : undefined;
		const thinking = sanitizeSurrogates(block.thinking);
		const hasSummary = Boolean(plan ? thinking.trim() : thinking);
		if (Boolean(signature) || hasSummary) {
			signedThought ||= Boolean(signature);
			steps.push({
				type: "thought",
				signature,
				summary: hasSummary ? [{ type: "text", text: thinking }] : undefined,
			});
		}
	};
	const appendCall = (block: ToolCall) => {
		// Interactions accepts a GenerateContent tool-call signature in the
		// documented thought step immediately before the corresponding call.
		const signature =
			canReplaySignature && isValidThoughtSignature(block.thoughtSignature) ? block.thoughtSignature : undefined;
		if (signature !== undefined) {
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
			...(!plan && signature === undefined && firstCall && needsSkipSignature
				? { signature: SKIP_THOUGHT_SIGNATURE_VALIDATOR }
				: {}),
		};
		steps.push(call);
		firstCall = false;
	};
	for (const block of message.content) {
		if (block.type === "text") {
			appendText(block);
		} else if (block.type === "thinking") {
			if (canReplaySignature) {
				appendThought(block);
			}
		} else {
			appendCall(block);
		}
	}
}

function projectSteps(
	model: Model<"google-interactions">,
	context: TranscriptContext,
	strictOptions: PlanStrictToolsOptions,
	{ midConvoSystem, inlineTools }: { midConvoSystem: boolean; inlineTools: boolean },
	handoff?: GoogleInteractionsHandoff,
) {
	const plan = model.provider === "google-ai-ultra";
	const {
		transcript,
		initial,
		requestTools,
		strict,
		declareFunction: projectFunction,
	} = prepareTranscript(context, strictOptions, midConvoSystem, inlineTools);
	const declarationSources = new Map<unknown, Tool>();
	const declareFunction = (tool: Tool): Interactions.Function => {
		const declaration = projectFunction(tool);
		if (inlineTools) {
			declarationSources.set(declaration, tool);
		}
		return declaration;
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

	const sourceIndices: (number | undefined)[] | undefined = inlineTools ? [] : undefined;
	const { messages, replayModel, sourceMessages } = replayConversation(model, transcript, handoff, sourceIndices);
	const declarationPositions = new WeakMap<Interactions.Step, AssistantMessage>();
	let sourceCursor = 0;
	let precedingAssistant: AssistantMessage | undefined;
	const advanceSource = (end: number) => {
		while (sourceCursor < end) {
			const source = sourceMessages[sourceCursor++];
			if (source.role === "assistant") {
				precedingAssistant = source;
			}
		}
	};
	const needsSkipSignature = needsGoogleThoughtSignatureSkip(model);
	let hasAssistant = false;

	const replaceOpeningTools = (additions: Tool[]): void => {
		// Consecutive user inputs have no legal system_input between them. No model has
		// seen these definitions yet, so replace them in the opening update only.
		const first = steps.at(0);
		const opening: Interactions.SystemInputStep = first?.type === "system_input" ? first : { type: "system_input" };
		if (opening !== first) {
			steps.unshift(opening);
		}
		opening.added_tools ??= [];
		const updates = opening.added_tools;
		for (const tool of additions) {
			const index = updates.findIndex((item) => item.type === "function" && item.name === tool.name);
			if (index >= 0) {
				updates[index] = declareFunction(tool);
			} else {
				opening.removed_tools ??= [];
				opening.removed_tools.push({ type: "function", name: tool.name });
				updates.push(declareFunction(tool));
			}
			declaredTools.set(tool.name, tool);
		}
	};

	const attachSearchTools = (additions: Tool[], addedNames: Set<string>): void => {
		const declarations = additions.map((tool) => {
			searchLoadedTools.set(tool.name, tool);
			return declareFunction(tool);
		});
		if (searchResult) {
			const result = searchResult.result;
			let existing: Array<Interactions.Content | Interactions.Function> = [];
			if (typeof result !== "string") {
				existing = result;
			} else if (result.length > 0) {
				existing = [{ type: "text", text: result }];
			}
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
			const result: ProjectedFunctionResult = {
				type: "function_result",
				call_id: id,
				name: TOOL_SEARCH_NAME,
				result: declarations,
			};
			steps.push(call, result);
			// The synthetic search extends the original tool result. Flushing the update
			// after an omitted reply does not move those declarations past its usage receipt.
			const position = declarationPositions.get(lastToolResult);
			if (position) {
				declarationPositions.set(result, position);
			}
		}
	};

	const deferTools = (additions: Tool[], addedNames: Set<string>): void => {
		if (!hasAssistant && additions.every((tool) => declaredTools.has(tool.name))) {
			replaceOpeningTools(additions);
		} else if (clientSearch && (searchResult || lastToolResult)) {
			attachSearchTools(additions, addedNames);
		} else {
			needsFoldedTools = true;
		}
	};
	const mergeTools = (beforeCleanUser: boolean) => {
		let added: Interactions.Function[] = [];
		let removed: { type: "function"; name: string }[] | undefined;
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
				if (declaredTools.has(name)) {
					removed.push({ type: "function", name });
				}
			}
			for (const { name } of removed) {
				declaredTools.delete(name);
			}
			added = additions.map((tool) => {
				declaredTools.set(tool.name, tool);
				return declareFunction(tool);
			});
		} else if (additions.length > 0) {
			deferTools(additions, addedNames);
		}
		return { added, removed };
	};

	const recordRemovals = (removed: { name: string }[] | undefined, beforeCleanUser: boolean): void => {
		const removedWithoutWireChange = previousTools
			.filter((tool) => !desiredTools.has(tool.name) && removed?.some(({ name }) => name === tool.name) !== true)
			.map((tool) => tool.name);
		if (removedWithoutWireChange.length > 0) {
			pendingText.push(renderToolRemovalNotice(removedWithoutWireChange));
			searchResult = undefined;
		}
		for (const name of removedWithoutWireChange) {
			searchLoadedTools.delete(name);
		}
		if (beforeCleanUser) {
			searchLoadedTools.clear();
		}
		previousTools = [...desiredTools.values()];
	};

	const emitUpdates = (
		beforeCleanUser: boolean,
		added: Interactions.Function[],
		removed: { type: "function"; name: string }[] = [],
	) => {
		const text = pendingText.join("\n\n");
		pendingText.length = 0;
		const hasUpdates = added.length + removed.length > 0 || (midConvoSystem && text.length > 0);
		if (beforeCleanUser && hasUpdates) {
			const step: Interactions.SystemInputStep = {
				type: "system_input",
				...(text.length > 0 && { content: [{ type: "text", text }] }),
				...(added.length > 0 && { added_tools: added }),
				...(removed.length > 0 && { removed_tools: removed }),
			};
			steps.push(step);
			if (precedingAssistant && (added.length > 0 || removed.length > 0)) {
				declarationPositions.set(step, precedingAssistant);
			}
		} else if (text.length > 0) {
			steps.push({
				type: "user_input",
				content: [{ type: "text", text: `<system_update>\n${text}\n</system_update>` }],
			});
		}
	};
	const flushUpdates = (beforeCleanUser: boolean): void => {
		let added: Interactions.Function[] = [];
		let removed: { type: "function"; name: string }[] | undefined;
		if (toolStateDirty || (beforeCleanUser && hasDeferredToolChanges)) {
			({ added, removed } = mergeTools(beforeCleanUser));
			recordRemovals(removed, beforeCleanUser);
		}
		emitUpdates(beforeCleanUser, added, removed);
	};
	const updateSystem = (message: SystemMessage): void => {
		const { toolsRemoved = [], toolsAdded = [] } = message;
		if (inlineTools && (toolsRemoved.length > 0 || toolsAdded.length > 0)) {
			toolStateDirty = true;
			for (const { name } of toolsRemoved) {
				desiredTools.delete(name);
			}
			for (const tool of toolsAdded) {
				desiredTools.set(tool.name, tool);
			}
		}
		if (midConvoSystem) {
			const text = sanitizeSurrogates(renderSystemMessageUpdate(message));
			if (text.length > 0) {
				pendingText.push(text);
			}
		}
	};

	const appendMessage = (message: TranscriptContext["messages"][number]): void => {
		switch (message.role) {
			case "system": {
				updateSystem(message);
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
				if (clientSearch && precedingAssistant) {
					declarationPositions.set(lastToolResult, precedingAssistant);
				}
				if (message.toolName === TOOL_SEARCH_NAME && !message.isError) {
					searchResult = lastToolResult;
				}
				break;
			case "assistant": {
				flushUpdates(false);
				lastToolResult = undefined;
				searchResult = undefined;
				hasAssistant = true;
				projectAssistant(steps, message, replayModel, plan, needsSkipSignature);
				break;
			}
		}
	};
	for (let index = 0; index < messages.length; index++) {
		const source = sourceIndices?.[index];
		if (source !== undefined) {
			// The request skips empty attempts, but their measured receipts still delimit the budget.
			advanceSource(source);
		}
		appendMessage(messages[index]);
		if (source !== undefined) {
			advanceSource(source + 1);
		}
	}
	if (sourceIndices) {
		advanceSource(sourceMessages.length);
	}
	flushUpdates(false);

	const budgetMessages = (): readonly Message[] => {
		if (!inlineTools) {
			return budgetTranscript(transcript, "none");
		}
		const placements = new Map<AssistantMessage | undefined, SystemMessage[]>();
		const appendDeclarations = (
			step: Interactions.Step,
			addedTools: readonly unknown[] | undefined,
			removedTools?: readonly Interactions.Tool[],
		) => {
			const toolsAdded = addedTools?.flatMap((declaration) => {
				const source = declarationSources.get(declaration);
				return source ? [source] : [];
			});
			const toolsRemoved = removedTools?.flatMap((declaration) =>
				declaration.type === "function" && declaration.name !== undefined ? [{ name: declaration.name }] : [],
			);
			if ((toolsAdded?.length ?? 0) > 0 || (toolsRemoved?.length ?? 0) > 0) {
				const assistant = declarationPositions.get(step);
				const placement = placements.get(assistant) ?? [];
				placement.push({
					role: "system",
					content: "",
					timestamp: assistant?.timestamp ?? 0,
					toolsAdded,
					toolsRemoved,
				});
				placements.set(assistant, placement);
			}
		};
		// Budget only the declarations that survived placement, coalescing, and opening-step replacement.
		for (const step of steps) {
			if (step.type === "system_input") {
				appendDeclarations(step, step.added_tools, step.removed_tools);
			} else if (step.type === "function_result" && Array.isArray(step.result)) {
				appendDeclarations(step, step.result);
			}
		}
		const opening = placements.get(undefined) ?? [];
		const budget: Message[] = [];
		if (transcript.messages[0]?.role !== "system") {
			budget.push(...opening);
		}
		for (const [index, message] of transcript.messages.entries()) {
			if (message.role === "system") {
				const { toolsAdded: _added, toolsRemoved: _removed, ...system } = message;
				if (index === 0) {
					budget.push({ ...system, toolsAdded: requestTools }, ...opening);
				} else {
					budget.push(system);
				}
			} else {
				budget.push(message);
				if (message.role === "assistant") {
					budget.push(...(placements.get(message) ?? []));
				}
			}
		}
		return budget;
	};
	return {
		steps,
		budgetMessages,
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
