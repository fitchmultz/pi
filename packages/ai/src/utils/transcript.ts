import type { Context, Message, SystemMessage, Tool, ToolReference, TranscriptContext } from "../types.ts";
import { projectUserMessage } from "./message-origin.ts";
import { contentText, getSystemMessageText, renderSystemMessageUpdate } from "./text.ts";

export type { TranscriptContext } from "../types.ts";

/**
 * Build the leading system message for a prompt and tool set. Returns undefined when
 * both are empty, so an empty transcript stays empty.
 */
export function createInitialSystemMessage(
	systemPrompt: string | undefined,
	tools: Tool[] | undefined,
): SystemMessage | undefined {
	const hasSystemPrompt = systemPrompt !== undefined && systemPrompt.length > 0;
	const hasTools = tools !== undefined && tools.length > 0;
	if (!hasSystemPrompt && !hasTools) return undefined;
	return {
		role: "system",
		content: systemPrompt ?? "",
		...(hasTools ? { toolsAdded: tools } : {}),
		timestamp: 0,
	};
}

/**
 * Fold `Context.systemPrompt` and `Context.tools` into a leading system message
 * and project user origin as model-only attribution.
 * This is the only entry point that produces a {@link TranscriptContext}; every
 * provider-facing function expects the result.
 */
export function normalizeContext(context: Context): TranscriptContext {
	const initialMessage = createInitialSystemMessage(context.systemPrompt, context.tools);
	let messages = initialMessage ? [initialMessage, ...context.messages] : context.messages;
	if (messages.some((message) => message.role === "user" && message.origin !== undefined)) {
		messages = messages.map((message) => (message.role === "user" ? projectUserMessage(message) : message));
	}
	return { messages: resolveSectionAdditions(messages) } as TranscriptContext;
}

/**
 * Locate whole bullet insertions, or verify saved offsets by comparing the unchanged runs
 * between them. A saved update never needs to rediscover or split the old list.
 */
export function getAddedBulletOffsets(before: string, after: string, saved?: number[]): number[] | undefined {
	const added = saved ?? [];
	let old = 0;
	let start = 0;
	let count = 0;
	while (start < after.length) {
		if (saved) {
			const next = saved[count];
			if (next === undefined) break;
			if (next < start || !before.startsWith(after.slice(start, next), old)) return undefined;
			old += next - start;
			start = next;
		}
		const end = after.indexOf("\n", start);
		if (end === -1) break;
		if (!saved && before.startsWith(after.slice(start, end + 1), old)) {
			old += end + 1 - start;
		} else {
			if ((start > 0 && after[start - 1] !== "\n") || !after.startsWith("- ", start)) return undefined;
			if (!saved) added.push(start);
			count++;
		}
		start = end + 1;
	}
	return count > 0 && count === added.length && before.slice(old) === after.slice(start) ? added : undefined;
}

/**
 * A context transform or provider summary can drop the base of a saved addition. Verify
 * the recorded insertions against the actual request, never infer new ones from history.
 */
function resolveSectionAdditions(messages: Message[]): Message[] {
	if (!messages.some((message) => message.role === "system" && message.sectionAdditions)) return messages;
	const previous = new Map<string, string | null>();
	let resolved: Message[] | undefined;
	for (const [index, message] of messages.entries()) {
		if (message.role !== "system") continue;
		if (message.sectionAdditions) {
			const additions = Object.entries(message.sectionAdditions);
			const valid = additions.filter(([name, added]) => {
				const base = previous.get(name);
				const value = message.sections?.[name];
				return base && value && getAddedBulletOffsets(base, value, added);
			});
			if (valid.length !== additions.length) {
				const { sectionAdditions: _stale, ...full } = message;
				resolved ??= messages.slice();
				resolved[index] = valid.length ? { ...full, sectionAdditions: Object.fromEntries(valid) } : full;
			}
		}
		for (const [name, value] of Object.entries(message.sections ?? {})) previous.set(name, value);
	}
	return resolved ?? messages;
}

/**
 * Any message list. The replay helpers only read entries whose role is `"system"`, so
 * agent transcripts that carry custom message roles can be passed without filtering.
 */
export type TranscriptMessages = readonly { role: string }[];

function isSystemMessage(message: { role: string }): message is SystemMessage {
	return message.role === "system";
}

/** Return the leading system message, if the transcript starts with one. */
export function getInitialSystemMessage(messages: TranscriptMessages): SystemMessage | undefined {
	const first = messages[0];
	return first && isSystemMessage(first) ? first : undefined;
}

/** Drop the leading system message for APIs that carry the prompt outside the message list. */
export function withoutInitialSystemMessage(messages: Message[]): Message[] {
	return getInitialSystemMessage(messages) ? messages.slice(1) : messages;
}

