// How the harness's worker registries compose (`contract.worker.ts`): the always-installed extensions by name,
// Durable's run settings with one owner per field, and the session's inputs that one plugin gives (the holding, the
// settings).

import { type ComposeContext, checkValue, type RegistryTable, type TableItem } from "@earendil-works/pi-roam/v1";
import type { ConversationStreamOptions, Extension } from "@earendil-works/pi-roam/v1/worker";
import { ReasoningPersistence, ServiceTier, ThinkingDisplay, validateMaxTurns } from "./contract.ts";
import type { RunAgentSettings, RunSettings } from "./contract.worker.ts";

/**
 * `HarnessPlugins`' value: every contribution's extensions by name, in table order (by plugin name); a name taken
 * already, by another plugin or the same contribution, is reported and the first keeps it.
 */
export function pluginsByName(
	table: RegistryTable<readonly Extension[]>,
	{ report }: ComposeContext,
): ReadonlyMap<string, TableItem<Extension>> {
	const byName = new Map<string, TableItem<Extension>>();
	for (const { value, plugin } of table) {
		for (const extension of value) {
			const taken = byName.get(extension.name);
			if (taken !== undefined) {
				report({
					message: `the extension "${extension.name}" is contributed twice`,
					plugins: [taken.plugin, plugin],
				});
				continue;
			}
			byName.set(extension.name, { value: extension, plugin });
		}
	}
	return byName;
}

/**
 * The run settings Pi Roam gives where no plugin sets them: every queued steer joins the run at its next step together,
 * and every queued follow-up starts one next run together (Durable's default places one per turn: two subagents'
 * reports, or two corrections typed while the agent works, would each get a turn of their own).
 */
const PI_ROAM_RUN_SETTINGS: RunSettings = { steeringMode: "all", followUpMode: "all" };

/**
 * `HarnessSettings`' value: each top-level field from the first contribution (by plugin name) that sets it; another
 * that sets it too is reported, that field of it left out. An object field is one field (not merged across plugins).
 * A field no contribution sets is Pi Roam's (`PI_ROAM_RUN_SETTINGS`), else Durable's default.
 */
export function runSettings(table: RegistryTable<RunSettings>, { report }: ComposeContext): RunSettings {
	const settings: Record<string, unknown> = {};
	const owners = new Map<string, string>();
	for (const { value, plugin } of table) {
		for (const [field, setting] of Object.entries(value)) {
			if (setting === undefined) continue;
			const owner = owners.get(field);
			if (owner !== undefined) {
				report({ message: `the run setting "${field}" is set twice`, plugins: [owner, plugin] });
				continue;
			}
			const validated = validateField(field, setting, plugin, report);
			if (validated === undefined) continue;
			owners.set(field, plugin);
			settings[field] = validated;
		}
	}
	// Built from the contributions' own fields: each one a field of `RunSettings`.
	return { ...PI_ROAM_RUN_SETTINGS, ...(settings as RunSettings) };
}

/** Validates typed run setting fields (`stream`, `agent`), dropping invalid entries and reporting them. */
function validateField(field: string, value: unknown, plugin: string, report: ComposeContext["report"]): unknown {
	if (field === "stream" && typeof value === "object" && value !== null) {
		const stream = { ...(value as ConversationStreamOptions) };
		if (stream.thinkingDisplay !== undefined && checkValue(ThinkingDisplay, stream.thinkingDisplay) !== undefined) {
			report({ message: `invalid stream.thinkingDisplay "${String(stream.thinkingDisplay)}"`, plugins: [plugin] });
			delete stream.thinkingDisplay;
		}
		if (stream.serviceTier !== undefined && checkValue(ServiceTier, stream.serviceTier) !== undefined) {
			report({ message: `invalid stream.serviceTier "${String(stream.serviceTier)}"`, plugins: [plugin] });
			delete stream.serviceTier;
		}
		if (stream.disableContinuation !== undefined && typeof stream.disableContinuation !== "boolean") {
			report({ message: "invalid stream.disableContinuation: expected boolean", plugins: [plugin] });
			delete stream.disableContinuation;
		}
		return stream;
	}
	if (field === "agent" && typeof value === "object" && value !== null) {
		const raw = value as RunAgentSettings;
		const agent: {
			maxTurns?: number;
			persistence?: RunAgentSettings["persistence"];
			renewPersistentDeadline?: boolean;
		} = {};
		if (raw.maxTurns !== undefined) {
			const error = validateMaxTurns(raw.maxTurns);
			if (error !== undefined) report({ message: `invalid agent.maxTurns: ${error}`, plugins: [plugin] });
			else agent.maxTurns = raw.maxTurns;
		}
		if (raw.persistence !== undefined) {
			if (checkValue(ReasoningPersistence, raw.persistence) !== undefined) {
				report({ message: `invalid agent.persistence "${String(raw.persistence)}"`, plugins: [plugin] });
			} else agent.persistence = raw.persistence;
		}
		if (raw.renewPersistentDeadline !== undefined) {
			if (typeof raw.renewPersistentDeadline !== "boolean") {
				report({ message: "invalid agent.renewPersistentDeadline: expected boolean", plugins: [plugin] });
			} else agent.renewPersistentDeadline = raw.renewPersistentDeadline;
		}
		return agent;
	}
	return value;
}

/**
 * The value of a session input one plugin gives (`HeldThings`, `SessionSettings`): its contribution, `null` when none
 * does; a second contribution is reported and the first by plugin name kept.
 */
export function onlyContribution<T>(table: RegistryTable<T>, { report }: ComposeContext): T | null {
	const [first, ...more] = table;
	if (first === undefined) return null;
	if (more.length > 0) report({ message: "only one plugin gives this", plugins: table.map(({ plugin }) => plugin) });
	return first.value;
}
