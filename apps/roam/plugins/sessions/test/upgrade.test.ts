// Open the same SQLite file on both sides of the session settings upgrade.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	type Facet,
	method,
	openStore,
	type PiRoamPrincipal,
	plugin,
	Server,
	sqliteBackend,
} from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { callerKey, openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import { ids, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { AgentKind, SessionDefaultsKind } from "../contract.ts";
import { DefaultsV1, Rows } from "../defaults.ts";
import { Agents, AgentsV1, Conversations, ConversationsV1, NO_MACHINE, Settings, SettingsV1 } from "../tables.ts";

const Probe = plugin("test.sessions").local("upgrade", { version: 1, params: {}, members: { run: method() } });

async function deploy(path: string, facet: Facet<PiRoamPrincipal>): Promise<void> {
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	const host = createHost<PiRoamPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		principalKey: callerKey,
		store,
		onError: (error) => assert.fail(error.kind),
	});
	try {
		await host.load([{ name: "sessions", facet }], context);
		await (await host.get(Probe, {}, context)).run(context);
	} finally {
		await host.close(context);
		await store.close(context);
	}
}

await it("opens version 1 session tables, preserving choices, reports, and defaults before writing version 2", async (test) => {
	// Fingerprints of the released definitions, not of a fixture built with today's model schema.
	assert.deepEqual(
		[AgentsV1, SettingsV1, ConversationsV1, DefaultsV1].map((table) => table.fingerprint),
		["761a8c18dce8985f", "adb6bce1d54b1ada", "094e2ed4f66148e9", "c67138e50f638708"],
	);
	const dir = await mkdtemp(join(tmpdir(), "roam-sessions-upgrade-"));
	test.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "store.sqlite");
	const agentThing = ids.thing("agent", AgentKind);
	const sessionDefaults = ids.thing("defaults", SessionDefaultsKind);
	const session = ids.session("session");
	const provider = ids.thing("provider", ModelProvider);
	const model = { provider, model: ids.model("astra"), thinking: "high" } as const;
	const key = { agentThing, conversation: ROOT_CONVERSATION };
	const at = ids.epochMs(42);
	const agent = {
		agentThing,
		session,
		model,
		provider,
		machine: NO_MACHINE,
		location: null,
		createdAt: at,
		incarnation: "worker",
		seq: 5,
		run: { kind: "idle" },
		busy: 0,
		pending: 0,
		lastMessageAt: at,
		answeredAt: at,
		wakeAt: at,
		standIn: "",
		main: ROOT_CONVERSATION,
		active: 0,
	} as const;
	const setting = {
		...key,
		session,
		provider,
		machine: NO_MACHINE,
		model: { kind: "set", value: model },
		location: { kind: "unset" },
		compaction: { kind: "set", value: { keepRecentTokens: 8192, modelOverrides: { astra: { enabled: true } } } },
		name: "",
	} as const;
	const observed = {
		...key,
		name: "main",
		model,
		location: null,
		run: { kind: "idle" },
		lastActivityAt: at,
		archived: 0,
		subagent: 0,
		forked: 0,
	} as const;
	const defaults = {
		sessionDefaults,
		machine: NO_MACHINE,
		provider,
		defaults: { model, location: null, shared: true, opensWith: null },
	};
	await deploy(
		path,
		defineFacet((host) => {
			host.serve(Probe, (_, self) => {
				const a = self.table(AgentsV1);
				const s = self.table(SettingsV1);
				const c = self.table(ConversationsV1);
				const d = self.table(DefaultsV1);
				return {
					run: async (ctx) => {
						await self.tx(async (tx) => {
							tx.put(a, agent);
							tx.put(s, setting);
							tx.put(c, observed);
							tx.put(d, defaults);
						}, ctx);
						return null;
					},
				};
			});
		}),
	);
	await deploy(
		path,
		defineFacet((host) => {
			host.serve(Probe, (_, self) => {
				const a = self.table(Agents);
				const s = self.table(Settings);
				const c = self.table(Conversations);
				const d = self.table(Rows);
				return {
					run: async (ctx) => {
						assert.deepEqual(await a.get({ agentThing }, ctx), agent);
						assert.deepEqual(await s.get(key, ctx), setting);
						assert.deepEqual(await c.get(key, ctx), observed);
						assert.deepEqual(await d.get({ sessionDefaults }, ctx), defaults);
						await self.tx(async (tx) => {
							tx.update(a, { agentThing }, { maxTurns: 8 });
							tx.update(s, key, { maxTurns: { kind: "set", value: 3 } });
							tx.update(c, key, { persistent: { active: true, clock: "client" } });
						}, ctx);
						assert.equal((await a.get({ agentThing }, ctx))?.maxTurns, 8);
						assert.deepEqual((await s.get(key, ctx))?.maxTurns, { kind: "set", value: 3 });
						assert.deepEqual((await c.get(key, ctx))?.persistent, { active: true, clock: "client" });
						return null;
					},
				};
			});
		}),
	);
});
