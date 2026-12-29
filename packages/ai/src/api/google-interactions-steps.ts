import type { Interactions } from "@google/genai";
import type { AssistantMessage, TextContent, ToolCall } from "../types.ts";
import type { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { shortHash } from "../utils/hash.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import { isModelStep, type ModelStep } from "./google-interactions-projection.ts";
import type { GoogleInteractionsThreadAnchor } from "./google-interactions-thread.ts";

export { isModelStep, isSyntheticToolSearchCall, projectTranscript } from "./google-interactions-projection.ts";

export interface GoogleInteractionsReplay {
	/** Verify Pi has not edited the portable content before reusing signed steps. */
	contentHash: string;
	steps: ModelStep[];
	/** Prefix anchor persisted on completed turns so restarted/resumed sessions can continue via previous_interaction_id. */
	thread?: GoogleInteractionsThreadAnchor;
}

export function replayMetadata(output: AssistantMessage, steps: ModelStep[]): GoogleInteractionsReplay | undefined {
	if (output.content.some((block) => block.type === "toolCall" && block.argumentsError !== undefined)) {
		return undefined;
	}
	return {
		contentHash: shortHash(JSON.stringify(output.content)),
		steps,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function valuesEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) {
		return true;
	}
	if (Array.isArray(left) || Array.isArray(right)) {
		return Array.isArray(left) && Array.isArray(right) && arraysEqual(left, right);
	}
	return isRecord(left) && isRecord(right) && recordsEqual(left, right);
}

function arraysEqual(left: unknown[], right: unknown[]): boolean {
	if (left.length !== right.length) {
		return false;
	}
	for (let i = 0; i < left.length; i++) {
		if (!valuesEqual(left[i], right[i])) {
			return false;
		}
	}
	return true;
}
function recordsEqual(leftRecord: Record<string, unknown>, rightRecord: Record<string, unknown>): boolean {
	let definedLeftCount = 0;
	for (const key of Object.keys(leftRecord)) {
		const value = leftRecord[key];
		if (value === undefined) {
			continue;
		}
		definedLeftCount++;
		if (!Object.hasOwn(rightRecord, key) || !valuesEqual(value, rightRecord[key])) {
			return false;
		}
	}
	let definedRightCount = 0;
	for (const key of Object.keys(rightRecord)) {
		if (rightRecord[key] !== undefined) {
			definedRightCount++;
		}
	}
	return definedLeftCount === definedRightCount;
}

type OpenBlock =
	| { type: "text"; index: number; block: TextContent }
	| { type: "thinking"; index: number; block: Extract<AssistantMessage["content"][number], { type: "thinking" }> }
	| { type: "toolCall"; index: number; block: ToolCall };

type SignedModelStep =
	| Exclude<ModelStep, { type: "function_call" }>
	| (Interactions.FunctionCallStep & { signature?: string });

interface OpenStep {
	step: SignedModelStep;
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
	if (!parts || parts.length < 2) {
		return parts;
	}
	const runs: Interactions.Content[] = [];
	for (const part of parts) {
		appendContent(runs, part);
	}
	return runs;
}

/** Return only a verified trailing text suffix; undefined means a different step. */
function missingText(
	streamed: Interactions.Content[] | undefined,
	stored: Interactions.Content[] | undefined,
): string | undefined {
	const prefix = textRuns(streamed);
	const complete = textRuns(stored);
	if (valuesEqual(prefix, complete)) {
		return "";
	}
	if (!complete) {
		return undefined;
	}
	const last = complete.at(-1);
	if (last?.type !== "text") {
		return undefined;
	}
	return textSuffix(prefix, complete, last);
}

function textSuffix(
	prefix: Interactions.Content[] | undefined,
	complete: Interactions.Content[],
	last: Interactions.TextContent,
): string | undefined {
	const partial = prefix?.at(-1);
	if (!partial) {
		return complete.length === 1 ? last.text : undefined;
	}
	if (partial.type !== "text" || !last.text.startsWith(partial.text)) {
		return undefined;
	}
	if (
		!valuesEqual({ ...partial, text: last.text }, last) ||
		!valuesEqual(prefix?.slice(0, -1), complete.slice(0, -1))
	) {
		return undefined;
	}
	return last.text.slice(partial.text.length);
}
function hasArgumentError(error: string | undefined): boolean {
	return error !== undefined && error !== "";
}

function emptyArguments(value: unknown): boolean {
	return !isRecord(value) || Object.keys(value).length === 0;
}

type StepDelta = Interactions.StepDelta["delta"];

function initialArguments(value: unknown): value is ToolCall["arguments"] {
	return isRecord(value);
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
		if (!isModelStep(step)) {
			return;
		}
		const entry: OpenStep = { step, blocks: [] };
		this.steps.set(index, entry);
		if (step.type === "model_output") {
			this.startModelOutput(entry, step.content);
		} else if (step.type === "thought") {
			this.startThought(entry, step);
		} else if (step.type === "function_call") {
			const initialArgs = initialArguments(step.arguments) ? step.arguments : {};
			const block: ToolCall = { type: "toolCall", id: step.id, name: step.name, arguments: initialArgs };
			if ("signature" in step && typeof step.signature === "string") {
				block.thoughtSignature = step.signature;
			}
			const contentIndex = this.output.content.push(block) - 1;
			entry.blocks.push({ type: "toolCall", index: contentIndex, block });
			this.events.push({ type: "toolcall_start", contentIndex, partial: this.output });
		}
	}

	private startThought(entry: OpenStep, step: Extract<ModelStep, { type: "thought" }>): void {
		const block = this.startThinking(entry);
		block.block.thinkingSignature = step.signature;
		for (const content of step.summary ?? []) {
			if (content.type === "text") {
				this.appendThinking(block, content.text);
			}
		}
	}
	private startModelOutput(entry: OpenStep, parts: Interactions.Content[] | undefined): void {
		for (const content of parts ?? []) {
			if (content.type === "text") {
				this.appendText(this.startText(entry), content.text);
			}
		}
	}

	delta(index: number, delta: Interactions.StepDelta["delta"]): void {
		const entry = this.steps.get(index);
		if (!entry) {
			return;
		}
		const { step } = entry;
		const block = entry.blocks.at(-1);
		if (delta.type === "text" && step.type === "model_output") {
			step.content ??= [];
			appendContent(step.content, delta);
			this.appendText(block?.type === "text" ? block : this.startText(entry), delta.text);
		} else if (delta.type === "thought_summary") {
			this.updateSummary(entry, delta);
		} else if (delta.type === "thought_signature") {
			this.updateSignature(entry, delta.signature);
		} else if (delta.type === "arguments_delta") {
			this.updateArguments(entry, delta.arguments);
		} else {
			this.updateNativeStep(entry, delta);
		}
	}

	private updateSummary(entry: OpenStep, delta: Extract<StepDelta, { type: "thought_summary" }>): void {
		const { step } = entry;
		const block = entry.blocks.at(-1);
		if (step.type !== "thought" || block?.type !== "thinking" || !delta.content) {
			return;
		}
		const content = delta.content;
		if (content.type !== "text" && content.type !== "image") {
			return;
		}
		step.summary ??= [];
		appendContent(step.summary, content);
		if (content.type === "text") {
			this.appendThinking(block, content.text);
		}
	}

	private updateSignature(
		entry: OpenStep,
		signature: Extract<StepDelta, { type: "thought_signature" }>["signature"],
	): void {
		const { step } = entry;
		const block = entry.blocks.at(-1);
		if (step.type === "thought" && block?.type === "thinking") {
			step.signature = signature;
			block.block.thinkingSignature = signature;
		} else if (step.type === "function_call" && block?.type === "toolCall") {
			step.signature = signature;
			block.block.thoughtSignature = signature;
		}
	}

	private updateArguments(entry: OpenStep, fragment: string | undefined): void {
		const { step } = entry;
		const block = entry.blocks.at(-1);
		if (
			step.type !== "function_call" ||
			block?.type !== "toolCall" ||
			typeof fragment !== "string" ||
			fragment.length === 0
		) {
			return;
		}
		const args = entry.arguments ?? new ToolCallArgumentsStream();
		if (!entry.arguments) {
			entry.arguments = args;
		}
		block.block.arguments = args.append(fragment);
		this.events.push({
			type: "toolcall_delta",
			contentIndex: block.index,
			delta: fragment,
			partial: this.output,
		});
	}

	private updateNativeStep(entry: OpenStep, delta: StepDelta): void {
		const { step } = entry;
		if (delta.type === "processing_call" || delta.type === "processing_result") {
			if (step.type === delta.type && delta.signature !== undefined) {
				step.signature = delta.signature;
			}
		} else {
			this.updateSearchStep(entry, delta);
		}
	}
	private updateSearchStep(entry: OpenStep, delta: StepDelta): void {
		const { step } = entry;
		if (delta.type === "tool_search_call") {
			if (step.type === "tool_search_call") {
				if (delta.arguments !== undefined) {
					step.arguments = delta.arguments;
				}
				if (delta.signature !== undefined) {
					step.signature = delta.signature;
				}
			}
		} else if (delta.type === "tool_search_result") {
			if (step.type === "tool_search_result") {
				if (delta.result !== undefined) {
					step.result ??= [];
					step.result.push(...delta.result);
				}
				if (delta.signature !== undefined) {
					step.signature = delta.signature;
				}
			}
		}
	}

	stop(index: number): void {
		const entry = this.steps.get(index);
		if (!entry) {
			return;
		}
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
						const { arguments: parsedArgs, argumentsError } = entry.arguments.finish();
						block.arguments = parsedArgs;
						if (argumentsError !== undefined) {
							block.argumentsError = argumentsError;
						} else {
							delete block.argumentsError;
						}
						entry.step.arguments = parsedArgs;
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
			for (const [index, step] of finalSteps.entries()) {
				this.start(index, step);
			}
		}
		const streamed: ModelStep[] = [];
		for (const [index, entry] of [...this.steps].sort(([left], [right]) => left - right)) {
			this.stop(index);
			streamed.push(entry.step);
		}
		return finalSteps && finalSteps.length > 0 ? finalSteps : streamed;
	}

	/** A new foreground hop must not commit an unfinished call from the disconnected hop. */
	hasOpenToolCall(): boolean {
		for (const entry of this.steps.values()) {
			if (entry.step.type === "function_call" && entry.blocks.length > 0) {
				return true;
			}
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
			const stored = current.at(i);
			if (!stored || !this.completeStep(index, entry, stored)) {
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

	private completeStep(index: number, entry: OpenStep, stored: ModelStep): boolean {
		const { step } = entry;
		if (step.type === "model_output" && stored.type === "model_output") {
			return this.completeText(entry, step, stored) || valuesEqual(step, stored);
		}
		if (step.type === "thought" && stored.type === "thought") {
			return this.completeThinking(entry, step, stored) || valuesEqual(step, stored);
		}
		if (stored.type === "function_call" && entry.blocks.at(-1)?.type === "toolCall") {
			this.completeCall(index, entry, stored);
		}
		return valuesEqual(step, stored);
	}

	private completeText(
		entry: OpenStep,
		step: Extract<ModelStep, { type: "model_output" }>,
		stored: Extract<ModelStep, { type: "model_output" }>,
	): boolean {
		if (!valuesEqual({ ...step, content: stored.content }, stored)) {
			return false;
		}
		const block = entry.blocks.at(-1);
		const suffix = missingText(step.content, stored.content);
		if (suffix === undefined) {
			return false;
		}
		if (suffix === "") {
			return true;
		}
		if (block?.type === "text") {
			this.appendText(block, suffix);
		} else if ((step.content?.length ?? 0) > 0) {
			return false;
		} else {
			this.appendText(this.startText(entry), suffix);
		}
		return true;
	}

	private completeThinking(
		entry: OpenStep,
		step: Extract<ModelStep, { type: "thought" }>,
		stored: Extract<ModelStep, { type: "thought" }>,
	): boolean {
		const last = entry.blocks.at(-1);
		const block = last?.type === "thinking" ? last : undefined;
		const signature = step.signature ?? (block ? stored.signature : undefined);
		const suffix = missingText(step.summary, stored.summary);
		if (
			suffix !== undefined &&
			(suffix === "" || block !== undefined) &&
			valuesEqual({ ...step, signature, summary: stored.summary }, stored)
		) {
			if (block) {
				this.appendThinking(block, suffix);
				block.block.thinkingSignature = signature;
			}
			return true;
		}
		return false;
	}

	private completeCall(index: number, entry: OpenStep, stored: Extract<ModelStep, { type: "function_call" }>): void {
		const { step } = entry;
		if (step.type !== "function_call" || !valuesEqual({ ...step, arguments: stored.arguments }, stored)) {
			return;
		}
		const parsed = entry.arguments?.finish();
		if (parsed && !hasArgumentError(parsed.argumentsError)) {
			step.arguments = parsed.arguments;
		} else if (entry.arguments || emptyArguments(step.arguments)) {
			this.appendStoredArguments(index, entry.arguments?.text ?? "", stored.arguments);
			step.arguments = stored.arguments;
		}
	}
	private appendStoredArguments(
		index: number,
		prefix: string,
		args: Interactions.FunctionCallStep["arguments"],
	): void {
		// Append only the missing bytes of the same argument stream, before publishing toolcall_end.
		const encoded = JSON.stringify(args);
		if (!encoded.startsWith(prefix)) {
			throw new Error("Stored Google tool arguments do not match the stream");
		}
		this.delta(index, { type: "arguments_delta", arguments: encoded.slice(prefix.length) });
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

	private appendText(active: Extract<OpenBlock, { type: "text" }>, delta: string): void {
		const { block, index } = active;
		if (delta.length === 0) {
			return;
		}
		block.text += delta;
		this.events.push({ type: "text_delta", contentIndex: index, delta, partial: this.output });
	}

	private appendThinking(active: Extract<OpenBlock, { type: "thinking" }>, delta: string): void {
		const { block, index } = active;
		if (delta.length === 0) {
			return;
		}
		block.thinking += delta;
		this.events.push({ type: "thinking_delta", contentIndex: index, delta, partial: this.output });
	}
}
