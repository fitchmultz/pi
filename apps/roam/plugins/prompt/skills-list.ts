// `SkillsList` (`pi.prompt.skills-list`): the skills an agent working at one location gets, found on its machine.
// Live, admitted by the machine rule (a person with Use on the machine at `workspace`, a session's agents with Work).
// Every skill either switch could give is listed, also several of one name: the holder keeps those the switches of the
// skills thing in effect turn on and settles a name clash after them (`offered.ts`).
// Plugin-internal, data only: the server, the worker and the page import it.

import {
	arr,
	bool,
	evolve,
	KindName,
	lit,
	nul,
	obj,
	oneOf,
	opt,
	PluginName,
	PluginPath,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
	WorkspaceId,
	whileFollowed,
} from "@earendil-works/pi-roam/v1";
import { ListedFolder, ListedMachine, LookWithin } from "./listed-location.ts";
import { lookedOf } from "./looked.ts";
import { promptPlugin } from "./plugin.ts";

/** The switch a skill comes by (`SkillsSwitches`' names). */
export const SkillSource = oneOf("user", "project");

/** The switch a skill comes by. */
export type SkillSource = Static<typeof SkillSource>;

/** Where a skill in the worker's merged list comes from: a filesystem switch, or a plugin's contribution. */
export const OfferedSkillSource = oneOf("user", "project", "plugin");

/** Where a skill in the worker's merged list comes from. */
export type OfferedSkillSource = Static<typeof OfferedSkillSource>;

/** A skill: its name and description (its `SKILL.md`'s frontmatter), its file's full path, its switch. */
export const Skill = obj({
	name: str(),
	description: str(),
	path: str(),
	source: SkillSource,
	/** `disable-model-invocation: true`: left out of the prompt's list, still offered by `@`. */
	disableModelInvocation: bool(),
});

/** A skill (see `Skill`). */
export type Skill = Static<typeof Skill>;

/** A skill offered on a session's worker: from a filesystem switch or a plugin contribution. */
export type OfferedSkill = Omit<Skill, "source"> & { readonly source: OfferedSkillSource };

/** Only the name and hint reach the picker, never the worker's skill bodies, files, or machine paths. */
const SkillHint = obj({ name: str(), description: str() });

export type SkillHint = Static<typeof SkillHint>;

/** What Settings may show of a bundled skill, without its body, companion files, or materialized path. */
const PluginSkillInfo = obj({
	plugin: PluginPath,
	manifest: opt(obj({ name: PluginName, title: opt(str()) })),
	id: str(),
	name: str(),
	description: str(),
	disableModelInvocation: bool(),
	takenBy: opt(PluginPath),
});

export type PluginSkillInfo = Static<typeof PluginSkillInfo>;

/** Only Settings follows this metadata. */
const PluginSkillInfos = whileFollowed(arr(PluginSkillInfo));

/** The server's plugin skills for new sessions, regardless of their filesystem settings or location. */
export const InstalledPluginSkills = promptPlugin.remote("installed-plugin-skills", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { pluginSkills: PluginSkillInfos },
});

const BundledSkillsV1 = promptPlugin.remote("bundled-skills", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { skills: arr(SkillHint) },
	ticks: { read: { gives: ["skills"] } },
});

/** The session worker's plugin skills, including those only a person can invoke. */
export const BundledSkills = evolve(BundledSkillsV1, (edit) =>
	edit.addState("pluginSkills", PluginSkillInfos).changeTick("read", { gives: ["skills", "pluginSkills"] }),
);

/** The manifest name of a registry contributor (Chord identifies it by its plugin folder). */
export const SkillPluginName = promptPlugin.remote("skill-plugin-name", {
	version: 1,
	params: { plugin: PluginPath },
	hostAddress: () => Server(),
	admission: obj({}),
	state: { name: union([PluginName, nul()]) },
});

/** A `SKILL.md` left out for having no description: its full path, its switch. */
export const Skipped = obj({ path: str(), source: SkillSource });

/** A skill file left out (see `Skipped`). */
export type Skipped = Static<typeof Skipped>;

/**
 * The skills found at a location, in the order they were found (project ones first; the first of a name wins,
 * `offered.ts`), and the files skipped, in theirs.
 */
export const FoundSkills = obj({ kind: lit("found"), skills: arr(Skill), skipped: arr(Skipped) });

/** The skills found at a location (see `FoundSkills`). */
export type FoundSkills = Static<typeof FoundSkills>;

/**
 * The skills at `machine`'s `folder` (`""`: the machine's home), for a person with Use on the machine at `workspace` (or
 * Read, with `folder` in the place's folders) or a session's agents with Work there, else denied with the words of the
 * rule that refused.
 */
export const SkillsListV3 = promptPlugin.remote("skills-list", {
	// 3: before a session has a worker, the composer also reads the server's plugin hints.
	version: 3,
	params: { workspace: WorkspaceId, machine: ListedMachine, folder: ListedFolder },
	hostAddress: () => Server(),
	// The machine's kind, from the server's answer: which connector reaches it.
	admission: obj({ kind: KindName, within: LookWithin }),
	state: { looked: lookedOf(FoundSkills), bundled: arr(SkillHint) },
});

/** A location's filesystem skills with their read scope, and the server's structured plugin skill catalog. */
export const SkillsList = evolve(SkillsListV3, (edit) =>
	edit.addState("within", LookWithin).addState("pluginSkills", PluginSkillInfos),
);
