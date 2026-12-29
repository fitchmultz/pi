// Validate and project plugin skills identically on the server (new sessions) and the session's worker.

import {
	type ComposeContext,
	isFullPath,
	type PluginPath,
	pluginPathOf,
	type RegistryTable,
	type TableItem,
} from "@earendil-works/pi-roam/v1";
import type { PluginSkill } from "./contract.worker.ts";
import { promptPlugin } from "./plugin.ts";
import { skillFile } from "./skill-file.ts";
import { isMentionable } from "./skill-mention.ts";
import type { PluginSkillInfo, SkillHint } from "./skills-list.ts";

/** Active contributions, as v1 `PluginSkills` readers see them. */
export type PluginSkillsMap = ReadonlyMap<string, TableItem<readonly PluginSkill[]>>;

type Catalog = {
	readonly active: PluginSkillsMap;
	readonly hints: SkillHint[];
	/** Includes described skills shadowed by an earlier plugin, for Settings. */
	readonly listed: PluginSkillInfo[];
};

/** The internal view of PluginSkills; installed contributors and v1 readers keep their existing contract. */
export const PluginSkillCatalog = promptPlugin.registry<readonly PluginSkill[], Catalog>("plugin-skills", {
	version: 2,
});

/** Allowed slug for a plugin skill's path component (`contract.worker.ts`). */
const SKILL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** One plugin's valid contributions, including display metadata for ones that could not be activated. */
type Group = {
	readonly skills: PluginSkill[];
	readonly ids: Set<string>;
	readonly listed: Map<string, PluginSkillInfo>;
};

/**
 * The plugin skill catalog in table order. Invalid entries are skipped; duplicate names are reported and only the
 * first is active, but Settings still shows the other descriptions.
 */
export function composePluginSkills(table: RegistryTable<readonly PluginSkill[]>, context: ComposeContext): Catalog {
	const grouped = new Map<string, Group>();
	const active = new Map<string, TableItem<readonly PluginSkill[]>>();
	const seenNames = new Map<string, PluginPath>();
	for (const item of table) {
		const { value, plugin } = item;
		const path = pluginPathOf(item);
		for (const skill of value) {
			let entry = grouped.get(plugin);
			if (!validSkill(skill, plugin, entry?.ids, context)) {
				continue;
			}
			if (entry === undefined) {
				entry = { skills: [], ids: new Set(), listed: new Map() };
				grouped.set(plugin, entry);
			}
			const { name = skill.id, description, disableModelInvocation } = skillFile(skill.text);
			const info =
				description === undefined
					? undefined
					: { plugin: path, id: skill.id, name, description, disableModelInvocation };
			const takenBy = seenNames.get(name);
			if (info !== undefined && takenBy !== undefined) {
				context.report({
					message: `the plugin skill "${name}" is contributed twice`,
					plugins: [takenBy, plugin],
				});
				if (!entry.listed.has(skill.id)) {
					entry.listed.set(skill.id, { ...info, takenBy });
				}
				continue;
			}
			// An accepted contribution supersedes any metadata from a shadowed contribution with the same ID.
			entry.listed.delete(skill.id);
			if (info !== undefined) {
				entry.listed.set(skill.id, info);
				seenNames.set(name, path);
			}
			if (entry.skills.length === 0) {
				active.set(plugin, { plugin, value: entry.skills });
			}
			entry.skills.push(skill);
			entry.ids.add(skill.id);
		}
	}
	return {
		active,
		hints: activeHints(active, grouped),
		listed: Array.from(grouped.values()).flatMap(({ listed }) => Array.from(listed.values())),
	};
}

/** Composer hints follow the active map, independently of the Settings grouping. */
function activeHints(active: PluginSkillsMap, grouped: ReadonlyMap<string, Group>): SkillHint[] {
	const hints: SkillHint[] = [];
	for (const [plugin, { value }] of active) {
		const byId = grouped.get(plugin)?.listed;
		for (const { id } of value) {
			const skill = byId?.get(id);
			if (skill !== undefined && isMentionable(skill.name)) {
				hints.push({ name: skill.name, description: skill.description });
			}
		}
	}
	return hints;
}

/** Accepts existing PluginSkills contributors and preserves their readers' active-skill map. */
export const pluginSkillCatalogProvider = {
	compose: composePluginSkills,
	accepts: {
		1: {
			contribution: (skills: readonly PluginSkill[]): readonly PluginSkill[] => skills,
			value: ({ active }: Catalog): PluginSkillsMap => active,
		},
	},
};

/** Rejects bad paths and active IDs before the contribution can claim a name. */
function validSkill(
	skill: PluginSkill,
	plugin: string,
	ids: ReadonlySet<string> | undefined,
	context: ComposeContext,
): boolean {
	if (!SKILL_ID.test(skill.id)) {
		context.report({
			message: `the plugin skill id "${skill.id}" is invalid (expected [a-z0-9][a-z0-9-]{0,63})`,
			plugins: [plugin],
		});
		return false;
	}
	const invalid = invalidCompanion(skill);
	if (invalid !== undefined) {
		context.report({
			message: `the plugin skill "${skill.id}" has an invalid or conflicting file path "${invalid}"`,
			plugins: [plugin],
		});
		return false;
	}
	if (ids?.has(skill.id) === true) {
		context.report({
			message: `the plugin skill id "${skill.id}" is contributed twice`,
			plugins: [plugin, plugin],
		});
		return false;
	}
	return true;
}

/** A file cannot also be a directory, even on a case-insensitive target. Reserve the root document. */
function invalidCompanion({ files }: PluginSkill): string | undefined {
	if (files === undefined || files.length === 0) {
		return undefined;
	}
	const names = new Set(["skill.md"]);
	const folders = new Set<string>();
	for (const { path } of files) {
		if (isFullPath(path) || path.includes("\\") || path.includes("\0")) {
			return path;
		}
		const name = path.toLowerCase();
		if (folders.has(name)) {
			return path;
		}
		// machine-paths: plugin manifests use POSIX separators regardless of the target machine.
		const parts = name.split("/");
		let prefix = "";
		for (const part of parts) {
			if (part === "" || part === "." || part === "..") {
				return path;
			}
			if (prefix !== "") {
				folders.add(prefix);
			}
			prefix = prefix === "" ? part : `${prefix}/${part}`;
			if (names.has(prefix)) {
				return path;
			}
		}
		names.add(name);
	}
	return undefined;
}
