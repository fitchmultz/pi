// Open the same SQLite file on both sides of the session settings upgrade.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	admin,
	constant,
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	editor,
	type Facet,
	method,
	obj,
	openStore,
	opt,
	type PiRoamPrincipal,
	plugin,
	Server,
	sqliteBackend,
	until,
	viewer,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { callerKey, OneThing, openNodeSqliteDatabase, thingServer } from "@earendil-works/pi-roam/v1/server";
import { ids, ROOT_CONVERSATION, thingsStore, within } from "@earendil-works/pi-roam/v1/testing";
import { world } from "../../../test/things/world.ts";
import {
	AgentKind,
	DefaultsFields,
	FIRST_DEFAULTS,
	ModelChoiceOrNullV1,
	messages,
	SESSION_DEFAULTS_FIELDS,
	SessionDefaults,
	SessionDefaultsId,
	SessionDefaultsKind,
} from "../contract.ts";
import { DefaultsV1, Rows, serveDefaults } from "../defaults.ts";
import { sessionsPlugin } from "../plugin.ts";
import { Agents, AgentsV1, Conversations, ConversationsV1, NO_MACHINE, Settings, SettingsV1 } from "../tables.ts";

const Probe = plugin("test.sessions").local("upgrade", { version: 1, params: {}, members: { run: method() } });

const oldDefaults = obj({ ...SESSION_DEFAULTS_FIELDS, model: ModelChoiceOrNullV1 });
const OldDefaultsV1 = sessionsPlugin.thing("defaults", {
	version: 1,
	make: { atLeast: { people: editor, agents: admin } },
	override: true,
	appliesOnlyBelow: true,
	state: { defaults: oldDefaults },
	methods: { setFields: method(obj({ ...DefaultsFields, model: opt(ModelChoiceOrNullV1) }), oldDefaults) },
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["defaults"], atLeast: viewer },
		edit: {
			label: messages.message("tickEdit"),
			gives: ["read", "setFields"],
			atLeast: { people: editor, agents: admin },
		},
	},
	input: obj({ defaults: oldDefaults }),
	seed: { name: "Session defaults", input: { defaults: FIRST_DEFAULTS } },
});
const ForkDefaultsV2 = OldDefaultsV1.evolve(
	(e) => e.state("defaults", SessionDefaults).method("setFields", obj(DefaultsFields), SessionDefaults),
	{ input: obj({ defaults: SessionDefaults }) },
);
// Chord's table owner is the deployed local type's name.
const WriteSnapshot = sessionsPlugin.local("defaults-store", {
	version: 1,
	params: {},
	members: { write: method(obj({ id: SessionDefaultsId })) },
});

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

const upgradeTables = it("migrates v1 session tables without losing choices, reports, or defaults", async (test) => {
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

const upgradeDefaults = ([1, 2] as const).map((version) =>
	it(`opens a deployed v${version} defaults snapshot and serves its reader alongside v3`, async (test) => {
		const legacy = version === 1 ? OldDefaultsV1 : ForkDefaultsV2;
		const table = version === 1 ? DefaultsV1 : Rows;
		assert.equal(legacy.contract.fingerprint, version === 1 ? "9d35bf1455691b8d" : "1b92cb1a3dd19135");
		assert.equal(table.fingerprint, version === 1 ? "c67138e50f638708" : "2df84951e5fca5a8");
		const dir = await mkdtemp(join(tmpdir(), "roam-defaults-upgrade-"));
		test.after(() => rm(dir, { recursive: true, force: true }));
		const at = join(dir, "store.sqlite");
		const provider = ids.thing("provider", ModelProvider);
		const model = { provider, model: ids.model("astra"), thinking: "high" } as const;
		const defaults = {
			...FIRST_DEFAULTS,
			shared: false,
			model: version === 1 ? model : { ...model, persistence: "persistent" as const, renewPersistentDeadline: true },
		};
		const prior = defineFacet((host) => {
			// The old provider's registration gives this snapshot a real seeded thing and its versioned grants.
			const implement = () => ({
				defaults: () => constant(defaults),
				setFields: async () => defaults,
			});
			if (version === 1) {
				thingServer(host, OldDefaultsV1, { implement });
			} else {
				thingServer(host, ForkDefaultsV2, { implement });
			}
			host.serve(WriteSnapshot, (_, self) => {
				const rows = self.table(table);
				return {
					write: ({ id }, ctx) =>
						self.tx(async (tx) => {
							tx.put(rows, { sessionDefaults: id, machine: NO_MACHINE, provider, defaults });
							return null;
						}, ctx),
				};
			});
		});
		const before = await world(context, [{ name: "pi.sessions", facet: prior }], { at });
		const params = await (async () => {
			try {
				return await before.host.root(async (ctx) => {
					const store = await thingsStore(before.host, ctx);
					const one = await ctx.get(OneThing, { kind: legacy.name });
					const id = await until(one.thing, (value) => value !== "", within("legacy defaults", ctx));
					const thing = ids.thing(id, legacy);
					await (await ctx.get(WriteSnapshot, {})).write({ id: thing }, ctx);
					return { workspace: store.pi, thing };
				}, context);
			} finally {
				await before.close(context);
			}
		})();

		const merged = await world(context, [{ name: "pi.sessions", facet: defineFacet(serveDefaults) }], { at });
		try {
			await merged.host.root(async (ctx) => {
				const v3 = withTicks(await ctx.get(SessionDefaultsKind.contract, params), "edit");
				const old = withTicks(await ctx.get(legacy.contract, params), "edit");
				assert.ok(v3 && old);
				assert.deepEqual(v3.defaults.value, defaults);
				assert.deepEqual(old.defaults.value, defaults);
				const v1 = withTicks(await ctx.get(OldDefaultsV1.contract, params), "read");
				assert.deepEqual(v1?.defaults.value, { ...defaults, model });
				assert.deepEqual(v3.disabled.value, []);
				assert.deepEqual(await v3.switchTool({ tool: "manage", on: false }, ctx), ["manage"]);
				assert.deepEqual(await old.setFields({ shared: true }, ctx), { ...defaults, shared: true });
				assert.deepEqual(v3.defaults.value, { ...defaults, shared: true });
				assert.deepEqual(v3.disabled.value, ["manage"]);
			}, context);
			assert.deepEqual(merged.errors, []);
		} finally {
			await merged.close(context);
		}
	}),
);

await Promise.allSettled([upgradeTables, ...upgradeDefaults]);
