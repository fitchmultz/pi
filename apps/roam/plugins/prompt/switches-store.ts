// The stores of the prompt plugin's kinds with a user and a project switch (skills, templates), and both kinds served.
// Each thing's settings are one document keyed by the thing's id, all on until first written (skills also hold
// per-skill and wildcard `exposure` overrides). Never listed, sorted or searched, so a document, not a table. A store
// checks no caller (the things layer admits); each write passes the lock check in its commit (the files may lock Pi's
// switches, `switches-policy.ts`). Server only.

import { type FacetHost, keyed, method, obj, opt, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { manageValue } from "@earendil-works/pi-roam/v1/harness";
import { checkLocks, policySnapshot, thingServer } from "@earendil-works/pi-roam/v1/server";
import { serveManage } from "@earendil-works/pi-roam/v1/server/harness";
import {
	SKILLS_FIELDS,
	SkillExposureMap,
	SkillExposurePatch,
	SkillsData,
	SkillsId,
	SkillsKind,
	type SkillsSwitches,
	SomeSkillsSwitches,
	SomeTemplatesSwitches,
	TEMPLATES_SWITCHES,
	TemplatesId,
	TemplatesKind,
	TemplatesSwitches,
} from "./contract.ts";
import { promptPlugin } from "./plugin.ts";
import { applyExposurePatch, sanitizeExposureMap } from "./skill-exposure.ts";
import { type SwitchChange, setSwitches, switchesPolicy } from "./switches-policy.ts";

/** The switches of a templates thing never written: all on. */
const ALL_ON = { user: true, project: true };

/** The settings of a skills thing never written: both switches on and no exposure overrides. */
const SKILLS_INITIAL: SkillsData = { user: true, project: true, exposure: {} };

/** Skills document, version 2: adds per-skill and wildcard `exposure` overrides (`{}` for migrated v1 documents). */
const skillsDocuments = promptPlugin.document("skills", {
	schema: SkillsData,
	version: 2,
	keyed: true,
	persist: true,
	initial: () => SKILLS_INITIAL,
	migrate: (old, from) => {
		if (from !== 1) throw new Error(`prompt: unsupported skills document version ${from}`);
		const prior = old as SkillsSwitches;
		return { user: prior.user, project: prior.project, exposure: {} };
	},
	// Small settings value: each write stores the whole value as a new base, so only the latest is kept.
	checkpointWhen: () => true,
});

/** The skills things' switches, exposure overrides, and their writes. */
export const SkillsStore = promptPlugin.local("skills-store", {
	version: 2,
	params: {},
	members: {
		/** Thing `key`'s settings: `get` answers `undefined` until first written, `at` defaults (`SKILLS_INITIAL`). */
		switches: keyed(SkillsData),
		/**
		 * Sets the switches given of thing `thing` (and optionally replaces `exposure`, for make/policy); the others
		 * stay.
		 */
		set: method(obj({ thing: SkillsId, switches: SomeSkillsSwitches, exposure: opt(SkillExposureMap) })),
		/**
		 * Applies partial exposure changes (`null` deletes an entry) of thing `thing` in one commit and answers the
		 * committed map.
		 */
		setExposure: method(obj({ thing: SkillsId, changes: SkillExposurePatch }), SkillExposureMap),
		/** Removes thing `thing`'s settings. Safe to repeat. */
		clear: method(obj({ thing: SkillsId })),
	},
});

/** Prompt templates document, version 1. */
const templatesDocuments = promptPlugin.document("templates", {
	schema: TemplatesSwitches,
	version: 1,
	keyed: true,
	persist: true,
	initial: () => ALL_ON,
	checkpointWhen: () => true,
});

/** The prompt templates things' switches and their writes. */
export const TemplatesStore = promptPlugin.local("templates-store", {
	version: 1,
	params: {},
	members: {
		/** Thing `key`'s switches: `get` answers `undefined` until first written, `at` all on. */
		switches: keyed(TemplatesSwitches),
		/**
		 * Sets the switches given of thing `thing`; the others stay. A write still under way when the thing is deleted
		 * can land after `clear` and leave its value behind; nothing reads it then.
		 */
		set: method(obj({ thing: TemplatesId, switches: SomeTemplatesSwitches })),
		/** Removes thing `thing`'s switches. Safe to repeat. */
		clear: method(obj({ thing: TemplatesId })),
	},
});

/** Whether agents in a skills thing's place can change it, a value per thing. */
const SkillsManage = promptPlugin.thingValue(SkillsKind, "skills-manage", manageValue);

/** Whether agents in a prompt templates thing's place can change it, a value per thing. */
const TemplatesManage = promptPlugin.thingValue(TemplatesKind, "templates-manage", manageValue);

/** Serves the skills kind and the prompt templates kind, each over its store, and the stores. */
export function serveSwitchesKinds(host: FacetHost<PiRoamPrincipal>): void {
	serveSkillsKind(host);
	serveTemplatesKind(host);
}

/** Serves `SkillsStore` and `SkillsKind` over it, with v1/v2 holder compatibility and policy/lock checks. */
function serveSkillsKind(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(SkillsStore, (_params, self) => {
		const documents = self.document(skillsDocuments);
		const policy = policySnapshot(self);
		return {
			switches: documents,
			set: ({ thing, switches: given, exposure }, ctx) =>
				self.tx(async (tx) => {
					const draft = await tx.draft(documents, thing);
					const changes: SwitchChange[] = [];
					if (given.user !== undefined) {
						changes.push({ field: "user", from: draft.user, to: given.user });
						draft.user = given.user;
					}
					if (given.project !== undefined) {
						changes.push({ field: "project", from: draft.project, to: given.project });
						draft.project = given.project;
					}
					if (exposure !== undefined) {
						const from = { ...draft.exposure };
						const to = sanitizeExposureMap(exposure);
						draft.exposure = to;
						changes.push({ field: "exposure", from, to });
					}
					tx.check(() => checkLocks(policy, SkillsKind.name, thing, changes, ctx));
					return null;
				}, ctx),
			setExposure: ({ thing, changes: patch }, ctx) =>
				self.tx(async (tx) => {
					const draft = await tx.draft(documents, thing);
					const from = { ...draft.exposure };
					const to = applyExposurePatch(from, patch);
					draft.exposure = to;
					tx.check(() => checkLocks(policy, SkillsKind.name, thing, [{ field: "exposure", from, to }], ctx));
					return to;
				}, ctx),
			clear: async ({ thing }, ctx) => {
				await documents.retire(thing, ctx);
				return null;
			},
		};
	});
	thingServer(host, SkillsKind, {
		accepts: { 1: {}, 2: {} },
		values: [SkillsManage],
		implement: ({ thing, self }) => {
			const store = self.get(SkillsStore, {});
			const value = store.switches.at(thing);
			return {
				user: () => self.derive([value], ([data]) => data.user),
				project: () => self.derive([value], ([data]) => data.project),
				exposure: () => self.derive([value], ([data]) => data.exposure),
				set: (switches, ctx) => store.set({ thing, switches }, ctx),
				setExposure: ({ changes }, ctx) => store.setExposure({ thing, changes }, ctx),
				...serveManage(SkillsManage.at(self, thing)),
			};
		},
		making: async ({ thing, input }, ctx) => {
			const { disabled, exposure, ...switches } = input;
			if (disabled !== undefined) await SkillsManage.start(thing, disabled, ctx);
			if (switches.user === undefined && switches.project === undefined && exposure === undefined) return;
			await (await ctx.get(SkillsStore, {})).set({ thing, switches, exposure }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(SkillsStore, {})).clear({ thing }, ctx);
		},
		policy: switchesPolicy(
			SKILLS_FIELDS,
			async (thing, ctx) => (await (await ctx.get(SkillsStore, {})).switches.get(thing, ctx)) ?? SKILLS_INITIAL,
			async (thing, given, ctx) => {
				const { exposure, ...switches } = given;
				await (await ctx.get(SkillsStore, {})).set({ thing, switches, exposure }, ctx);
			},
		),
	});
}

/** Serves `TemplatesStore` and `TemplatesKind` over it. */
function serveTemplatesKind(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(TemplatesStore, (_params, self) => {
		const switches = self.document(templatesDocuments);
		const policy = policySnapshot(self);
		return {
			switches,
			set: ({ thing, switches: given }, ctx) =>
				self.tx(async (tx) => {
					const changes = setSwitches(await tx.draft(switches, thing), given);
					tx.check(() => checkLocks(policy, TemplatesKind.name, thing, changes, ctx));
					return null;
				}, ctx),
			clear: async ({ thing }, ctx) => {
				await switches.retire(thing, ctx);
				return null;
			},
		};
	});
	thingServer(host, TemplatesKind, {
		values: [TemplatesManage],
		implement: ({ thing, self }) => {
			const store = self.get(TemplatesStore, {});
			const value = store.switches.at(thing);
			return {
				user: () => self.derive([value], ([switches]) => switches.user),
				project: () => self.derive([value], ([switches]) => switches.project),
				set: (switches, ctx) => store.set({ thing, switches }, ctx),
				...serveManage(TemplatesManage.at(self, thing)),
			};
		},
		making: async ({ thing, input }, ctx) => {
			const { disabled, ...switches } = input;
			if (disabled !== undefined) await TemplatesManage.start(thing, disabled, ctx);
			if (switches.user === undefined && switches.project === undefined) return;
			await (await ctx.get(TemplatesStore, {})).set({ thing, switches }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(TemplatesStore, {})).clear({ thing }, ctx);
		},
		policy: switchesPolicy(
			TEMPLATES_SWITCHES,
			async (thing, ctx) => (await (await ctx.get(TemplatesStore, {})).switches.get(thing, ctx)) ?? ALL_ON,
			async (thing, switches, ctx) => (await ctx.get(TemplatesStore, {})).set({ thing, switches }, ctx),
		),
	});
}
