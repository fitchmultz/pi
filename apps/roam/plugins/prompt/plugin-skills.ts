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
	/** Described skills in contribution order, including ones shadowed by an earlier plugin. */
	readonly listed: PluginSkillInfo[];
};

/** The internal view of PluginSkills; installed contributors and v1 readers keep their existing contract. */
export const PluginSkillCatalog = promptPlugin.registry<readonly PluginSkill[], Catalog>("plugin-skills", {
	version: 2,
});

/** Allowed slug for a plugin skill's path component (`contract.worker.ts`). */
const SKILL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * The plugin skill catalog in table order. Invalid entries are skipped; duplicate names are reported and only the
 * first is active, but Settings still shows the other descriptions.
 */
export function composePluginSkills(table: RegistryTable<readonly PluginSkill[]>, context: ComposeContext): Catalog {
	const active = new Map<string, TableItem<PluginSkill[]>>();
	const activeIds = new Set<string>();
	const listed = new Map<string, PluginSkillInfo>();
	const seenNames = new Map<string, PluginPath>();
	for (const item of table) {
		const { value, plugin } = item;
		const path = pluginPathOf(item);
		for (const skill of value) {
			const key = skillKey(plugin, skill.id);
			if (!validSkill(skill, plugin, activeIds.has(key), context)) {
				continue;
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
				if (!listed.has(key)) {
					listed.set(key, { ...info, takenBy });
				}
				continue;
			}
			// Replace any shadowed contribution with this ID at the accepted contribution's position.
			listed.delete(key);
			if (info !== undefined) {
				listed.set(key, info);
				seenNames.set(name, path);
			}
			const skills = active.get(plugin)?.value;
			if (skills === undefined) {
				active.set(plugin, { plugin, value: [skill] });
			} else {
				skills.push(skill);
			}
			activeIds.add(key);
		}
	}
	return { active, hints: activeHints(active, listed), listed: [...listed.values()] };
}

/** An ID is a slug, so it cannot include the separator after the plugin path. */
function skillKey(plugin: string, id: string): string {
	return `${plugin}\n${id}`;
}

/** Composer hints follow the active map, independently of the listing order. */
function activeHints(active: PluginSkillsMap, listed: ReadonlyMap<string, PluginSkillInfo>): SkillHint[] {
	const hints: SkillHint[] = [];
	for (const [plugin, { value }] of active) {
		for (const { id } of value) {
			const skill = listed.get(skillKey(plugin, id));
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
function validSkill(skill: PluginSkill, plugin: string, idTaken: boolean, context: ComposeContext): boolean {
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
	if (idTaken) {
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
