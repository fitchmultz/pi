// The context meter's input: Durable's own estimate of the committed active context, before the view is redacted.

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import type { NativeWatchable, PiRoamPrincipal, Self, Watchable } from "@earendil-works/pi-roam/v1";
import {
	type AgentState,
	type Conversation,
	type ConversationView,
	estimateContext,
} from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, SessionModelCatalog } from "@earendil-works/pi-roam/v1/worker/harness";
import type { ContextUsage } from "./contract.ts";

type Source = { readonly conversation: Conversation; readonly open: OpenHarness };

type Basis = {
	readonly source: Source;
	readonly at: EntryId | undefined;
	readonly choice: AgentState["model"];
	readonly model: Model<Api> | undefined;
};

/** One observation and one estimate per followed conversation, shared by all readers. */
export function followContextUsage(
	self: Self<PiRoamPrincipal>,
	harness: NativeWatchable<OpenHarness | undefined>,
	id: ConversationId,
): { readonly raw: Watchable<ConversationView | null>; readonly contextUsage: Watchable<ContextUsage | null> } {
	// A raw view and its reader must come from the same attachment, even across a reload of the harness.
	const sources = new WeakMap<ConversationView, Source>();
	const raw = self.follow(harness, async (open, observer, ctx) => {
		const conversation = await open.durable.conversation(id, ctx);
		if (conversation === undefined) {
			return { value: null, detach: () => undefined };
		}
		const source = { conversation, open };
		const observation = await open.durable.observeConversation(
			id,
			{
				advance: (call, context) => {
					if (call.kind === "value") {
						sources.set(call.value, source);
					}
					observer.advance(call, context);
				},
				end: (end) => observer.end(end),
			},
			ctx,
		);
		sources.set(observation.value, source);
		return observation;
	});
	let basis: Basis | undefined;
	let revision = 0;
	// A provider can arrive or change API without an AgentDoc change or a new transcript entry.
	const models = self.registry(SessionModelCatalog);
	const request = self.derive([raw, models], ([value, catalog]) => {
		const next = value === null ? undefined : basisOf(value, sources.get(value), catalog);
		if (!sameBasis(basis, next)) {
			basis = next;
			revision++;
		}
		return revision;
	});
	const measured = self.writable<{ readonly revision: number; readonly usage: ContextUsage } | undefined>(undefined);
	self.on(request, async ({ value }, ctx) => {
		const current = basis;
		if (current === undefined || value !== revision) {
			return;
		}
		// A Chord routine runs outside Durable's commit and folds updates while the read is out. An explicit cutoff
		// keeps a newer commit from being measured and published against this view.
		const tokens =
			current.at === undefined
				? 0
				: estimateContext(await current.source.conversation.context(ctx, { at: current.at }), [], current.model);
		if (ctx.abortSignal?.aborted === true || value !== revision) {
			return;
		}
		measured.set({
			revision: value,
			usage: {
				tokens,
				model:
					current.choice === undefined
						? null
						: { provider: current.choice.provider, model: current.choice.modelId },
			},
		});
	});
	const contextUsage = self.derive([request, measured], ([value, sample]) =>
		sample?.revision === value ? sample.usage : null,
	);
	return { raw, contextUsage };
}

function basisOf(
	view: ConversationView,
	source: Source | undefined,
	catalog: SessionModelCatalog | undefined,
): Basis | undefined {
	if (source === undefined) {
		throw new Error("The context view has no conversation source");
	}
	// A reload can replace the catalog before the Durable observer attaches to that same harness.
	if (catalog?.harness !== source.open) {
		return undefined;
	}
	// Durable's view carries its own committed AgentDoc as JSON.
	const choice = (view.docs["pi.agent"] as AgentState | undefined)?.model;
	const model = choice === undefined ? undefined : catalog.models.getModel(choice.provider, choice.modelId);
	if (choice !== undefined && model === undefined) {
		return undefined;
	}
	return { source, choice, model, at: view.entries.at(-1)?.id ?? view.before };
}

/** A progress or inbox update leaves the estimate valid; an append or a different model does not. */
function sameBasis(a: Basis | undefined, b: Basis | undefined): boolean {
	return (
		a === b ||
		(a !== undefined &&
			b !== undefined &&
			a.source === b.source &&
			a.at === b.at &&
			a.model === b.model &&
			a.choice?.provider === b.choice?.provider &&
			a.choice?.modelId === b.choice?.modelId)
	);
}
