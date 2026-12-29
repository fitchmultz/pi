// Orphaned fixed things from disabled vs permanently uninstalled plugins (`list-rows.ts`, `tree.ts`, `store.ts`):
// - Disabling (excluding) a plugin hides its fixed things from `ThingsList`, `ManagedThingsList`, and `Locate`
//   (including inherited/hidden rows in child workspaces and agents-only bare rows) without deleting DB records;
//   non-fixed unregistered things stay listed with `available: false`; re-enabling restores fixed things intact.
// - Permanently uninstalling a plugin (confirmed absent from `plugins.rows()`) marks its unregistered rows
//   `uninstalled: true` and permits deleting its fixed orphans while still refusing `move`.
// - Broken/refused/reloading plugins still present in `plugins.rows()`, cold-startup unreadable manifests scoped by
//   origin namespace, and unknown discovery state (no `ServerRuntime.plugins`) protect fixed things safely.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	type FollowObserver,
	isChordError,
	type KindName,
	NO_KIND,
	NOT_ASKED,
	obj,
	type PiRoamPrincipal,
	type PluginFacet,
	type PluginName,
	type PluginRow,
	type PluginSwitch,
	type PluginVerdict,
	plugin,
	type Source,
	type ThingId,
	until,
	viewer,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { type DiscoveryRows, thingServer } from "@earendil-works/pi-roam/v1/server";
import { ids, standInConfig, within } from "@earendil-works/pi-roam/v1/testing";
import { runtimeFacet } from "../../src/api/v1/testing/things-host.ts";
import type { AppliedIdentity } from "../../src/applied-plugins.ts";
import { FollowedValue } from "../../src/followed-value.ts";
import { idlePluginsView } from "../../src/idle-plugins-view.ts";
import { PluginFailures } from "../../src/plugin-failures.ts";
import { ThingsStore } from "../../src/things/contract.server.ts";
import { ManagedThingsList, ThingsList } from "../../src/things/lists.ts";
import { Locate } from "../../src/things/locate.ts";
import { NO_PARENT } from "../../src/things/tables.ts";
import { TestArea } from "./kinds.ts";
import { type World, world } from "./world.ts";

const acme = {
	plugin: ids.plugin("acme.widgets"),
	folder: "acme-widgets",
};
const BY: Source = { kind: "plugin", plugin: ids.plugin("test.maker") };

const widgetsPlugin = plugin("acme.widgets");
const label = (key: string) => ({ namespace: "acme.widgets", key, params: [] });

const FixedKind = widgetsPlugin.thing("fixed", {
	version: 1,
	input: obj({}),
	ticks: { use: { label: label("use"), atLeast: viewer } },
	seed: { name: "Fixed widget", input: {} },
});

const AgentFixedKind = widgetsPlugin.thing("agents", {
	version: 1,
	input: obj({}),
	ticks: { run: { label: label("run"), for: "agents", atLeast: viewer } },
	seed: { name: "Agent widget", input: {} },
});

const PlainKind = widgetsPlugin.thing("plain", {
	version: 1,
	input: obj({}),
	ticks: { use: { label: label("use"), atLeast: viewer } },
});

const WIDGETS_ACTIVE: PluginFacet<PiRoamPrincipal> = {
	name: acme.folder,
	facet: defineFacet((host) => {
		thingServer(host, FixedKind, { implement: () => ({}) });
		thingServer(host, AgentFixedKind, { implement: () => ({}) });
		thingServer(host, PlainKind, { implement: () => ({}) });
	}),
};

const EMPTY_FACET = defineFacet(() => {});

