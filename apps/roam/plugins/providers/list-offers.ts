// Whether a model provider list (`SessionModels`, held by the caller as the server) offers a model (target §14).
// The choice's thinking level is not checked: the held provider clamps it as it sends a request.

import {
	type Ctx,
	type PiRoamPrincipal,
	PluginError,
	type Reference,
	type SessionId,
	until,
} from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { type AnyModel, isModelType } from "@earendil-works/pi-roam/v1/server";
import type { ModelInfo, SessionModels } from "./contract.ts";
import { modelInfo } from "./model-definitions.ts";
import { ModelProviderModels, NOT_OFFERED, WorkerDefinitions } from "./own.ts";

/** A saved selection can be hidden, but the worker must still be able to use its chat definition. */
export type PinnedModel = {
	readonly info: ModelInfo;
	readonly target: { readonly provider: string; readonly api: string; readonly model: string };
};

/** A saved selection's summary and resolved provider identity, while hidden from new picks. */
export async function pinnedModel(
	session: SessionId,
	{ provider, model }: ModelChoice,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<PinnedModel | undefined> {
	const definitions = await ctx.get(WorkerDefinitions, { workspace: session });
	try {
		const found = await definitions.definition!({ provider, model, pinned: true }, ctx);
		const definition = found.definition as AnyModel;
		if (!isModelType(definition, "chat")) return undefined;
		return {
			info: modelInfo(definition),
			target: {
				provider: definition.underlyingProvider ?? definition.provider,
				api: definition.api,
				model: definition.id,
			},
		};
	} catch (error) {
		if (error instanceof PluginError && error.code === NOT_OFFERED) return undefined;
		throw error;
	}
}

/** Whether `list` (held in `ctx`) offers `model`: complete, the provider listed, the model in its rows. */
export async function listOffers(
	list: Reference<typeof SessionModels>,
	model: ModelChoice,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<boolean> {
	await until(list.complete, (complete) => complete, ctx);
	if (!list.providers.value.includes(model.provider)) return false;
	// The rows are sent only while followed: one look, then let go.
	const rows = await (await ctx.get(ModelProviderModels, { provider: model.provider })).models.watch(ctx);
	const offered = rows.value.rows.some((info) => info.model === model.model);
	await rows.stop();
	return offered;
}
