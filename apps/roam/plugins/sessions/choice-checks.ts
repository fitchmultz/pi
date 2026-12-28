// What the agent thing's choices check beyond the tick that gives them (target §9): an offered model, an allowed move.
// A move must be allowed by the machine rule to the caller and to the session's agents (Work there). They run before
// the write's transaction. A move is placed on its machine: the folder as the machine spells it is the one the write
// stores.

import {
	type Api,
	type Caller,
	type Ctx,
	forbidden,
	type Host,
	invalid,
	type Model,
	type PiRoamPrincipal,
	type Reference,
	type SessionId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	type ConversationKey,
	type Location,
	type LocationInput,
	type ModelChoice,
	validateModelChoiceCompatibility,
} from "@earendil-works/pi-roam/v1/harness";
import { type ModelInfo, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { type Requirement, Things } from "@earendil-works/pi-roam/v1/server";
import { checkMachine, machineAnswer, placedLocation } from "@earendil-works/pi-roam/v1/server/environments";
import { listOffers, pinnedModel } from "@earendil-works/pi-roam/v1/server/providers";
import { ConversationChoice, type HostedModel, type ModelChoiceOrNull, type PersistentStatus } from "./contract.ts";
import { messages } from "./messages.ts";

/** A confirmed hosted window cannot change modes until its context is reset. */
export function checkHostedChoice(
	model: ModelChoice,
	observed: { readonly model: ModelChoiceOrNull; readonly persistent?: PersistentStatus } | undefined,
	target: HostedModel | undefined,
): void {
	const required = target
		? observed?.persistent?.hostedModels?.some(
				({ provider, model, api }) => provider === target.provider && model === target.model && api === target.api,
			)
		: observed?.persistent?.hostedRequired &&
			observed.model?.provider === model.provider &&
			observed.model.model === model.model;
	if (required)
		throw invalid(
			"args",
			"OpenAI requires persistent mode in this hosted context. Start a new session or reset the entire context before switching to standard mode.",
		);
}

/** Refuses `model` when it asks for persistent reasoning on a model that does not declare persistent support. */
async function checkPersistentCompatibility(
	list: Reference<typeof SessionModels>,
	model: ModelChoice,
	ctx: Ctx<PiRoamPrincipal>,
	pinned?: ModelInfo,
): Promise<void> {
	if (model.persistence !== "persistent") return;
	const info =
		pinned ??
		(await list.list!({}, ctx))
			.find((row) => row.provider === model.provider)
			?.models.find((item) => item.model === model.model);
	if (info === undefined) return;
	const compatibility = validateModelChoiceCompatibility(model, info);
	if (!compatibility.ok) throw invalid("args", `sessions: ${compatibility.message}`);
}

/** A hidden model can be copied by a reset or edited while it is the conversation's current model. */
export async function checkModel(
	host: Host<PiRoamPrincipal>,
	session: SessionId,
	{ model: choice, conversation }: { readonly model: ModelChoiceOrNull; readonly conversation?: ConversationKey },
	ctx: Ctx<PiRoamPrincipal>,
	inherited?: ModelChoiceOrNull,
): Promise<HostedModel | undefined> {
	const model = choice ?? inherited;
	if (!model || (choice === null && model.persistence !== "standard")) return undefined;
	return host.root(async (server) => {
		const list = await server.get(SessionModels, { workspace: session, agents: "own" });
		if (await listOffers(list, model, server)) {
			if (model.persistence === "standard") {
				// The same offered pi-ai definition the worker aliases to the provider thing's id.
				const { provider, model: id } = model;
				const definition = (await list.definition!({ provider, model: id }, server)) as Model<Api>;
				return { provider: definition.underlyingProvider ?? definition.provider, model: id, api: definition.api };
			}
			await checkPersistentCompatibility(list, model, server);
			return undefined;
		}
		const current =
			conversation === undefined
				? undefined
				: (await server.get(ConversationChoice, { session, conversation })).model.value;
		const pinned =
			choice === null || (current?.provider === model.provider && current.model === model.model)
				? await pinnedModel(session, model, server)
				: undefined;
		if (pinned === undefined) {
			// A reset copies an existing choice even after it disappears from the picker.
			if (choice === null) return undefined;
			throw forbidden(`sessions: model ${model.model} of ${model.provider} is not offered to session ${session}`, {
				message: messages.message("modelNotOffered"),
			});
		}
		if (model.persistence === "standard") return pinned.target;
		await checkPersistentCompatibility(list, model, server, pinned.info);
		return undefined;
	}, ctx);
}

/**
 * The `check` requirement of a make whose new session's agents in `workspace` run `model` (target §8): just before the
 * commit, as the server, it refuses the make (`forbidden`, `modelNotOfferedHere`) unless `SessionModels` of a new
 * session's agents there lists its model provider and that offers the model; the thinking level is not checked (the
 * held provider clamps it as it sends a request).
 */
export function modelOfferedCheck(workspace: WorkspaceId, model: ModelChoice): Requirement {
	return {
		kind: "check",
		check: async (ctx) => {
			const list = await ctx.get(SessionModels, { workspace, agents: "new" });
			if (!(await listOffers(list, model, ctx))) {
				throw forbidden(`sessions: model ${model.model} of ${model.provider} is not offered in ${workspace}`, {
					message: messages.message("modelNotOfferedHere"),
				});
			}
			await checkPersistentCompatibility(list, model, ctx);
		},
	};
}

/**
 * The location a move of session `session`'s conversation to `location` (as typed) stores: refused unless the machine
 * rule allows its machine there to `caller` (`checkMachine`: a person's Use, an agent's Work) and to the session's
 * agents (Work), each by its answer in the session (a thing that is no machine is not available); then placed on that
 * machine (`placedLocation`: refused when the folder is missing or the machine can't be reached).
 */
export async function placedMove(
	session: SessionId,
	location: LocationInput,
	caller: Caller,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<Location> {
	const things = await ctx.get(Things, {});
	checkMachine(location.machine, caller, await machineAnswer(things, session, location.machine, caller, ctx));
	const agents: Caller = { kind: "agent", session };
	checkMachine(location.machine, agents, await machineAnswer(things, session, location.machine, agents, ctx));
	return placedLocation(session, location, ctx);
}
