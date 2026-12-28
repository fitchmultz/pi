// The skill mention type on the session's worker (target §6, "Mentions"): a mentioned skill expanded to pi's block.
// A plugin pick stays bound to the registry's unique skill of that name. Other mentions resolve by name after the
// switches, including those kept from the model's list. Filesystem skills'
// `SKILL.md` is read through the environment the conversation's tools get there, as the agents; materialized plugin
// skills expand directly from their in-memory text.

import type { Context, FacetSelf, NativeWatchable } from "@earendil-works/pi-roam/v1";
import type { Holding } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	type Availability,
	type ExpandAt,
	type Expanded,
	mentionExpander,
	type ToolsAt,
} from "@earendil-works/pi-roam/v1/worker/mentions";
import { SkillsKind } from "./contract.ts";
import { heldSwitches } from "./held-switches.ts";
import { offered, type Switches } from "./offered.ts";
import { skillFile } from "./skill-file.ts";
import { SkillMention, type SkillSubject } from "./skill-mention.ts";
import type { SkillsHeld } from "./skills-held.ts";
import type { OfferedSkill } from "./skills-list.ts";

/** Filesystem switches off when no `SkillsKind` thing is held (plugin skills still expand). */
const ALL_OFF: Switches = { user: false, project: false };

const READABLE: Availability = { kind: "readable" };
const UNAVAILABLE: Availability = { kind: "unavailable" };

/** Why a skill mention is unavailable to a conversation with no machine for its tools (the model reads it). */
export const NO_MACHINE = "this conversation has no machine to read skills on";

/** Why a skill mention is unavailable when no skill of its name is offered where the conversation works. */
export const NOT_FOUND = "no skill of this name is found where this conversation works";

/** Why a skill mention failed: its file could not be read (a fixed reason, never the machine's words). */
const UNREADABLE = "its SKILL.md could not be read";

/**
 * Registers the skill mention type's worker side over the lists `held` keeps, by the skills thing the agents hold in
 * `holding`.
 */
export function skillMentionWorker(
	self: FacetSelf,
	held: SkillsHeld,
	holding: NativeWatchable<Holding | undefined | null>,
): void {
	mentionExpander(self, SkillMention, {
		ids: ({ name }) => [["name", name]],
		available: async (subject, at, ctx) =>
			(await skillAt(subject, at, held, holding, ctx)).kind === "skill" ? READABLE : UNAVAILABLE,
		expand: async (subject, at, _budget, ctx) => {
			const found = await skillAt(subject, at, held, holding, ctx);
			return found.kind === "skill" ? expanded(found.skill, found.tools, held, ctx) : found;
		},
	});
}

/** A mentioned skill where the conversation works, with its tools there; else why it is unavailable. */
type Found =
	| { readonly kind: "skill"; readonly skill: OfferedSkill; readonly tools: ToolsAt }
	| { readonly kind: "unavailable"; readonly reason: string };

/** `subject`'s skill as offered where the conversation of `at` works (see the file's head and `Found`). */
async function skillAt(
	subject: SkillSubject,
	at: ExpandAt,
	held: SkillsHeld,
	holding: NativeWatchable<Holding | undefined | null>,
	context: Context,
): Promise<Found> {
	const tools = await at.tools(context);
	if (tools === undefined) return { kind: "unavailable", reason: NO_MACHINE };
	// A plugin suggestion may have been picked before filesystem discovery finished. Never substitute a file.
	const found =
		subject.source === "plugin"
			? await held.bundled(tools.env, context)
			: await held.at(tools.location, context, tools.env);
	const switches = heldSwitches(holding, SkillsKind) ?? ALL_OFF;
	const skill =
		found === undefined ? undefined : offered(found, switches).offered.find(({ name }) => name === subject.name);
	return skill === undefined ? { kind: "unavailable", reason: NOT_FOUND } : { kind: "skill", skill, tools };
}

/** `skill`'s block, using in-memory text for materialized plugin skills and reading filesystem skills through `tools`. */
async function expanded(skill: OfferedSkill, tools: ToolsAt, held: SkillsHeld, context: Context): Promise<Expanded> {
	const bundled = skill.source === "plugin" ? held.bundledSource(tools.env, skill.path) : undefined;
	if (bundled !== undefined) return skillBlock(skill, bundled.text, bundled.dir);
	const text = await tools.env.readTextFile(skill.path, context);
	const folder = await tools.env.joinPath([skill.path, ".."], context);
	if (!text.ok || !folder.ok) return { kind: "failed", reason: UNREADABLE };
	return skillBlock(skill, text.value, folder.value);
}

/** Formats `skill`'s `text` from `folder` as pi's expanded skill mention block. */
function skillBlock(skill: OfferedSkill, text: string, folder: string): Expanded {
	const body = skillFile(text).body;
	const block = `<skill name="${skill.name}" location="${skill.path}">\nReferences are relative to ${folder}.\n\n${body}\n</skill>`;
	return {
		kind: "expanded",
		attributes: [["path", skill.path]],
		content: [{ type: "text", text: block }],
	};
}
