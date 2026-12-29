// `SkillsList` served on the server, over one server-local object per location (`SkillsAt`) that finds its skills once
// for every holder. The skills folders are watched whole before a look (where the environment can). Admitted by the
// machine rule, with the machine's kind as its admission.

import {
	type Admission,
	allow,
	constant,
	deny,
	type FacetHost,
	KindName,
	type PiRoamPrincipal,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { inFolders } from "@earendil-works/pi-roam/v1/server/files";
import { ListedFolder, ListedMachine, ListedPlace } from "./listed-location.ts";
import {
	admitPartiesByMachineRule,
	followLocation,
	LINGER_MS,
	type Look,
	listedPlace,
	lookBound,
	READING,
	watchOn,
} from "./location-lists.ts";
import { type Looked, lookedOf } from "./looked.ts";
import type { Where } from "./machine-paths.ts";
import { promptPlugin } from "./plugin.ts";
import { PluginSkillCatalog } from "./plugin-skills.ts";
import { coversSkills, type FoundSkillsAt, foundSkills, skillsWatchTargets } from "./skills-found.ts";
import { FoundSkills, InstalledPluginSkills, SkillPluginName, SkillsList } from "./skills-list.ts";

/** The skills at one location, found once for every holder (see the file's head). Server only. */
export const SkillsAt = promptPlugin.local("skills-at", {
	version: 2,
	params: { machine: ListedMachine, kind: KindName, folder: ListedFolder, place: ListedPlace },
	members: { looked: lookedOf(FoundSkills) },
});

/** Serves the location's filesystem look and the server's bundled skill metadata. */
export function serveSkillsList(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		SkillsAt,
		({ machine, kind, folder, place }, self) => {
			const bound = lookBound(place, machine, self);
			const shown = self.writable<Looked<FoundSkillsAt>>(READING);
			const keep = self.registry(MachineConnections);
			self.onLive((ctx) => followLocation({ machine, kind, folder, bound, keep, shown }, SKILLS_LOOK, ctx));
			return {
				// Without what only the watchers need (`FoundSkillsAt`'s folders and links).
				looked: self.derive([shown], ([looked]) =>
					looked.kind === "found" ? { kind: "found", skills: looked.skills, skipped: looked.skipped } : looked,
				),
			};
		},
		{ linger: LINGER_MS },
	);
	host.serve(
		SkillsList,
		({ workspace, machine, folder }, _principal, { kind, within }, self) => {
			const at = self.get(SkillsAt, { machine, kind, folder, place: listedPlace(within, workspace) });
			const plugins = self.registry(PluginSkillCatalog);
			return {
				looked: at.looked,
				within: constant(within),
				bundled: self.derive([plugins], ([{ hints }]) => hints),
				pluginSkills: self.derive([plugins], ([{ listed }]) => listed),
			};
		},
		{
			admit: (params, principal, self) => admitPartiesByMachineRule(params, principal, self, NOT_A_PARTY),
			accepts: { 3: {} },
		},
	);
	host.serve(
		InstalledPluginSkills,
		(_params, _principal, _admitted, self) => {
			const plugins = self.registry(PluginSkillCatalog);
			return { pluginSkills: self.derive([plugins], ([{ listed }]) => listed) };
		},
		{ admit: admitPluginInfo },
	);
	host.serve(
		SkillPluginName,
		({ plugin }, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const discovery = self.follow((observer, ctx) => runtime.value.plugins.discovery(observer, ctx));
			return {
				name: self.derive([discovery], () => runtime.value.plugins.rows().byPath(plugin)?.manifest?.name ?? null),
			};
		},
		{ admit: admitPluginInfo },
	);
}

const PERSON = allow({});
const NOT_A_PERSON = deny("prompt: plugin metadata on the Skills page is for people");

/** Like PluginInfo: a signed-in person can see installed plugin metadata. */
function admitPluginInfo(_params: unknown, principal: PiRoamPrincipal) {
	return constant(principal.kind === "person" ? PERSON : NOT_A_PERSON);
}

/** How the skills at a location are looked at: on its machine alone. */
const SKILLS_LOOK: Look<FoundSkillsAt> = {
	watch: async (host, folder, found, poke, context) => {
		const where: Where = { env: host.env, home: host.home, folder };
		return watchOn(host.env, await skillsWatchTargets(where, found, context), poke, context);
	},
	look: (host, folder, context) => foundSkills({ env: host.env, home: host.home, folder }, context),
	inside: (found, folders) => ({
		...found,
		skills: found.skills.filter((skill) => inFolders(folders, skill.path)),
		skipped: found.skipped.filter((file) => inFolders(folders, file.path)),
	}),
	sameWatch: coversSkills,
};

/** The denial of the server itself: the list is for people and agents, by the machine rule. */
const NOT_A_PARTY: Admission<never> = deny("prompt: the skills list is for people and agents");
