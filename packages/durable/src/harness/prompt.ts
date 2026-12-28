import type { Context } from "@earendil-works/chord/context";
import type { SystemMessage, Tool, TranscriptContext } from "@earendil-works/pi-ai";
import { OPENAI_PERSISTENT_REFRESH_MS } from "@earendil-works/pi-ai/utils/model-operations";
import {
	getCurrentTools,
	getToolStateChanges,
	type ToolStateChanges,
	toToolDeclaration,
} from "@earendil-works/pi-ai/utils/transcript";
import { num, obj, oneOf, opt } from "@earendil-works/pi-schema";
import { SystemEntry } from "../entries.ts";
import type { PersistedMessage } from "../media/content.ts";
import type { ContextEdit, TypedEntryDraft } from "../types.ts";
import { defineTool } from "./define.ts";
import type {
	ContextView,
	HostedPersistentModel,
	PersistentReasoningPin,
	PromptInput,
	PromptSection,
	ToolRegistration,
} from "./types.ts";

export const clock = defineTool({
	name: "clock",
	description: "Check the current time and remaining reasoning budget, or sleep for a number of seconds.",
	parameters: obj({
		action: oneOf(["curr_time", "sleep"]),
		seconds: opt(num({ minimum: 0, maximum: OPENAI_PERSISTENT_REFRESH_MS / 1000 })),
	}),
	replay: "safe",
	async execute({ action, seconds }, api, context) {
		const pin = (await api.agent(context)).persistentReasoning;
		if (!pin || pin.clock !== "client") throw new Error("No active client clock");
		const now = api.now();
		const remaining = Math.max(0, (pin.deadlineAt ?? now) - now);
		if (action === "sleep" && !api.wake && seconds && remaining) {
			return { kind: "sleep", until: now + Math.min(remaining, Math.ceil(seconds * 1000)) };
		}
		return {
			output: [
				{ type: "text", text: `${new Date(now).toISOString()}; ${Math.ceil(remaining / 1000)} seconds remaining.` },
			],
		};
	},
});

/** A request-local overlay: a credential switch must never leave a client clock in hosted history. */
export function applyClock(
	transcript: TranscriptContext,
	pin: PersistentReasoningPin,
	hosted: readonly HostedPersistentModel[],
): void {
	const messages = transcript.messages;
	const first = messages[0];
	const lead: SystemMessage =
		first?.role === "system" ? { ...first } : { role: "system", content: "", timestamp: pin.startedAt };
	if (hosted.length) lead.hostedPersistentModels = [...hosted];
	if (pin.clock === "client") {
		if (getCurrentTools(messages).some((tool) => tool.name === clock.name))
			throw new Error("Persistent reasoning requires the clock tool name");
		lead.toolsAdded = [...(lead.toolsAdded ?? []), toToolDeclaration(clock)];
		lead.sections = {
			...lead.sections,
			persistent_budget: `Persistent reasoning deadline: ${new Date(pin.deadlineAt!).toISOString()}. Use clock (curr_time or sleep) to check the remaining budget.`,
		};
	}
	transcript.messages = [lead, ...messages.slice(first?.role === "system" ? 1 : 0)];
}

/** Sections in effect after replaying system messages in order: set in place, `null` deletes, re-adding appends. */
export function replaySections(messages: readonly PersistedMessage[]): Map<string, string> {
	const shown = new Map<string, string>();
	for (const message of messages) {
		if (message.role !== "system" || message.sections === undefined) continue;
		for (const [key, value] of Object.entries(message.sections)) {
			if (value === null) shown.delete(key);
			else shown.set(key, value);
		}
	}
	return shown;
}

/**
 * Render the agent's sections in order. `undefined` omits a section; tagged text is wrapped as `<key>\n...\n</key>`. A
 * section that throws keeps its shown text, if any, and is reported; errors after `context` is aborted propagate.
 */
