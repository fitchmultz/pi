// Per-skill and wildcard exposure overrides for `SkillsKind`, matching `packages/coding-agent`'s `skillExposure`
// precedence: an exact skill name wins over `*` patterns, and among patterns the first match in entry order wins.

import type { SkillExposure, SkillExposureMap, SkillExposurePatch } from "./contract.ts";

/** Empty exposure map: one shared value when no overrides are configured. */
export const EMPTY_EXPOSURE: SkillExposureMap = {};

/** Converts a `*` wildcard pattern into an anchored regular expression. */
function wildcardRegExp(pattern: string): RegExp {
	const source = pattern
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${source}$`);
}

/**
 * The exposure `exposure` gives `skillName`, or `undefined` when no entry matches.
 * Exact skill names win over `*` wildcard patterns; among patterns, the first matching key in entry order wins.
 */
export function resolveSkillExposure(
	exposure: Readonly<Record<string, SkillExposure>>,
	skillName: string,
): SkillExposure | undefined {
	if (skillName.trim() === "") {
		return undefined;
	}
	if (Object.hasOwn(exposure, skillName)) {
		return exposure[skillName];
	}
	for (const [pattern, value] of Object.entries(exposure)) {
		if (pattern.trim() === "") {
			continue;
		}
		if (pattern.includes("*") && wildcardRegExp(pattern).test(skillName)) {
			return value;
		}
	}
	return undefined;
}

/**
 * Whether `skill` should be listed in the model's `<available_skills>` prompt section under `exposure`.
 * `"direct"` includes a skill even if its frontmatter sets `disable-model-invocation: true`;
 * `"manual"` omits it from the prompt while keeping it mentionable via `@`.
 */
export function isSkillModelVisible(
	skill: { readonly name: string; readonly disableModelInvocation: boolean },
	exposure: Readonly<Record<string, SkillExposure>>,
): boolean {
	const override = resolveSkillExposure(exposure, skill.name);
	return override === undefined ? !skill.disableModelInvocation : override === "direct";
}

/** Returns a normalized exposure map with empty/whitespace-only keys ignored. */
export function sanitizeExposureMap(entries: SkillExposureMap): SkillExposureMap {
	const next: Record<string, SkillExposure> = {};
	for (const [key, value] of Object.entries(entries)) {
		if (key.trim() === "") {
			continue;
		}
		next[key] = value;
	}
	return next;
}

/** Applies partial exposure `changes` (`null` deletes an entry; empty keys ignored) onto `current`. */
export function applyExposurePatch(current: SkillExposureMap, changes: SkillExposurePatch): SkillExposureMap {
	const next: Record<string, SkillExposure> = { ...current };
	for (const [key, value] of Object.entries(changes)) {
		if (key.trim() === "") {
			continue;
		}
		if (value === null) {
			delete next[key];
		} else {
			next[key] = value;
		}
	}
	return next;
}
