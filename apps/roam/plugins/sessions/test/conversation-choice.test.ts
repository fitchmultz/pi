// `ConversationChoice` (`conversation-choice.ts`): one conversation's model choice as its composer shows it (its own,
// else the session's for the main conversation, else its worker's reported model), its subagent's name and whether it
// is archived, live (a name from the registration, a model from each report); for a person let in on the session's
// agent thing (live: refused at once when not), never a worker, an outsider refused.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type Reference,
	sessionOf,
	until,
} from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { builtInKindOf, ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { makeThing, makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { CredentialSignIns } from "@earendil-works/pi-roam/v1/server/auth";
import {
	builtInPlugin,
	ids,
	owner,
	pluginFacet,
	ROOT_CONVERSATION,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { agentThingOf } from "../../../test/sessions-server.ts";
import { AgentKind, ConversationChoice, type ConversationInfo, SessionWorkspace } from "../contract.ts";
import { type SessionsServer, sessionsServer, withModels } from "./sessions.ts";

let s: SessionsServer;

const model = (id: string) => ({
	provider: ids.thing("p", ModelProvider),
	model: ids.model(id),
	thinking: "off" as const,
});

/** Runs `fn` with `principal` holding conversation `conversation`'s choice in `session`. */
function choiceOf<T>(
	principal: PiRoamPrincipal,
	session: Parameters<SessionsServer["agentOf"]>[0],
	conversation: ConversationKey,
	fn: (held: Reference<typeof ConversationChoice>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
): Promise<T> {
	return s.n.host.root(async (ctx) => fn(await ctx.get(ConversationChoice, { session, conversation }), ctx), context, {
		principal,
	});
}

it("edits a hidden selection's reasoning but refuses to select it anew", async (t) => {
	const server = await testServer({}, context);
	t.after(() => server.close(context));
	const ann = await owner(server, context);
	const kind = builtInKindOf("openai")!;
	const { workspace, thing } = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const by = { kind: "person", person: ann.person } as const;
		const pi = await things.pi({}, ctx);
		const vault = await ctx.get(OneThing, { kind: FileVaultKind.name });
		await until(vault.thing, (id) => id !== "", within("the file vault", ctx));
		const attempt = await (await ctx.get(CredentialSignIns, { person: ann.person })).hold(
			{ flow: flowOf(kind), credential: { type: "api_key", key: "test-only" } },
			ctx,
		);
		const { thing } = await makeThing(things, kind, { workspace: pi, name: "Models", input: { attempt }, by }, ctx);
		const { workspace } = await makeWorkspace(
			things,
			SessionWorkspace,
			{ workspace: pi, name: "Robot", input: { model: null, location: null }, by },
			ctx,
		);
		return { workspace, thing };
	}, context);
	const session = sessionOf(workspace);
	const agent = await agentThingOf(server.host, session, context);
	await server.host.root(
		async (ctx) => {
			const provider = await ctx.get(kind.contract, { workspace, thing });
			const models = await until(provider.models, (value) => value.rows.length > 0, within("models", ctx));
			const model = models.rows.find((item) => item.persistent !== undefined)!.model;
			const choice = { provider: ids.thing(thing, ModelProvider), model, thinking: "high" } as const;
			const ref = await ctx.get(AgentKind.contract, { workspace, thing: agent });
			const conversation = ROOT_CONVERSATION;
			await ref.setModel!({ conversation, model: choice }, ctx);
			await provider.setOverride!({ model, patch: { hidden: true } }, ctx);
			await until(
				provider.models,
				(value) => !value.rows.some((item) => item.model === model),
				within("hidden", ctx),
			);
			const updated = { ...choice, persistence: "persistent" } as const;
			await ref.setModel!({ conversation, model: updated }, ctx);
			assert.deepEqual((await ctx.get(ConversationChoice, { session, conversation })).model.value, updated);
			await ref.setModel!({ conversation, model: null }, ctx);
			await assert.rejects(ref.setModel!({ conversation, model: updated }, ctx), { code: "forbidden" });
		},
		context,
		{ principal: ann },
	);
});

it("refuses resetting a subagent to a hidden default with a hosted window", async (t) => {
	const server = await sessionsServer(context, [
		await pluginFacet(builtInPlugin("secrets"), "server", context),
		...(await withModels(context)),
	]);
	t.after(() => server.close());
	const ann = await owner(server.n, context);
	const by = { kind: "person", person: ann.person } as const;
	const kind = builtInKindOf("openai")!;
	const { pi, providerThing, hosted, alternate } = await server.n.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		const vault = await ctx.get(OneThing, { kind: FileVaultKind.name });
		await until(vault.thing, (id) => id !== "", within("the file vault", ctx));
		const attempt = await (await ctx.get(CredentialSignIns, { person: ann.person })).hold(
			{ flow: flowOf(kind), credential: { type: "api_key", key: "test-only" } },
			ctx,
		);
		const { thing } = await makeThing(things, kind, { workspace: pi, name: "Models", input: { attempt }, by }, ctx);
		const provider = await ctx.get(kind.contract, { workspace: pi, thing });
		const models = await until(
			provider.models,
			(value) => value.rows.some((row) => row.persistent !== undefined),
			within("models", ctx),
		);
		const hosted = models.rows.find((row) => row.persistent !== undefined)!;
		const alternate = models.rows.find((row) => row.model !== hosted.model);
		assert.ok(alternate !== undefined, "another model for the subagent");
		return { pi, providerThing: thing, hosted: hosted.model, alternate: alternate.model };
	}, context);
	const provider = ids.thing(providerThing, ModelProvider);
	const session = await server.session("Robot");
	const agentThing = await server.agentOf(session);
	const sub = ids.conversation("7");
	const main = { provider, model: hosted, thinking: "high", persistence: "standard" } as const;
	const own = { provider, model: alternate, thinking: "off" } as const;
	await server.store.setModel({ agentThing, model: main }, context);
	await server.store.addAgent({ agentThing, agent: { conversation: sub, name: "reviewer", model: own } }, context);
	server.current.set(session, "worker");
	await server.store.report(
		{
			session,
			incarnation: "worker",
			report: {
				kind: "whole",
				seq: 1,
				run: { kind: "idle" },
				busy: 0,
				conversations: [
					{
						conversation: ROOT_CONVERSATION,
						name: ROOT_CONVERSATION,
						model: main,
						location: null,
						run: { kind: "idle" },
						lastActivityAt: ids.epochMs(1),
					},
					{
						conversation: sub,
						name: "reviewer",
						model: own,
						location: null,
						run: { kind: "idle" },
						lastActivityAt: ids.epochMs(2),
						persistent: {
							active: false,
							hostedModels: [{ provider: "openai", api: "openai-responses", model: hosted }],
						},
					},
				],
				lastMessageAt: ids.epochMs(2),
				answeredAt: ids.epochMs(0),
				wakeAt: null,
				active: false,
			},
		},
		context,
	);
	await server.n.host.root(
		async (ctx) => {
			const providerRef = await ctx.get(kind.contract, { workspace: pi, thing: providerThing });
			await providerRef.setOverride!({ model: hosted, patch: { hidden: true } }, ctx);
			await until(
				providerRef.models,
				(value) => !value.rows.some((row) => row.model === hosted),
				within("hidden", ctx),
			);
		},
		context,
		{ principal: ann },
	);
	await server.n.holding({ kind: "worker", session }, session, agentThing, async (ref, ctx) => {
		await assert.rejects(ref.setModel!({ conversation: sub, model: null }, ctx), /requires persistent mode/);
		assert.deepEqual(
			(await server.store.settings.one.page({ agentThing, conversation: sub }, 1, ctx)).items[0]?.model,
			own,
		);
	});
});

