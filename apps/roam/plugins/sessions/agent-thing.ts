// The agent thing on the server (`thingServer`, target §9): the session's conversations, its subagents (archived and
// not), model, location and choices. The main conversation's model and location are the session's default too.
// Reading it never starts the worker. A subagent's tools allowlist only agents set. A move stores the folder as the
// machine spells it. Its `deleted` also runs when the session's make was refused after A's `making`: it stops the
// session's worker and deletes what it kept, runs the plugins' cleanup, then deletes A's rows.

import { type FacetHost, type ListOf, type PiRoamPrincipal, sessionOf } from "@earendil-works/pi-roam/v1";
import { ServerRuntime, thingServer } from "@earendil-works/pi-roam/v1/server";
import { checkModel, placedMove } from "./choice-checks.ts";
import { AgentKind, type CompactionSettings, type ConversationInfo, type ConversationSetting } from "./contract.ts";
import { FactsPublisher } from "./facts.ts";
import { withPlacedLocation } from "./placed-fields.ts";
import { AgentStore } from "./store.ts";
import { modelV1 } from "./tables.ts";

/** Version 1 holders have closed row schemas, including nested per-model compaction overrides. */
function policyV1({
	providerSummary: _summary,
	pruneSearchTools: _prune,
	modelOverrides: _overrides,
	...policy
}: CompactionSettings) {
	return policy;
}

function settingV1({ maxTurns: _maxTurns, model, compaction, ...rest }: ConversationSetting) {
	const row = { ...rest, ...(model === undefined ? {} : { model: modelV1(model) }) };
	if (compaction === undefined) return row;
	if (compaction === null) return { ...row, compaction };
	const policy = policyV1(compaction);
	if (compaction.modelOverrides === undefined) return { ...row, compaction: policy };
	const modelOverrides = Object.fromEntries(
		Object.entries(compaction.modelOverrides).map(([key, value]) => [key, policyV1(value)]),
	);
	return { ...row, compaction: { ...policy, modelOverrides } };
}

function conversationsV1<T extends ConversationInfo>(list: ListOf<T>) {
	return {
		...list,
		rows: list.rows.map(({ persistent: _persistent, model, ...row }) => ({ ...row, model: modelV1(model) })),
	};
}

