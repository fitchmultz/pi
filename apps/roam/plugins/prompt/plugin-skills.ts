// Validate and project plugin skills identically on the server (new sessions) and the session's worker.

import {
	type ComposeContext,
	isFullPath,
	pluginPathOf,
	type RegistryTable,
	type TableItem,
} from "@earendil-works/pi-roam/v1";
import type { PluginSkill } from "./contract.worker.ts";
import { skillFile } from "./skill-file.ts";
import { isMentionable } from "./skill-mention.ts";
import type { PluginSkillInfo, SkillHint } from "./skills-list.ts";

/** The composed `PluginSkills` registry, keyed by Chord plugin path in table order. */
export type PluginSkillsMap = ReadonlyMap<string, TableItem<readonly PluginSkill[]>>;

/** Allowed slug for a plugin skill's path component (`contract.worker.ts`). */
const SKILL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * `PluginSkills`' composer: collects valid skills by plugin in table order, reporting and skipping invalid IDs,
 * duplicate IDs within a plugin, and duplicate skill names across plugins (first by table order wins).
 */
export function pluginSkillsByPlugin(
	table: RegistryTable<readonly PluginSkill[]>,
	context: ComposeContext,
): PluginSkillsMap {
	const grouped = new Map<string, { readonly skills: PluginSkill[]; readonly ids: Set<string> }>();
	const seenNames = new Map<string, string>();
	for (const { value, plugin } of table) {
		for (const skill of value) {
			if (!SKILL_ID.test(skill.id)) {
				context.report({
					message: `the plugin skill id "${skill.id}" is invalid (expected [a-z0-9][a-z0-9-]{0,63})`,
					plugins: [plugin],
				});
				continue;
			}
			const invalid = invalidCompanion(skill);
			if (invalid !== undefined) {
				context.report({
					message: `the plugin skill "${skill.id}" has an invalid or conflicting file path "${invalid}"`,
					plugins: [plugin],
				});
				continue;
			}
			let entry = grouped.get(plugin);
			if (entry?.ids.has(skill.id) === true) {
				context.report({
					message: `the plugin skill id "${skill.id}" is contributed twice`,
					plugins: [plugin, plugin],
				});
				continue;
			}
			const parsed = skillFile(skill.text);
			if (parsed.description !== undefined) {
				const name = parsed.name ?? skill.id;
				const owner = seenNames.get(name);
				if (owner !== undefined) {
					context.report({
						message: `the plugin skill "${name}" is contributed twice`,
						plugins: [owner, plugin],
					});
					continue;
				}
				seenNames.set(name, plugin);
			}
			if (entry === undefined) {
				entry = { skills: [], ids: new Set() };
				grouped.set(plugin, entry);
			}
			entry.ids.add(skill.id);
			entry.skills.push(skill);
		}
	}
	const result = new Map<string, TableItem<readonly PluginSkill[]>>();
	for (const [plugin, { skills }] of grouped) {
		result.set(plugin, { plugin, value: skills });
	}
	return result;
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

/** Each described plugin skill in registry order, without materializing any files. */
export function bundledSkillInfo(registry: PluginSkillsMap): PluginSkillInfo[] {
	const skills: PluginSkillInfo[] = [];
	for (const item of registry.values()) {
		const { value } = item;
		const plugin = pluginPathOf(item);
		for (const { id, text } of value) {
			const { name = id, description, disableModelInvocation } = skillFile(text);
			if (description !== undefined) {
				skills.push({ plugin, id, name, description, disableModelInvocation });
			}
		}
	}
	return skills;
}

/** The registry's mentionable names and descriptions, in contribution order. */
export function bundledHints(skills: readonly PluginSkillInfo[]): SkillHint[] {
	return skills.flatMap(({ name, description }) => (isMentionable(name) ? [{ name, description }] : []));
}
