// The code mode kind (`pi.harness.codemode`, target §6): whether the agents at and below its place get code mode (the
// `codemode` tool, its section and every tool behind it) and the token budget of a script's output when the script
// sets none, and its `models` and `manage` switches. One per place (`override`); the
// nearest held with Use decides, none held or no Use: no code mode. Switched with Edit: people at Editor, agents only at
// Admin (it changes what agents may do). Data only: every facet imports it.

import {
	admin,
	arr,
	bool,
	editor,
	type IdOf,
	int,
	method,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { AgentTools } from "./agent-tools-interface.ts";
import { messages } from "./messages.ts";
import { harnessPlugin } from "./plugin.ts";
import { MANAGE, switchSchemas } from "./tool-switches.ts";

/** A script's output budget when it sets none: Durable's own default (a test pins it). */
export const DEFAULT_MAX_OUTPUT_TOKENS = 6_000;

/** A script's default output budget, in tokens: bounded so one script can't fill a model's context. */
export const MaxOutputTokens = int({ min: 500, max: 200_000 });

/** Code mode's values (`configure`: each field given replaces its own, each left out is kept). */
export const CodemodeValues = obj({ maxOutputTokens: MaxOutputTokens });

/** Code mode's values (see `CodemodeValues`). */
export type CodemodeValues = Static<typeof CodemodeValues>;

/** The fields of a change of code mode's values (`CodemodeChange`), for a tool's parameters too. */
export const CODEMODE_CHANGE_FIELDS = { maxOutputTokens: opt(MaxOutputTokens) };

/** A change of code mode's values: each field given replaces its own. */
export const CodemodeChange = obj(CODEMODE_CHANGE_FIELDS);

export const MODELS = "models";

const { Tool: CodemodeSwitch, Disabled: CodemodeDisabled } = switchSchemas([MODELS]);
export { CodemodeDisabled, CodemodeSwitch };

const ManageOnly = arr(oneOf(MANAGE));
export const CodemodeStateV1 = obj({ enabled: bool(), maxOutputTokens: MaxOutputTokens, disabled: ManageOnly });
export const CodemodeState = obj({ enabled: bool(), maxOutputTokens: MaxOutputTokens, disabled: CodemodeDisabled });

/** The kind's first state: on, Durable's budget, nothing switched off. */
export const FIRST_CODEMODE: Static<typeof CodemodeState> = {
	enabled: true,
	maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
	disabled: [],
};

/** What a make hands over: each field left out takes the kind's first state (`FIRST_CODEMODE`). */
export const CodemodeInput = obj({
	enabled: opt(bool()),
	maxOutputTokens: opt(MaxOutputTokens),
	disabled: opt(CodemodeDisabled),
});

/**
 * Code mode: whether it is on, its default output budget and its switches off (state), switched with Edit; Use gives it
 * to agents.
 */
export const CodemodeKindV1 = harnessPlugin.thing("codemode", {
	implements: AgentTools,
	version: 1,
	// Override here: people at Editor make one nearer, agents only at Admin (it changes what agents may do).
	make: { atLeast: { people: editor, agents: admin } },
	placeAtLeast: { people: editor, agents: admin },
	override: true,
	state: { enabled: bool(), maxOutputTokens: int(), disabled: ManageOnly },
	methods: {
		// The switch flipped in its value's transaction. Answers whether code mode is on then.
		switchCodemode: method(obj({ on: bool() }), bool()),
		// The values given changed in its value's transaction, the others kept. Answers the values then.
		configure: method(CodemodeChange, CodemodeValues),
		switchTool: method(obj({ tool: oneOf(MANAGE), on: bool() }), ManageOnly),
	},
	ticks: {
		read: {
			label: messages.message("tickCodemodeRead"),
			gives: ["enabled", "maxOutputTokens", "disabled"],
			atLeast: viewer,
		},
		use: { label: messages.message("tickCodemodeUse"), for: "agents", gives: ["read"], atLeast: viewer },
		// An editing tick gives the reading one (target §3).
		edit: {
			label: messages.message("tickCodemodeEdit"),
			gives: ["read", "switchCodemode", "configure", "switchTool"],
			atLeast: { people: editor, agents: admin },
		},
	},
	input: obj({ enabled: opt(bool()), maxOutputTokens: opt(MaxOutputTokens), disabled: opt(ManageOnly) }),
	seed: { name: "Code mode", input: {} },
});

/** Version 2 adds the place's `models` switch alongside `manage`. */
export const CodemodeKind = CodemodeKindV1.evolve(
	(e) =>
		e
			.state("disabled", CodemodeDisabled)
			.method("switchTool", obj({ tool: CodemodeSwitch, on: bool() }), CodemodeDisabled),
	{ input: CodemodeInput },
);

/** A code mode thing's id. */
export type CodemodeId = IdOf<typeof CodemodeKind>;

/** A code mode thing's id as a schema (see `CodemodeKind`). */
export const CodemodeId = str<CodemodeId>();