/** Serves the agent kind on `host`. */
export function serveAgentThing(host: FacetHost<PiRoamPrincipal>): void {
	thingServer(host, AgentKind, {
		accepts: {
			1: {
				state: {
					model: modelV1,
					conversations: conversationsV1,
					subagents: conversationsV1,
					archivedSubagents: conversationsV1,
					settings: (list) => ({ ...list, rows: list.rows.map(settingV1) }),
				},
				methods: {
					setModel: { args: (old) => old },
					setCompaction: { args: (old) => old },
					addAgent: { args: (old) => old },
				},
			},
		},
		implement: ({ thing: agentThing, workspace, caller, self }) => {
			const store = self.get(AgentStore, {});
			const facts = self.get(FactsPublisher, {});
			const runtime = self.registry(ServerRuntime);
			// A's one workspace is its session.
			const session = sessionOf(workspace);
			// The desired columns alone: a report (the observed ones) runs it not again.
			const row = self.liveQuery(store.desired.one, { agentThing }, { first: 1 });
			return {
				// Read whole, as a screen shows them; followed only while watched.
				conversations: self.list("conversations", [[store.conversations.ofAgentThing, { agentThing }]]).value,
				subagents: self.list("subagents", [[store.subagents.of, { agentThing, archived: false }]]).value,
				archivedSubagents: self.list("archivedSubagents", [[store.subagents.of, { agentThing, archived: true }]])
					.value,
				settings: self.list("settings", [[store.settings.ofAgentThing, { agentThing }]]).value,
				model: self.derive([row], ([{ rows }]) => rows[0]?.model ?? null),
				location: self.derive([row], ([{ rows }]) => rows[0]?.location ?? null),
				main: self.derive([row], ([{ rows }]) => rows[0]?.main ?? null),
				setModel: async (args, ctx) => {
					// Resetting a named subagent copies the session default, including explicit standard mode; with no saved
					// default it copies main's explicit saved choice, else the owner conversation's applied model.
					const reset =
						args.model === null &&
						args.conversation !== undefined &&
						(await store.settings.one.page({ agentThing, conversation: args.conversation }, 1, ctx)).items[0]
							?.name;
					const desired = row.value.rows[0];
					let inherited = reset ? (desired?.model ?? null) : undefined;
					if (reset && inherited === null && desired !== undefined) {
						const saved = await store.settings.one.page({ agentThing, conversation: desired.main }, 1, ctx);
						inherited = saved.items[0]?.model ?? null;
						if (inherited === null) {
							const owner = await store.observed.one.page({ agentThing, conversation: desired.main }, 1, ctx);
							inherited = owner.items[0]?.model ?? null;
						}
					}
					const target = await checkModel(runtime.value.host, session, args, ctx, inherited);
					return store.setModel(
						{ agentThing, ...args, ...(reset ? { inherited } : {}), ...(target ? { target } : {}) },
						ctx,
					);
				},
				// Placed once: every write of the move stores the same spelling.
				moveLocation: async ({ location, ...at }, ctx) => {
					const placed = location === null ? null : await placedMove(session, location, caller, ctx);
					await store.moveLocation(
						{
							agentThing,
							...at,
							location: placed,
							...(caller.kind === "person" ? { person: caller.person } : {}),
							...(caller.kind === "agent" ? { movingSession: caller.session } : {}),
						},
						ctx,
					);
					await facts.publish({ session }, ctx);
					return placed;
				},
				setCompaction: (args, ctx) => store.setCompaction({ agentThing, ...args }, ctx),
				setMaxTurns: (args, ctx) => store.setMaxTurns({ agentThing, ...args }, ctx),
				// Spawn's, the agents' only: a subagent's tools are the main agent's to choose.
				setTools: (args, ctx) => store.setTools({ agentThing, ...args }, ctx),
				archiveAgent: (args, ctx) => store.archive({ agentThing, ...args }, ctx),
				// The session's summary names its main conversation: published with it, as a report's change is.
				setMain: async (args, ctx) => {
					await store.setMain({ agentThing, ...args }, ctx);
					await facts.publish({ session }, ctx);
					return null;
				},
				// Spawn's, the agents' only: its first choices checked as each choice's own method checks it.
				addAgent: async (agent, ctx) => {
					if (agent.model !== undefined && agent.model !== null)
						await checkModel(runtime.value.host, session, { model: agent.model }, ctx);
					const placed = await withPlacedLocation(agent, (location) => placedMove(session, location, caller, ctx));
					return store.addAgent({ agentThing, agent: placed }, ctx);
				},
			};
		},
		making: async ({ thing: agentThing, workspace, input: { model, location, standIn, maxTurns } }, ctx) => {
			await (await ctx.get(AgentStore, {})).insert(
				{
					agentThing,
					session: sessionOf(workspace),
					model,
					location: location.kind === "nowhere" ? null : location.location,
					standIn: standIn ?? "",
					...(maxTurns === undefined ? {} : { maxTurns }),
				},
				ctx,
			);
		},
		// After the make's commit (a refused make has none), from the make's own values: its maker, the location it
		// started at (its input) and its time (A's `createdAt`), so a move meanwhile or a retry changes nothing. A
		// scratch folder is no recent folder: it serves this session alone.
		made: async ({ thing: agentThing, input: { location }, by }, ctx) => {
			if (by.kind === "person" && location.kind === "at")
				await (await ctx.get(AgentStore, {})).remember(
					{ agentThing, person: by.person, location: location.location },
					ctx,
				);
			const [row] = (await (await ctx.get(AgentStore, {})).agents.one.page({ agentThing }, 1, ctx)).items;
			if (row?.location !== null && row !== undefined)
				await (await ctx.get(FactsPublisher, {})).publish({ session: row.session }, ctx);
		},
		deleted: async (agentThing, ctx) => {
			await (await ctx.get(AgentStore, {})).remove({ agentThing }, ctx);
		},
	});
}