/** Resolve the tools available after applying every transcript delta in order. */
export function getCurrentTools(messages: TranscriptMessages): Tool[] {
	const tools = new Map<string, Tool>();
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		applyTranscriptToolDelta(tools, message);
	}
	return [...tools.values()];
}

/** Apply a system message's declaration delta, retaining tool order across redefinitions. */
export function applyTranscriptToolDelta(tools: Map<string, Tool>, message: SystemMessage): void {
	for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
	for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
}

/**
 * Replay every system message into one leading system message holding the current
 * prompt and tools. Later `content` is appended to the base prompt, `sections` are
 * patched by name, and tools are resolved with {@link getCurrentTools}.
 */
export function getCurrentSystemMessage(messages: TranscriptMessages): SystemMessage | undefined {
	const content: string[] = [];
	const sections = new Map<string, string>();
	let timestamp: number | undefined;
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		timestamp ??= message.timestamp;
		const text = contentText(message.content);
		if (text.length > 0) content.push(text);
		for (const [name, value] of Object.entries(message.sections ?? {})) {
			if (value === null) sections.delete(name);
			else sections.set(name, value);
		}
	}
	const tools = getCurrentTools(messages);
	if (timestamp === undefined && tools.length === 0) return undefined;
	const hostedPersistentModels = getInitialSystemMessage(messages)?.hostedPersistentModels;
	return {
		role: "system",
		content: content.join("\n\n"),
		...(hostedPersistentModels ? { hostedPersistentModels } : {}),
		...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
		...(tools.length > 0 ? { toolsAdded: tools } : {}),
		timestamp: timestamp ?? 0,
	};
}

/** Render the current system prompt text after replaying every system message. */
export function getCurrentSystemPrompt(messages: TranscriptMessages): string {
	const message = getCurrentSystemMessage(messages);
	return message ? getSystemMessageText(message) : "";
}

/**
 * Rebuild the transcript for APIs without mid-conversation system messages: the replayed
 * system message leads, and every later system message is dropped.
 */
export function collapseSystemMessages(context: TranscriptContext): TranscriptContext {
	const head = getCurrentSystemMessage(context.messages);
	const messages = context.messages.filter((message) => message.role !== "system");
	return { messages: head ? [head, ...messages] : messages } as TranscriptContext;
}

/**
 * Number of system messages before the first message of another role. No conversation separates
 * them, so the ones after the first restate what changed before the conversation begins. A
 * compacted session starts this way: its first system message keeps the session's first tool
 * list, and the next one names the tools that differ from it.
 */
export function countLeadingSystemMessages(messages: TranscriptMessages): number {
	const conversationStart = messages.findIndex((message) => !isSystemMessage(message));
	return conversationStart === -1 ? messages.length : conversationStart;
}

function foldedLeadingSystemMessages(messages: TranscriptMessages): SystemMessage[] | undefined {
	const leading = messages.slice(0, countLeadingSystemMessages(messages)).filter(isSystemMessage);
	const changesTools = (message: SystemMessage): boolean =>
		message.toolsAdded !== undefined || message.toolsRemoved !== undefined;
	if (!leading.slice(1).some(changesTools)) return undefined;
	const tools = getCurrentTools(leading);
	return leading.map((message, index) => {
		if (index > 0 && !changesTools(message)) return message;
		const { toolsAdded: _added, toolsRemoved: _removed, ...prompt } = message;
		return index === 0 && tools.length > 0 ? { ...prompt, toolsAdded: tools } : prompt;
	});
}

/** Fold tool changes before the first turn, preserving message positions for host estimates. */
export function foldLeadingToolDeclarations<T extends { role: string }>(
	messages: readonly T[],
): readonly (T | SystemMessage)[] {
	const leading = foldedLeadingSystemMessages(messages);
	return leading ? [...leading, ...messages.slice(leading.length)] : messages;
}

function foldLeadingToolChanges(context: TranscriptContext): TranscriptContext {
	const folded = foldedLeadingSystemMessages(context.messages);
	if (!folded) return context;
	// A message that only changed tools has nothing left to send.
	const messages = folded.filter(
		(message, index) =>
			index === 0 || message === context.messages[index] || renderSystemMessageUpdate(message).length > 0,
	);
	return { ...context, messages: [...messages, ...context.messages.slice(folded.length)] };
}

/**
 * Keep system messages in place when the model accepts them inside the conversation; otherwise
 * collapse them. Tool changes of the leading system messages become part of the first tool list
 * either way.
 */
export function resolveTranscript(
	context: TranscriptContext,
	supportsMidConvoSystemMessages: boolean | undefined,
): TranscriptContext {
	return supportsMidConvoSystemMessages ? foldLeadingToolChanges(context) : collapseSystemMessages(context);
}

