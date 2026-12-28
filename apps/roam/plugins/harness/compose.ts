// How the harness's worker registries compose (`contract.worker.ts`): the always-installed extensions by name,
// Durable's run settings with one owner per field, and the session's inputs that one plugin gives (the holding, the
// settings).

import { type ComposeContext, checkValue, type RegistryTable, type TableItem } from "@earendil-works/pi-roam/v1";
import type { ConversationStreamOptions, Extension } from "@earendil-works/pi-roam/v1/worker";
import {
	CompactionSettings,
	ReasoningPersistence,
	ServiceTier,
	ThinkingDisplay,
	validateMaxTurns,
} from "./contract.ts";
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
 * `HarnessSettings`' value: each field (each subfield for compaction) from the first plugin by name that sets it.
 * A field no contribution sets is Pi Roam's (`PI_ROAM_RUN_SETTINGS`), else Durable's default.
 */
export function runSettings(table: RegistryTable<RunSettings>, { report }: ComposeContext): RunSettings {
	const settings: Record<string, unknown> = {};
	const compaction: Record<string, unknown> = {};
	const owners = new Map<string, string>();
	const claim = (field: string, plugin: string) => {
		const owner = owners.get(field);
		if (owner !== undefined) {
			report({ message: `the run setting "${field}" is set twice`, plugins: [owner, plugin] });
			return false;
		}
		owners.set(field, plugin);
		return true;
	};
	for (const {
		value: { compaction: policy, ...rest },
		plugin,
	} of table) {
		for (const [field, setting] of Object.entries(policy ?? {})) {
			if (setting === undefined) continue;
			const error =
				field === "softReminder"
					? softReminderError(setting)
					: checkValue(CompactionSettings, { [field]: setting });
			if (error !== undefined) {
				report({ message: `invalid compaction.${field}: ${error}`, plugins: [plugin] });
			} else if (claim(`compaction.${field}`, plugin)) {
				compaction[field] = setting;
			}
		}
		for (const [field, setting] of Object.entries(rest)) {
			const validated = validateField(field, setting, plugin, report);
			if (validated !== undefined && claim(field, plugin)) settings[field] = validated;
		}
	}
	if (Object.keys(compaction).length > 0) settings.compaction = compaction;
	// Built from the contributions' own fields: each one a field of `RunSettings`.
	return { ...PI_ROAM_RUN_SETTINGS, ...(settings as RunSettings) };
}

/** The `softReminder` hook is a function, so validate it and its numeric threshold here rather than by schema. */
function softReminderError(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null) return "expected an object with threshold and hook";
	const { threshold, hook } = value as { readonly threshold?: unknown; readonly hook?: unknown };
	if (typeof threshold !== "number" || !(threshold > 0 && threshold < 1)) {
		return "threshold must be between 0 and 1";
	}
	if (typeof hook !== "function") return "hook must be a function";
	return undefined;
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
		return Object.keys(stream).length === 0 ? undefined : stream;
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
		return Object.keys(agent).length === 0 ? undefined : agent;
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
