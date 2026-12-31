import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { hasValidContextUsagePrefix, withoutContextUsageAnchor } from "@earendil-works/pi-ai/utils/estimate";

// A shallow message copy still carries the same measurement. Do not infer a
// binding when a provider shares one usage object between different requests.
const hiddenByReceipt = new WeakMap<Usage, readonly string[] | null>();

export function bindToolVisibility(message: AssistantMessage, hidden: readonly string[]): void {
	const previous = hiddenByReceipt.get(message.usage);
	if (previous === undefined) {
		hiddenByReceipt.set(message.usage, hidden);
	} else if (
		previous &&
		previous !== hidden &&
		(previous.length !== hidden.length || previous.some((name) => !hidden.includes(name)))
	) {
		hiddenByReceipt.set(message.usage, null);
	}
}

/** Retain the source measurement's visibility when isolating a transcript for extension handlers. */
export function copyToolVisibility(source: AgentMessage, copy: AgentMessage): void {
	if (source.role !== "assistant" || copy.role !== "assistant") {
		return;
	}
	const hidden = hiddenByReceipt.get(source.usage);
	if (hidden) {
		bindToolVisibility(copy, hidden);
	}
}

function changedVisibility(measured: readonly string[], hidden: ReadonlySet<string>): string[] | undefined {
	if (measured.length === hidden.size && measured.every((name) => hidden.has(name))) {
		return undefined;
	}
	return [...measured.filter((name) => !hidden.has(name)), ...[...hidden].filter((name) => !measured.includes(name))];
}

function collectToolNames(messages: readonly AgentMessage[], from: number, to: number, names: Set<string>): void {
	for (let i = from; i < to; i++) {
		const message = messages[i];
		if (message.role !== "system") {
			continue;
		}
		for (const { name } of message.toolsAdded ?? []) {
			names.add(name);
		}
		for (const { name } of message.toolsRemoved ?? []) {
			names.add(name);
		}
	}
}

/** Only a changed filter on a declaration in the measured prefix invalidates a receipt. */
export function staleToolVisibilityReceipts(
	messages: readonly AgentMessage[],
	hidden: ReadonlySet<string>,
): Set<AssistantMessage> | undefined {
	let stale: Set<AssistantMessage> | undefined;
	let toolNames: Set<string> | undefined;
	let scanned = 0;
	let last: readonly string[] | undefined;
	let differs: string[] | undefined;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role !== "assistant" || !hasValidContextUsagePrefix(message)) {
			continue;
		}
		const measured = hiddenByReceipt.get(message.usage);
		if (!measured) {
			continue;
		}
		if (measured !== last) {
			last = measured;
			differs = changedVisibility(measured, hidden);
		}
		if (!differs) {
			continue;
		}
		toolNames ??= new Set();
		const names = toolNames;
		collectToolNames(messages, scanned, index, names);
		scanned = index;
		if (differs.some((name) => names.has(name))) {
			stale ??= new Set();
			stale.add(message);
		}
	}
	return stale;
}

/** Project only the estimate anchor; the reply and its billed usage stay intact. */
export function projectToolVisibilityUsage(messages: AgentMessage[], hidden: ReadonlySet<string>): AgentMessage[] {
	const stale = staleToolVisibilityReceipts(messages, hidden);
	return stale
		? messages.map((message) =>
				message.role === "assistant" && stale.has(message) ? withoutContextUsageAnchor(message) : message,
			)
		: messages;
}