describe("a conversation's choice", () => {
	beforeEach(async () => {
		s = await sessionsServer(context);
	});

	afterEach(() => s.close());

	it("is its own, else the session's for the main conversation, else a subagent's reported model; live", async () => {
		const session = await s.session("Robot");
		const agent = await s.agentOf(session);
		const ann = await s.n.person("Ann");
		const sub = ids.conversation("7");
		await s.store.addAgent({ agentThing: agent, agent: { conversation: sub, name: "reviewer" } }, context);
		s.current.set(session, "w1");
		const reported: ConversationInfo = {
			conversation: sub,
			name: "reviewer",
			model: model("seen"),
			location: null,
			run: { kind: "idle" },
			lastActivityAt: ids.epochMs(2),
		};
		await s.store.report(
			{
				session,
				incarnation: "w1",
				report: {
					kind: "whole",
					seq: 1,
					run: { kind: "idle" },
					busy: 0,
					conversations: [
						reported,
						{
							...reported,
							conversation: ROOT_CONVERSATION,
							model: { ...model("default"), persistence: "persistent" },
							persistent: { active: true, clock: "hosted", hostedRequired: true },
						},
					],
					lastMessageAt: ids.epochMs(0),
					answeredAt: ids.epochMs(0),
					wakeAt: null,
					active: false,
				},
			},
			context,
		);
		await choiceOf(ann, session, ROOT_CONVERSATION, async (held, ctx) => {
			// Main already runs its persistent model, so a default-only write leaves it and its hosted context alone.
			await s.store.setModel(
				{ agentThing: agent, model: { ...model("default"), persistence: "standard" } },
				context,
			);
			assert.deepEqual(held.applied.value, { ...model("default"), persistence: "persistent" });
			await s.store.setModel({ agentThing: agent, model: model("default") }, context);
			await until(held.model, (value) => value?.model === "default", within("the session's", ctx));
			assert.deepEqual(held.model.value, model("default"));
			assert.deepEqual(held.applied.value, { ...model("default"), persistence: "persistent" });
			assert.equal(held.name.value, null, "the main conversation is no subagent");
			await s.store.setModel({ agentThing: agent, conversation: ROOT_CONVERSATION, model: model("own") }, context);
			await until(held.model, (value) => value?.model === "own", within("its own", ctx));
		});
		await choiceOf(ann, session, sub, async (held, ctx) => {
			await until(held.model, (value) => value?.model === "seen", within("the reported one", ctx));
			assert.equal(held.name.value, "reviewer");
			assert.equal(held.archived.value, false);
			await s.store.archive({ agentThing: agent, conversation: sub, archived: true }, context);
			await until(held.archived, (value) => value, within("archived", ctx));
		});
	});

	// Held before the spawn: a subagent's composer opens as the tool registers it.
	it("takes a subagent's name at its registration and its reported model as reports change it", async () => {
		const session = await s.session("Robot");
		const agent = await s.agentOf(session);
		const ann = await s.n.person("Ann");
		const sub = ids.conversation("7");
		s.current.set(session, "w1");
		const seen = (id: string): ConversationInfo => ({
			conversation: sub,
			name: "reviewer",
			model: model(id),
			location: null,
			run: { kind: "idle" },
			lastActivityAt: ids.epochMs(2),
		});
		await choiceOf(ann, session, sub, async (held, ctx) => {
			assert.equal(held.name.value, null, "not registered yet");
			await s.store.addAgent({ agentThing: agent, agent: { conversation: sub, name: "reviewer" } }, context);
			await until(held.name, (name) => name === "reviewer", within("the name", ctx));
			await s.store.report(
				{
					session,
					incarnation: "w1",
					report: {
						kind: "whole",
						seq: 1,
						run: { kind: "idle" },
						busy: 0,
						conversations: [{ ...seen("first"), persistent: { active: true, deadlineAt: ids.epochMs(5000) } }],
						lastMessageAt: ids.epochMs(0),
						answeredAt: ids.epochMs(0),
						wakeAt: null,
						active: false,
					},
				},
				context,
			);
			await until(held.model, (value) => value?.model === "first", within("the reported model", ctx));
			assert.deepEqual(held.persistent.value, { active: true, deadlineAt: ids.epochMs(5000) });
			await s.store.report(
				{ session, incarnation: "w1", report: { kind: "changes", seq: 2, conversations: [seen("next")] } },
				context,
			);
			await until(held.model, (value) => value?.model === "next", within("the next report's", ctx));
			assert.equal(held.persistent.value?.deadlineAt, 5000);
		});
	});

	it("is a person's while let in on the session's agent thing, refused at once when not, let in again", async () => {
		const session = await s.session("Robot");
		const agent = await s.agentOf(session);
		const ann = await s.n.person("Ann");
		const person = { kind: "person", person: ann.person } as const;
		await choiceOf(ann, session, ROOT_CONVERSATION, async (held, ctx) => {
			await s.n.role(session, agent, person, "none");
			await until(held.state, (state) => state.kind === "failed", within("refused", ctx));
		});
		await s.n.role(session, agent, person, undefined);
		await choiceOf(ann, session, ROOT_CONVERSATION, async (held, ctx) => {
			await until(held.state, (state) => state.kind === "live", within("let in again", ctx));
		});
	});

	// People's pages hold it; no worker does: its own session's worker and another session's are refused alike.
	it("is no worker's, its own session's or another's", async () => {
		const session = await s.session("Robot");
		const setup = await s.session("Setup");
		await s.n.role(session, await s.agentOf(session), { kind: "agent", session: setup }, "viewer");
		for (const worker of [session, setup]) {
			await assert.rejects(
				s.n.host.root(
					async (ctx) =>
						ctx.get(ConversationChoice, { session, conversation: ROOT_CONVERSATION }, { readyTimeout: 300 }),
					context,
					{ principal: { kind: "worker", session: worker } },
				),
				`the worker of ${worker === session ? "its own session" : "another session"} refused`,
			);
		}
	});

	it("is refused to someone not let in on the session's agent thing", async () => {
		const secret = await s.session("Secret", { shared: false });
		const ann = await s.n.person("Ann");
		await assert.rejects(
			s.n.host.root(
				async (ctx) =>
					ctx.get(ConversationChoice, { session: secret, conversation: ROOT_CONVERSATION }, { readyTimeout: 300 }),
				context,
				{ principal: ann },
			),
		);
	});
});