function pluginRow(
	verdict: PluginVerdict = { kind: "chosen" },
	pluginSwitch: PluginSwitch | null = { kind: "free", on: true, from: "default" },
): PluginRow {
	return {
		plugin: ids.pluginPath(acme.folder),
		root: "/installed",
		rootRequired: false,
		dir: `/installed/${acme.folder}`,
		facets: ["server"],
		origin: "installed",
		manifest: {
			name: acme.plugin,
			version: "1.0.0",
			title: "Acme Widgets",
			description: "Widgets for tests.",
			icon: null,
			requires: [],
			default: "on",
		},
		warnings: [],
		docs: { readme: false, changelog: false },
		verdict,
		switch: verdict.kind === "chosen" ? pluginSwitch : null,
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

/** The error code and message key of a rejected call. */
async function refusal(call: Promise<unknown>): Promise<string> {
	try {
		await call;
		return "ok";
	} catch (error) {
		if (!isChordError(error)) {
			return "?";
		}
		const details = error.details;
		const message =
			typeof details === "object" && details !== null && "message" in details ? details.message : undefined;
		const key =
			typeof message === "object" && message !== null && "key" in message && typeof message.key === "string"
				? message.key
				: "";
		return `${error.code} ${key}`.trim();
	}
}

let active: World | undefined;

afterEach(async () => {
	await active?.close(context);
	active = undefined;
});

async function setupWithDiscovery(initial: readonly PluginRow[], initialApplied: AppliedIdentity = { kinds: {} }) {
	const discovery = new FollowedValue<DiscoveryRows>({
		plugins: [...initial],
		problems: [],
	});
	let currentApplied: AppliedIdentity = initialApplied;
	const basePlugins = idlePluginsView(new PluginFailures());
	const baseRows = basePlugins.rows();
	const runtime = runtimeFacet(standInConfig(), undefined, {
		...basePlugins,
		discovery: discovery.attach,
		rows: () => ({
			...baseRows,
			all: discovery.value.plugins,
			applied: () => currentApplied,
			byName: (name: PluginName) =>
				discovery.value.plugins.find((each) => each.verdict.kind === "chosen" && each.manifest?.name === name),
		}),
	});
	const w = await world(context, [runtime, WIDGETS_ACTIVE]);
	active = w;
	const store = await w.host.get(ThingsStore, {}, context);
	const piRow = (await store.workspaces.children.page({ parent: NO_PARENT }, 1, context)).items.at(0);
	if (piRow === undefined) {
		throw new Error("Pi workspace missing");
	}
	const pi = piRow.workspace;
	const owner = await store.machineOwner({}, context);
	const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: owner.name };
	// Wait for seeded fixed things to land in Pi.
	const findSeed = async (kind: KindName): Promise<ThingId> => {
		for (let i = 0; i < 40; i++) {
			const row = w.rows("things").find((r) => r.kind === kind);
			if (row !== undefined) {
				return ids.thing(String(row.thing));
			}
			await sleep(25);
		}
		throw new Error(`seed not created for ${kind}`);
	};
	const fixed = await findSeed(FixedKind.name);
	const agentFixed = await findSeed(AgentFixedKind.name);
	const plain = await store.make({ kind: PlainKind.name, name: "Plain", workspace: pi, input: {}, by: BY }, context);
	const child = await store.makeWorkspace(
		{ kind: TestArea.name, name: "Child", workspace: pi, input: {}, by: BY },
		context,
	);
	return {
		w,
		store,
		pi,
		child,
		owner,
		asOwner,
		fixed,
		agentFixed,
		plain,
		discovery,
		setApplied: (next: AppliedIdentity) => {
			currentApplied = next;
		},
	};
}

await describe("orphaned fixed things from disabled vs uninstalled plugins", async () => {
	await it("hides fixed things from disabled plugins without deleting DB records and restores them on re-enable", async () => {
		const { w, store, pi, child, asOwner, fixed, agentFixed, plain, discovery } = await setupWithDiscovery([
			pluginRow(),
		]);
		// Hide the fixed thing in the child workspace so we also verify `hiddenOf` skips it when excluded.
		await store.setSwitch({ workspace: child, item: { kind: "thing", thing: fixed }, shown: false }, context);

		await w.host.root(
			async (ctx) => {
				const thingsInPi = await ctx.get(ThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				const managedInPi = await ctx.get(ManagedThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				const managedInChild = await ctx.get(ManagedThingsList, { workspace: child, kind: NO_KIND, from: "" });
				const locFixed = await ctx.get(Locate, { ...NOT_ASKED, workspace: pi, thing: fixed });
				const locAgent = await ctx.get(Locate, { ...NOT_ASKED, workspace: pi, thing: agentFixed });
				for (const ref of [thingsInPi, managedInPi, managedInChild]) {
					(await ref.list.watch(ctx)).start(async () => {});
				}
				for (const ref of [locFixed, locAgent]) {
					(await ref.located.watch(ctx)).start(async () => {});
				}

				const idsIn = (ref: typeof managedInPi) => ref.list.value.rows.map((r) => r.thing);
				await until(
					managedInPi.list,
					() => idsIn(managedInPi).includes(fixed) && idsIn(managedInPi).includes(agentFixed),
					within("fixed things listed initially", ctx),
				);
				assert.ok(idsIn(managedInChild).includes(fixed), "hidden fixed thing listed in child while active");
				assert.equal(locFixed.located.value.kind, "ready");
				assert.equal(locAgent.located.value.kind, "ready");

				// Disable plugin (excluded) and unload its facet so its kinds become unregistered.
				discovery.set({
					plugins: [pluginRow({ kind: "chosen" }, { kind: "free", on: false, from: "app" })],
					problems: [],
				});
				await w.reload(acme.folder, context, EMPTY_FACET);

				await until(
					managedInPi.list,
					() => !idsIn(managedInPi).includes(fixed) && !idsIn(managedInPi).includes(agentFixed),
					within("fixed things hidden when plugin disabled", ctx),
				);
				await until(
					thingsInPi.list,
					() => !idsIn(thingsInPi).includes(fixed),
					within("fixed thing hidden from ThingsList", ctx),
				);
				await until(
					managedInChild.list,
					() => !idsIn(managedInChild).includes(fixed) && !idsIn(managedInChild).includes(agentFixed),
					within("fixed things hidden from child (including hiddenOf)", ctx),
				);
				await until(
					locFixed.located,
					(a) => a.kind === "denied",
					within("Locate denies disabled fixed thing", ctx),
				);
				await until(
					locAgent.located,
					(a) => a.kind === "denied",
					within("Locate denies disabled agents-only fixed thing", ctx),
				);

				// Non-fixed unregistered thing stays listed with available: false.
				const plainRow = managedInPi.list.value.rows.find((r) => r.thing === plain);
				assert.ok(plainRow !== undefined, "non-fixed unregistered thing stays listed");
				assert.equal(plainRow.available, false);
				assert.equal(plainRow.uninstalled, undefined, "disabled plugin is not marked uninstalled");

				// Stored DB rows stay intact and cannot be deleted while the plugin is only disabled.
				assert.ok(
					w.rows("things").some((r) => r.thing === fixed),
					"fixed DB row preserved",
				);
				assert.ok(
					w.rows("things").some((r) => r.thing === agentFixed),
					"agentFixed DB row preserved",
				);
				assert.equal(
					await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
					"invalid fixedStays",
					"disabled plugin fixed thing is still protected from removal",
				);

				// Re-enable plugin: fixed things reappear intact with the same IDs.
				discovery.set({ plugins: [pluginRow()], problems: [] });
				await w.reload(acme.folder, context, WIDGETS_ACTIVE.facet);

				await until(
					managedInPi.list,
					() => {
						const f = managedInPi.list.value.rows.find((r) => r.thing === fixed);
						const a = managedInPi.list.value.rows.find((r) => r.thing === agentFixed);
						return f?.available === true && a?.available === true;
					},
					within("fixed things restored on re-enable", ctx),
				);
				await until(locFixed.located, (a) => a.kind === "ready", within("Locate restored", ctx));
			},
			context,
			{ principal: asOwner },
		);
	});

	await it("marks permanently uninstalled plugin orphans uninstalled: true and allows deleting fixed orphans while refusing move", async () => {
		const { w, store, pi, child, asOwner, fixed, agentFixed, discovery } = await setupWithDiscovery([pluginRow()]);
		// Add an Editor (Move without Share) to verify agents-only bare row also appears for deletion.
		const ed = await store.createPerson({ name: "Ed", madeBy: BY }, context);
		await store.setRole(
			{ workspace: pi, party: { kind: "person", person: ed }, role: "editor", source: BY, by: BY },
			context,
		);

		// Permanently uninstall: remove from discovery completely and unload its facet.
		discovery.set({ plugins: [], problems: [] });
		await w.reload(acme.folder, context, EMPTY_FACET);

		await w.host.root(
			async (ctx) => {
				const managed = await ctx.get(ManagedThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				(await managed.list.watch(ctx)).start(async () => {});
				await until(
					managed.list,
					(l) => {
						const f = l.rows.find((r) => r.thing === fixed);
						const a = l.rows.find((r) => r.thing === agentFixed);
						return f?.uninstalled === true && !f.available && a?.uninstalled === true && !a.available;
					},
					within("uninstalled fixed orphans flagged for Editor", ctx),
				);
			},
			context,
			{ principal: { kind: "person", person: ed, name: "Ed" } },
		);

		// Move is still refused on fixed orphans, while Delete over Workspace.removeThing succeeds.
		assert.equal(
			await refusal(store.move({ workspace: child, from: pi, thing: fixed }, context)),
			"invalid fixedStays",
			"move still refused on uninstalled fixed orphan",
		);
		await w.host.root(
			async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace: pi }, { readyTimeout: 500 });
				await until(ws.state, () => ws.removeThing !== undefined, within("Move in Pi", ctx));
				const removeThing = ws.removeThing;
				if (removeThing === undefined) {
					throw new Error("removeThing unavailable");
				}
				await removeThing({ thing: fixed }, ctx);
				await removeThing({ thing: agentFixed }, ctx);
			},
			context,
			{ principal: asOwner },
		);
		assert.equal(
			w.rows("things").some((r) => r.thing === fixed || r.thing === agentFixed),
			false,
			"both uninstalled fixed orphans deleted",
		);
	});

	await it("refuses deleting fixed things when a plugin is still in discovery (broken/refused) even if its kind is unregistered", async () => {
		const { w, store, pi, asOwner, fixed, discovery } = await setupWithDiscovery([pluginRow()]);
		// Plugin folder is still present in discovery with a refused verdict, and its facet failed to register the kind.
		discovery.set({
			plugins: [pluginRow({ kind: "refused", reason: "broken" }, null)],
			problems: [],
		});
		await w.reload(acme.folder, context, EMPTY_FACET);

		await w.host.root(
			async (ctx) => {
				const managed = await ctx.get(ManagedThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				(await managed.list.watch(ctx)).start(async () => {});
				await until(
					managed.list,
					(l) => l.rows.find((r) => r.thing === fixed)?.available === false,
					within("listed as unavailable", ctx),
				);
				const row = managed.list.value.rows.find((r) => r.thing === fixed);
				assert.ok(row !== undefined);
				assert.equal(row.uninstalled, undefined, "refused plugin still in discovery is not uninstalled");
			},
			context,
			{ principal: asOwner },
		);
		assert.equal(
			await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
			"invalid fixedStays",
			"broken plugin still in discovery cannot have its fixed thing deleted",
		);
	});

	await it("remembers a plugin's dir when its manifest becomes null without blocking unrelated uninstalled orphans", async () => {
		const { w, store, pi, asOwner, fixed, discovery } = await setupWithDiscovery([pluginRow()]);
		const unreadableOwn: PluginRow = {
			...pluginRow({ kind: "refused", reason: "bad json" }, null),
			manifest: null,
		};
		const unrelatedBuiltInBroken: PluginRow = {
			...unreadableOwn,
			origin: "earendil",
			plugin: ids.pluginPath("other-builtin-broken"),
			dir: "/shipped/other-builtin-broken",
		};
		// When this plugin's own folder loses its manifest (`manifest: null`), its last-seen name protects its fixed thing.
		discovery.set({ plugins: [unreadableOwn], problems: [] });
		await w.reload(acme.folder, context, EMPTY_FACET);

		await w.host.root(
			async (ctx) => {
				const managed = await ctx.get(ManagedThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				(await managed.list.watch(ctx)).start(async () => {});
				await until(
					managed.list,
					(l) => l.rows.find((r) => r.thing === fixed)?.available === false,
					within("listed as unavailable while own manifest is null", ctx),
				);
				assert.equal(
					managed.list.value.rows.find((r) => r.thing === fixed)?.uninstalled,
					undefined,
					"remembered dir protects own fixed thing when manifest is temporarily null",
				);
				assert.equal(
					await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
					"invalid fixedStays",
					"temporarily unreadable own manifest blocks deleting fixed thing",
				);

				// Once this plugin's folder is actually removed, an unrelated built-in folder with `manifest: null`
				// must NOT block marking this third-party plugin uninstalled or deleting its fixed orphan.
				discovery.set({ plugins: [unrelatedBuiltInBroken], problems: [] });
				await until(
					managed.list,
					(l) => l.rows.find((r) => r.thing === fixed)?.uninstalled === true,
					within("unrelated earendil manifest: null does not block confirmed third-party uninstall", ctx),
				);
				await store.remove({ workspace: pi, thing: fixed }, context);
				assert.equal(
					w.rows("things").some((r) => r.thing === fixed),
					false,
					"fixed orphan deleted even while an unrelated built-in plugin has manifest: null",
				);
			},
			context,
			{ principal: asOwner },
		);
	});

	await it("on cold startup, an unidentified manifest: null row protects same-origin fixed things without blocking other-origin orphans", async () => {
		// Cold startup: first discovery snapshot already has an unidentified third-party `manifest: null` folder
		// (never seen in `rememberedByDir` before) and does NOT contain `acme.widgets` or `pi.gone`.
		const coldUnidentifiedInstalled: PluginRow = {
			...pluginRow({ kind: "refused", reason: "bad json" }, null),
			plugin: ids.pluginPath("mystery-installed"),
			dir: "/installed/mystery-installed",
			origin: "installed",
			manifest: null,
		};
		const { w, store, pi, asOwner, fixed, discovery } = await setupWithDiscovery([coldUnidentifiedInstalled]);
		// Also create a fixed thing from a built-in (`pi.gone`) plugin, then unload both facets.
		const builtInPlugin = plugin("pi.gone");
		const BuiltInFixed = builtInPlugin.thing("fixed", {
			version: 1,
			input: obj({}),
			ticks: { use: { label: { namespace: "pi.gone", key: "use", params: [] }, atLeast: viewer } },
		});
		const builtInFacet = defineFacet((host) => thingServer(host, BuiltInFixed, { implement: () => ({}) }));
		await w.reload(acme.folder, context, builtInFacet);
		// Wait for FormRecorder to persist the kind's ticks before unloading the facet.
		for (let i = 0; i < 40; i++) {
			if (w.rows("kind-forms").some((r) => r.kind === BuiltInFixed.name)) {
				break;
			}
			await sleep(25);
		}
		const builtInThing = await store.make(
			{ kind: BuiltInFixed.name, name: "Built-in orphan", workspace: pi, input: {}, fixed: true, by: BY },
			context,
		);
		await w.reload(acme.folder, context, EMPTY_FACET);

		await w.host.root(
			async (ctx) => {
				const managed = await ctx.get(ManagedThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				(await managed.list.watch(ctx)).start(async () => {});
				await until(
					managed.list,
					(l) =>
						l.rows.find((r) => r.thing === fixed)?.available === false &&
						l.rows.find((r) => r.thing === builtInThing)?.available === false,
					within("both listed unavailable", ctx),
				);
				// Third-party fixed thing is protected by the cold unidentified installed row.
				assert.equal(
					managed.list.value.rows.find((r) => r.thing === fixed)?.uninstalled,
					undefined,
					"cold unidentified installed row protects third-party fixed thing",
				);
				assert.equal(
					await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
					"invalid fixedStays",
					"cold unidentified installed row blocks deleting third-party fixed thing",
				);
				// Built-in (`pi.gone`) fixed orphan is NOT blocked by an unidentified installed row and can be deleted.
				assert.equal(
					managed.list.value.rows.find((r) => r.thing === builtInThing)?.uninstalled,
					true,
					"cold unidentified installed row does not block built-in orphan",
				);
				await store.remove({ workspace: pi, thing: builtInThing }, context);
				assert.equal(
					w.rows("things").some((r) => r.thing === builtInThing),
					false,
					"built-in orphan deleted despite unidentified installed row",
				);
				// Clearing the broken installed folder confirms absence of `acme.widgets` and refreshes open lists.
				discovery.set({ plugins: [], problems: [] });
				await until(
					managed.list,
					(l) => l.rows.find((r) => r.thing === fixed)?.uninstalled === true,
					within("refreshes open list once broken installed folder is gone", ctx),
				);
			},
			context,
			{ principal: asOwner },
		);
	});

	await it("retains an unreadable directory's identity recovered from applied() after applied metadata drops it", async () => {
		const otherPlugin = ids.plugin("acme.other");
		const otherDir = "/installed/other-broken";
		const brokenOther: PluginRow = {
			...pluginRow({ kind: "refused", reason: "bad json" }, null),
			plugin: ids.pluginPath("other-broken"),
			dir: otherDir,
			origin: "installed",
			manifest: null,
		};
		const { w, store, pi, asOwner, fixed, discovery, setApplied } = await setupWithDiscovery([brokenOther], {
			kinds: {
				server: [{ plugin: brokenOther.plugin, root: "/installed", dir: otherDir, name: otherPlugin }],
			},
		});
		// Unload `acme.widgets` (absent from discovery while `other-broken` was identified as `acme.other` via applied()).
		await w.reload(acme.folder, context, EMPTY_FACET);

		// Drop `other-broken` from applied() and re-emit discovery while `other-broken` remains on disk with manifest: null.
		setApplied({ kinds: {} });
		discovery.set({ plugins: [brokenOther], problems: [] });

		await w.host.root(
			async (ctx) => {
				const managed = await ctx.get(ManagedThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				(await managed.list.watch(ctx)).start(async () => {});
				await until(
					managed.list,
					(l) => l.rows.find((r) => r.thing === fixed)?.uninstalled === true,
					within(
						"unrelated uninstalled third-party plugin stays uninstallable after applied() drops other-broken",
						ctx,
					),
				);
				await store.remove({ workspace: pi, thing: fixed }, context);
				assert.equal(
					w.rows("things").some((r) => r.thing === fixed),
					false,
					"unrelated third-party fixed orphan deleted after applied() dropped the identified broken dir",
				);
			},
			context,
			{ principal: asOwner },
		);
	});

	await it("refreshes an already-open orphan row and enables Delete on the unknown -> first confirmed discovery transition", async () => {
		let observer: FollowObserver<unknown> | undefined;
		const basePlugins = idlePluginsView(new PluginFailures());
		const baseRows = basePlugins.rows();
		const runtime = runtimeFacet(standInConfig(), undefined, {
			...basePlugins,
			// Return `undefined` on initial attach so `ThingsStore` opens with unknown discovery (`knownPlugins === undefined`),
			// then deliver the first confirmed (empty) discovery snapshot while `ManagedThingsList` is already open.
			discovery: async (obs) => {
				observer = obs;
			},
			rows: () => ({ ...baseRows, all: [] }),
		});
		const w = await world(context, [runtime, WIDGETS_ACTIVE]);
		active = w;
		const store = await w.host.get(ThingsStore, {}, context);
		const piRow = (await store.workspaces.children.page({ parent: NO_PARENT }, 1, context)).items.at(0);
		if (piRow === undefined) {
			throw new Error("Pi workspace missing");
		}
		const pi = piRow.workspace;
		const owner = await store.machineOwner({}, context);
		const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: owner.name };
		let fixed: ThingId | undefined;
		for (let i = 0; i < 40 && fixed === undefined; i++) {
			const row = w.rows("things").find((r) => r.kind === FixedKind.name);
			if (row !== undefined) {
				fixed = ids.thing(String(row.thing));
			} else {
				await sleep(25);
			}
		}
		assert.ok(fixed !== undefined, "seed created");
		assert.ok(observer !== undefined, "discovery observer registered");

		// Unload its facet so its kind is unregistered while discovery is still unknown.
		await w.reload(acme.folder, context, EMPTY_FACET);

		await w.host.root(
			async (ctx) => {
				const managed = await ctx.get(ManagedThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				(await managed.list.watch(ctx)).start(async () => {});
				await until(
					managed.list,
					(l) => l.rows.find((r) => r.thing === fixed)?.available === false,
					within("listed unavailable while discovery is unknown", ctx),
				);
				assert.equal(
					managed.list.value.rows.find((r) => r.thing === fixed)?.uninstalled,
					undefined,
					"uninstalled is unset while discovery state is unknown",
				);
				assert.equal(
					await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
					"invalid fixedStays",
					"delete refused while discovery state is unknown",
				);

				// First confirmed discovery snapshot arrives (empty plugins, identical excluded set) -> World must refresh!
				observer?.advance(
					{ kind: "value", value: { plugins: [], problems: [] }, ops: [], retired: false },
					context,
				);

				await until(
					managed.list,
					(l) => l.rows.find((r) => r.thing === fixed)?.uninstalled === true,
					within("already-open orphan row refreshes to uninstalled: true on first confirmed discovery", ctx),
				);
				const ws = await ctx.get(Workspace, { workspace: pi }, { readyTimeout: 500 });
				await until(ws.state, () => ws.removeThing !== undefined, within("Move in Pi", ctx));
				const removeThing = ws.removeThing;
				if (removeThing === undefined) {
					throw new Error("removeThing unavailable");
				}
				await removeThing({ thing: fixed }, ctx);
			},
			context,
			{ principal: asOwner },
		);
		assert.equal(
			w.rows("things").some((r) => r.thing === fixed),
			false,
			"fixed orphan deleted once first confirmed discovery arrived",
		);
	});

	await it("refuses deleting fixed things when discovery state is unknown (runtime without plugins)", async () => {
		// Default `world()` uses `things-host.ts` runtimeFacet which omits `runtime.value.plugins` -> `knownPlugins === undefined`.
		const w = await world(context, [WIDGETS_ACTIVE]);
		active = w;
		const store = await w.host.get(ThingsStore, {}, context);
		const piRow = (await store.workspaces.children.page({ parent: NO_PARENT }, 1, context)).items.at(0);
		if (piRow === undefined) {
			throw new Error("Pi workspace missing");
		}
		const pi = piRow.workspace;
		const owner = await store.machineOwner({}, context);
		const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: owner.name };
		let fixed: ThingId | undefined;
		for (let i = 0; i < 40 && fixed === undefined; i++) {
			const row = w.rows("things").find((r) => r.kind === FixedKind.name);
			if (row !== undefined) {
				fixed = ids.thing(String(row.thing));
			} else {
				await sleep(25);
			}
		}
		assert.ok(fixed !== undefined, "seed created");

		// Unload its facet so its kind is unregistered while discovery state is unknown.
		await w.reload(acme.folder, context, EMPTY_FACET);

		await w.host.root(
			async (ctx) => {
				const managed = await ctx.get(ManagedThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				(await managed.list.watch(ctx)).start(async () => {});
				await until(
					managed.list,
					(l) => l.rows.find((r) => r.thing === fixed)?.available === false,
					within("listed unavailable", ctx),
				);
				const row = managed.list.value.rows.find((r) => r.thing === fixed);
				assert.ok(row !== undefined);
				assert.equal(row.uninstalled, undefined, "unknown discovery must not set uninstalled: true");
			},
			context,
			{ principal: asOwner },
		);
		assert.equal(
			await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
			"invalid fixedStays",
			"unknown discovery state must never permit deleting fixed things",
		);
	});
});