export async function renderSections<Tool extends ToolRegistration>(
	sections: readonly PromptSection<Tool>[],
	input: PromptInput<Tool>,
	shown: ReadonlyMap<string, string>,
	report: (error: unknown, section: PromptSection<Tool>) => void,
	context: Context,
): Promise<Map<string, string>> {
	const desired = new Map<string, string>();
	for (const section of sections) {
		let text: string | undefined;
		try {
			text = await section.render(input, context);
		} catch (error) {
			if (context.abortSignal?.aborted) throw error;
			report(error, section);
			const kept = shown.get(section.key);
			if (kept !== undefined) desired.set(section.key, kept);
			continue;
		}
		if (text === undefined) continue;
		desired.set(section.key, section.tag === false ? text : `<${section.key}>\n${text}\n</${section.key}>`);
	}
	return desired;
}

type SystemDraft = TypedEntryDraft<never>;

/**
 * Plan the `pi.system` entry that makes the replayed sections and tools of `view` equal `desired` and `tools` in values;
 * `undefined` when nothing needs appending.
 *
 * - A head marker with no later `pi.system` entry in context: a complete baseline in the desired order that omits every
 *   retained earlier `pi.system` entry, written even when it restates the replayed values.
 * - Otherwise the minimal section patch (changed values, new sections, `null` removals) with the minimal tool changes
 *   (pi-ai's `getToolStateChanges`, as the coding agent declares them: new and changed declarations added, gone ones
 *   removed). A section keeps the place the model has it in, also when its value changes; a new one or one that comes
 *   back appends. A tool keeps its place when its declaration changes (replaced in place without a removal); a new one
 *   or one that comes back appends. So the shown order may differ from the desired one until the next baseline
 *   (restating everything to restore the order would re-send the whole prompt or tool set for no change in meaning).
 */
export function planSystemEntry(
	view: ContextView,
	desired: ReadonlyMap<string, string>,
	tools: readonly Tool[],
	timestamp: number,
): SystemDraft | undefined {
	const head = view.head;
	if (
		head !== undefined &&
		!(view.messages[0]?.role === "system" && view.messages[0].providerSummary) &&
		!view.entries.some((entry) => SystemEntry.is(entry) && entry.id > head.id)
	) {
		const edits: ContextEdit[] = view.entries
			.filter((entry) => SystemEntry.is(entry))
			.map((entry) => ({ target: entry.id, action: "omit" }));
		const baseline = systemEntry(
			Object.fromEntries(desired),
			{ toolsRemoved: [], toolsAdded: tools.map(toToolDeclaration) },
			timestamp,
		);
		return edits.length === 0 ? baseline : { ...baseline, edits };
	}
	const sections = planSections(replaySections(view.messages), desired);
	const changes = getToolStateChanges(
		getCurrentTools(view.messages.filter((message) => message.role === "system")),
		tools,
	);
	const toolsChanged = changes.toolsRemoved.length > 0 || changes.toolsAdded.length > 0;
	return sections === undefined && !toolsChanged ? undefined : systemEntry(sections, changes, timestamp);
}

/**
 * The minimal section patch from `shown` to `desired`: each changed or new value, `null` for each section gone;
 * `undefined` when the values are equal. Order is not compared (see `planSystemEntry`).
 */
function planSections(
	shown: ReadonlyMap<string, string>,
	desired: ReadonlyMap<string, string>,
): Record<string, string | null> | undefined {
	const patch: Record<string, string | null> = {};
	for (const [key, value] of shown) {
		const next = desired.get(key);
		if (next !== value) patch[key] = next ?? null;
	}
	for (const [key, value] of desired) if (!shown.has(key)) patch[key] = value;
	return Object.keys(patch).length === 0 ? undefined : patch;
}

function systemEntry(
	sections: Record<string, string | null> | undefined,
	tools: ToolStateChanges,
	timestamp: number,
): SystemDraft {
	const message: SystemMessage = {
		role: "system",
		content: "",
		...(sections === undefined ? {} : { sections }),
		...(tools.toolsRemoved.length === 0 ? {} : { toolsRemoved: tools.toolsRemoved }),
		...(tools.toolsAdded.length === 0 ? {} : { toolsAdded: tools.toolsAdded }),
		timestamp,
	};
	return { model: [message] };
}