/** Strip executable and display-only fields from a tool before transcript comparison or persistence. */
export function toToolDeclaration(tool: Tool): Tool {
	return {
		name: tool.name,
		description: tool.description,
		parameters: JSON.parse(JSON.stringify(tool.parameters)) as Tool["parameters"],
		...(tool.constrainedSampling === undefined ? {} : { constrainedSampling: tool.constrainedSampling }),
	};
}

// TypeBox and pi-schema produce ordinary objects. Defer custom serializers and boxed
// values to JSON itself: a toJSON method must run only once, even on a changed tool.
function needsSnapshot(value: unknown): boolean {
	if (value !== null && typeof value === "object") {
		const prototype = Object.getPrototypeOf(value);
		return (
			(prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) ||
			typeof (value as { toJSON?: unknown }).toJSON === "function"
		);
	}
	return (
		typeof value === "bigint" ||
		typeof value === "function" ||
		typeof value === "symbol" ||
		(typeof value === "number" && !Number.isFinite(value))
	);
}

/** Undefined means a schema needs native JSON conversion before comparison. */
function jsonEqual(left: unknown, right: unknown, schema = false): boolean | undefined {
	if (schema && (needsSnapshot(left) || needsSnapshot(right))) return undefined;
	if (left === right) return true;
	if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) return false;
	if (Array.isArray(left)) {
		if (!Array.isArray(right) || left.length !== right.length) return false;
		for (let i = 0; i < left.length; i++) {
			const a = left[i];
			const b = right[i];
			const equal = jsonEqual(schema ? (a ?? null) : a, schema ? (b ?? null) : b, schema);
			if (equal !== true) return equal;
		}
		return true;
	}
	if (Array.isArray(right)) return false;
	const a = left as Record<string, unknown>;
	const b = right as Record<string, unknown>;
	let matched = 0;
	for (const key of Object.keys(a)) {
		const present = Object.prototype.propertyIsEnumerable.call(b, key);
		if (present) matched++;
		else if (!schema) return false;
		const equal = jsonEqual(a[key], present ? b[key] : undefined, schema);
		if (equal !== true) return equal;
	}
	const keys = Object.keys(b);
	if (matched === keys.length) return true;
	if (!schema) return false;
	for (const key of keys) {
		if (Object.prototype.propertyIsEnumerable.call(a, key)) continue;
		const equal = jsonEqual(undefined, b[key], true);
		if (equal !== true) return equal;
	}
	return true;
}

/** Compare the interfaces visible to the model, ignoring executable fields and schema key order. */
export function declarationsEqual(left: Tool, right: Tool): boolean {
	return compareDeclarations(left, right);
}

function compareDeclarations(left: Tool, right: Tool, added?: Tool[]): boolean {
	const same =
		left.name === right.name &&
		left.description === right.description &&
		jsonEqual(left.constrainedSampling, right.constrainedSampling) === true &&
		jsonEqual(left.parameters, right.parameters, true);
	if (same === true) return true;
	if (same === undefined) {
		const previous = toToolDeclaration(left);
		const current = toToolDeclaration(right);
		if (jsonEqual(previous, current) === true) return true;
		added?.push(current);
	} else {
		added?.push(toToolDeclaration(right));
	}
	return false;
}

export interface ToolStateChanges {
	toolsAdded: Tool[];
	toolsRemoved: ToolReference[];
}

/** Compare two complete tool states. A same-name addition replaces its definition in place. */
export function getToolStateChanges(previous: readonly Tool[], current: readonly Tool[]): ToolStateChanges {
	// Compare against the last previous definition; preserve order and duplicates in both arrays.
	const previousTools = new Map<string, Tool>();
	for (const tool of previous) previousTools.set(tool.name, tool);
	const currentNames = new Set<string>();
	const toolsAdded: Tool[] = [];
	for (const tool of current) {
		currentNames.add(tool.name);
		const before = previousTools.get(tool.name);
		if (before) compareDeclarations(before, tool, toolsAdded);
		else toolsAdded.push(toToolDeclaration(tool));
	}
	const toolsRemoved: ToolReference[] = [];
	for (const { name } of previous) {
		if (!currentNames.has(name)) toolsRemoved.push({ name });
	}
	return { toolsAdded, toolsRemoved };
}

/**
 * The tool changes that, replayed after a message declaring `base`, give exactly `current`: the
 * same definitions in the same order. {@link getToolStateChanges} compares two tool sets and
 * ignores order. This follows the order {@link getCurrentTools} keeps, so that a transcript can
 * be cut down to its leading tool list and one update without changing what its replay gives:
 * a base tool stays in place until it is removed, and every other tool follows in the order
 * of `current`. Tool names are unique within `base` and within `current`.
 */
export function getNetToolChanges(base: readonly Tool[], current: readonly Tool[]): ToolStateChanges {
	const baseTools = new Map(base.map((tool, index) => [tool.name, { tool, index }]));
	// The current tools that still stand in their base position: the longest run from the start
	// that follows the base order. A base tool further back was removed and added again.
	const inPlace = new Set<string>();
	// A new definition added under a name that stays in place replaces the old one there.
	const redefinedInPlace: Tool[] = [];
	let lastBaseIndex = -1;
	for (const tool of current) {
		const baseTool = baseTools.get(tool.name);
		if (baseTool === undefined || baseTool.index < lastBaseIndex) break;
		lastBaseIndex = baseTool.index;
		inPlace.add(tool.name);
		if (!declarationsEqual(baseTool.tool, tool)) redefinedInPlace.push(tool);
	}
	return {
		toolsAdded: [...redefinedInPlace, ...current.slice(inPlace.size)],
		toolsRemoved: base.filter((tool) => !inPlace.has(tool.name)).map((tool) => ({ name: tool.name })),
	};
}

/** Every definition referenced by transcript tool state, in first-declaration order. */
export function getDeclaredTools(messages: TranscriptMessages): Tool[] {
	const definitions = new Map<string, Tool>();
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		for (const tool of message.toolsAdded ?? []) definitions.set(tool.name, tool);
	}
	return [...definitions.values()];
}

/**
 * Whether a tool name was declared twice with different definitions. A transport that can
 * only reference previously declared tools by name cannot replay such a history.
 *
 * @deprecated No built-in transport needs this anymore: Anthropic expresses redefinitions with
 * inline `tool_definition` blocks. Kept for API compatibility and will be removed in a future release.
 */
export function hasToolRedefinitions(messages: TranscriptMessages): boolean {
	const declared = new Map<string, Tool>();
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		for (const tool of message.toolsAdded ?? []) {
			const previous = declared.get(tool.name);
			if (previous !== undefined && !declarationsEqual(previous, tool)) return true;
			declared.set(tool.name, tool);
		}
	}
	return false;
}

/** Whether tool history contains a removal or same-name redeclaration that an addition-only transport cannot replay. */
export function hasNonAdditiveToolChanges(messages: TranscriptMessages): boolean {
	return findLastNonAdditiveToolChange(messages.filter(isSystemMessage)) >= 0;
}

/** Index of the last system message with a removal or same-name redeclaration, or -1. */
function findLastNonAdditiveToolChange(systemMessages: readonly SystemMessage[]): number {
	// A name declared before counts as a redeclaration even after its removal: Kimi K3 ignores a
	// removed tool that a later tool message declares again (verified October 2026).
	const declared = new Set<string>();
	let last = -1;
	for (let index = 0; index < systemMessages.length; index++) {
		const message = systemMessages[index];
		if ((message.toolsRemoved?.length ?? 0) > 0) last = index;
		for (const tool of message.toolsAdded ?? []) {
			if (declared.has(tool.name)) last = index;
			declared.add(tool.name);
		}
	}
	return last;
}

/**
 * How a transport can express tool changes after the first request.
 *
 * - `"none"`: only the top-level tool list exists; it always holds the current tools.
 * - `"additions"`: tools can be added at a later message, but not removed or redefined.
 * - `"changes"`: every tool, including the initial ones, is declared in place, and a later
 *   declaration under the same name replaces the earlier one. Removals are not expressible on
 *   the wire, so the transport announces them as text and the removed tools stay declared.
 */
export type TranscriptToolSupport = "none" | "additions" | "changes";

export interface TranscriptTools {
	/** Tools sent in the top-level request field. */
	requestTools: Tool[];
	/**
	 * Number of leading system messages whose tool changes `requestTools` already holds. Every
	 * later system message carries its own tool changes in place.
	 */
	foldedSystemMessages: number;
}

/**
 * Split tool declarations between the top-level request field and in-place changes.
 *
 * With `"changes"`, the top-level list stays empty and every system message, including the
 * leading one, declares its tools in place: an in-place declaration can replace an earlier
 * in-place one, but not a top-level one. With `"additions"`, a removal or redefinition cannot be
 * expressed in place, so the top-level list becomes the tool state after the last such change;
 * later additions stay anchored, and the cached prefix is invalidated once per removal instead
 * of on every later addition. With `"none"`, the top-level list is the current tool set.
 */
export function resolveTranscriptTools(messages: TranscriptMessages, support: TranscriptToolSupport): TranscriptTools {
	const systemMessages = messages.filter(isSystemMessage);
	if (support === "none") {
		return { requestTools: getCurrentTools(systemMessages), foldedSystemMessages: systemMessages.length };
	}
	if (support === "changes") return { requestTools: [], foldedSystemMessages: 0 };
	const folded = Math.max(
		getInitialSystemMessage(messages) ? 1 : 0,
		findLastNonAdditiveToolChange(systemMessages) + 1,
	);
	return { requestTools: getCurrentTools(systemMessages.slice(0, folded)), foldedSystemMessages: folded };
}
