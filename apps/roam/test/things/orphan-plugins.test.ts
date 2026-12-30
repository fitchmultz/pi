// Orphaned fixed things from disabled vs permanently uninstalled plugins (`list-rows.ts`, `located.ts`, `tree.ts`,
// `store.ts`, `plugin-absence.ts`, `plugin-info-object.ts`):
// - Disabling (excluding) a plugin hides its fixed things from `ThingsList`, `ManagedThingsList`, and `Locate`
//   (including inherited/hidden rows in child workspaces, agents-only bare rows, and `Locate`'s `letInAtHome`) without
//   deleting DB records; non-fixed unregistered things stay listed with `available: false`; re-enabling restores them.
// - Permanently uninstalling a plugin (confirmed absent from discovery + `PluginSelection` claims + no obstructing
//   `problems` + `ownFolder.on === true`) reports `PluginAbsence.absent === true` and allows deleting its fixed orphans
//   while still refusing `move`.
// - Broken/refused/claimed plugins, malformed `package.json` (`discovery.problems`), administratively suppressed owner
//   roots (`ownFolder.on === false`), and unknown discovery/policy state protect fixed things safely.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { Discovery, Plugin } from "@earendil-works/chord/plugins";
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
	type PluginOrigin,
	type PluginRow,
	type PluginSwitch,
	type PluginsPolicy,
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
import { computePluginAbsence, isPluginAbsent } from "../../src/plugin-absence.ts";
import { PluginFailures } from "../../src/plugin-failures.ts";
import { reservedName } from "../../src/plugin-manifest.ts";
import {
	type PluginClaims,
	type PluginDiscoverySnapshot,
	type PluginRows,
	pluginRows,
	type UnclaimedPluginFolder,
} from "../../src/plugin-rows.ts";
import { PluginSelection } from "../../src/plugin-selection.ts";
import { ThingsStore } from "../../src/things/contract.server.ts";
import { ManagedThingsList, ThingsList } from "../../src/things/lists.ts";
import { Locate } from "../../src/things/locate.ts";
import { PluginAbsence } from "../../src/things/plugin-info.ts";
import { NO_PARENT } from "../../src/things/tables.ts";
import { TestArea } from "./kinds.ts";
import { engineOf, type World, world } from "./world.ts";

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

type SetupOptions = {
	readonly initial: readonly PluginRow[];
	readonly problems?: DiscoveryRows["problems"];
	readonly applied?: AppliedIdentity;
	readonly ownFolderOn?: boolean;
	readonly rootOrigins?: ReadonlyMap<string, PluginOrigin | "per_plugin">;
};

function claimsOf(rows: readonly PluginRow[]): PluginClaims {
	const names = new Set<PluginName>();
	const unclaimed: UnclaimedPluginFolder[] = [];
	for (const row of rows) {
		if (row.manifest !== null) {
			if (row.origin === "earendil" || !reservedName(row.manifest.name)) {
				names.add(row.manifest.name);
			}
		} else {
			unclaimed.push({ root: row.root, dir: row.dir, origin: row.origin });
		}
	}
	return { names, unclaimed };
}

function discoverySnapshot(
	discovery: DiscoveryRows,
	ownFoldersSearched: boolean,
	rootOrigins: ReadonlyMap<string, PluginOrigin | "per_plugin">,
): PluginDiscoverySnapshot {
	return {
		rows: discovery.plugins,
		problems: discovery.problems,
		claims: claimsOf(discovery.plugins),
		ownFoldersSearched,
		rootOrigins,
	};
}

async function setupWithDiscovery(options: SetupOptions) {
	const discovery = new FollowedValue<DiscoveryRows>({
		plugins: [...options.initial],
		problems: [...(options.problems ?? [])],
	});
	const policy = new FollowedValue<PluginsPolicy>({
		ownFolder: { on: options.ownFolderOn ?? true, origin: null },
		change: { kind: "same" },
	});
	const appliedFollow = new FollowedValue<AppliedIdentity>(options.applied ?? { kinds: {} });
	let currentOwnFoldersSearched = options.ownFolderOn ?? true;
	const rootOrigins = options.rootOrigins ?? new Map<string, PluginOrigin | "per_plugin">();
	const basePlugins = idlePluginsView(new PluginFailures());
	const baseRows = basePlugins.rows();
	const runtime = runtimeFacet(standInConfig(), undefined, {
		...basePlugins,
		discovery: discovery.attach,
		applied: appliedFollow.attach,
		policy: policy.attach,
		rows: () => ({
			...baseRows,
			all: discovery.value.plugins,
			applied: () => appliedFollow.value,
			discovery: discoverySnapshot(discovery.value, currentOwnFoldersSearched, rootOrigins),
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
		policy,
		setApplied: (next: AppliedIdentity) => {
			appliedFollow.set(next);
		},
		setOwnFoldersSearched: (next: boolean) => {
			currentOwnFoldersSearched = next;
		},
	};
}

await describe("orphaned fixed things from disabled vs uninstalled plugins", async () => {
	await it("hides fixed things from disabled plugins (including Locate letInAtHome) without deleting DB records and restores on re-enable", async () => {
		const { w, store, pi, child, asOwner, fixed, agentFixed, plain, discovery } = await setupWithDiscovery({
			initial: [pluginRow()],
		});
		// Hide the fixed thing in the child workspace so we also verify `hiddenOf` skips it when excluded.
		await store.setSwitch({ workspace: child, item: { kind: "thing", thing: fixed }, shown: false }, context);
		// Bob has a role ONLY on the fixed thing (not present in Pi) to exercise `Locate`'s `letInAtHome`.
		const bobId = await store.createPerson({ name: "Bob", madeBy: BY }, context);
		await store.setRole(
			{ workspace: pi, thing: fixed, party: { kind: "person", person: bobId }, role: "viewer", source: BY, by: BY },
			context,
		);
		const asBob: PiRoamPrincipal = { kind: "person", person: bobId, name: "Bob" };

		await w.host.root(
			async (ctx) => {
				const locBob = await ctx.get(Locate, { ...NOT_ASKED, workspace: pi, thing: fixed });
				(await locBob.located.watch(ctx)).start(async () => {});
				await until(
					locBob.located,
					(a) => a.kind === "ready",
					within("Bob locates fixed thing via letInAtHome", ctx),
				);
			},
			context,
			{ principal: asBob },
		);

		await w.host.root(
			async (ctx) => {
				const thingsInPi = await ctx.get(ThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				const managedInPi = await ctx.get(ManagedThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				const managedInChild = await ctx.get(ManagedThingsList, { workspace: child, kind: NO_KIND, from: "" });
				const locFixed = await ctx.get(Locate, { ...NOT_ASKED, workspace: pi, thing: fixed });
				const locAgent = await ctx.get(Locate, { ...NOT_ASKED, workspace: pi, thing: agentFixed });
				const absence = await ctx.get(PluginAbsence, { name: acme.plugin });
				for (const ref of [thingsInPi, managedInPi, managedInChild]) {
					(await ref.list.watch(ctx)).start(async () => {});
				}
				for (const ref of [locFixed, locAgent]) {
					(await ref.located.watch(ctx)).start(async () => {});
				}
				(await absence.absent.watch(ctx)).start(async () => {});

				const idsIn = (ref: typeof managedInPi) => ref.list.value.rows.map((r) => r.thing);
				await until(
					managedInPi.list,
					() => idsIn(managedInPi).includes(fixed) && idsIn(managedInPi).includes(agentFixed),
					within("fixed things listed initially", ctx),
				);
				assert.ok(idsIn(managedInChild).includes(fixed), "hidden fixed thing listed in child while active");
				assert.equal(locFixed.located.value.kind, "ready");
				assert.equal(locAgent.located.value.kind, "ready");
				assert.equal(absence.absent.value, false);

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

				// Bob (role only on the fixed thing, not present in Pi) must also be denied via `letInAtHome` (`forbidden notGiven`).
				await w.host.root(
					async (bobCtx) => {
						assert.equal(
							await refusal(bobCtx.get(Locate, { ...NOT_ASKED, workspace: pi, thing: fixed })),
							"forbidden notGiven",
							"Locate letInAtHome refuses admission for disabled fixed thing",
						);
					},
					context,
					{ principal: asBob },
				);

				// Non-fixed unregistered thing stays listed with available: false, and PluginAbsence stays false.
				const plainRow = managedInPi.list.value.rows.find((r) => r.thing === plain);
				assert.ok(plainRow !== undefined, "non-fixed unregistered thing stays listed");
				assert.equal(plainRow.available, false);
				assert.equal(absence.absent.value, false, "disabled plugin is not absent");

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

	await it("reports PluginAbsence.absent === true for permanently uninstalled plugins and allows deleting fixed orphans while refusing move", async () => {
		const { w, store, pi, child, asOwner, fixed, agentFixed, discovery } = await setupWithDiscovery({
			initial: [pluginRow()],
		});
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
				const absence = await ctx.get(PluginAbsence, { name: acme.plugin });
				(await managed.list.watch(ctx)).start(async () => {});
				(await absence.absent.watch(ctx)).start(async () => {});
				await until(
					managed.list,
					(l) => {
						const f = l.rows.find((r) => r.thing === fixed);
						const a = l.rows.find((r) => r.thing === agentFixed);
						return f !== undefined && !f.available && a !== undefined && !a.available;
					},
					within("uninstalled fixed orphans listed as bare rows for Editor", ctx),
				);
				await until(absence.absent, (v) => v, within("PluginAbsence reports absent: true", ctx));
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

	await it("drives readable -> unreadable manifest through PluginSelection, preserving folder claims without blocking unrelated uninstalled orphans", async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-orphan-selection-")));
		try {
			const pluginDir = join(root, acme.folder);
			await mkdir(pluginDir, { recursive: true });
			await writeFile(
				join(pluginDir, "plugin.json"),
				JSON.stringify({
					name: acme.plugin,
					version: "1.0.0",
					title: "Acme Widgets",
					description: "Widgets for selection test.",
				}),
			);
			await writeFile(join(pluginDir, "server.ts"), "export default {};\n");
			const chordEntry: Plugin = {
				name: acme.folder,
				dir: pluginDir,
				root,
				repo: pluginDir,
				required: false,
				layout: "directory",
				facets: { server: join(pluginDir, "server.ts") },
				package: undefined,
			};
			const rawDiscovery: Discovery = { plugins: [chordEntry], shadowed: [], problems: [] };
			const selection = new PluginSelection(
				[{ path: root, origin: "installed", required: false, layer: undefined, installed: false }],
				() => "installed",
				"1.0.0",
				true,
			);
			// First judgement: readable manifest -> adopted into PluginSelection's remembered claims.
			const snap1 = await selection.judge(rawDiscovery, context);
			selection.adopt(snap1);
			let currentRows: PluginRows = pluginRows(snap1, { kinds: {} });

			const discovery = new FollowedValue<DiscoveryRows>({ plugins: [...currentRows.all], problems: [] });
			const basePlugins = idlePluginsView(new PluginFailures());
			const runtime = runtimeFacet(standInConfig(), undefined, {
				...basePlugins,
				discovery: discovery.attach,
				rows: () => currentRows,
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
			assert.ok(fixed !== undefined, "widgets fixed seed created");

			// Also create a fixed thing for an unrelated uninstalled third-party plugin (`acme.gone`).
			const gonePlugin = plugin("acme.gone");
			const GoneFixed = gonePlugin.thing("fixed", {
				version: 1,
				input: obj({}),
				ticks: { use: { label: { namespace: "acme.gone", key: "use", params: [] }, atLeast: viewer } },
			});
			await w.reload(
				acme.folder,
				context,
				defineFacet((host) => thingServer(host, GoneFixed, { implement: () => ({}) })),
			);
			for (let i = 0; i < 40; i++) {
				if (w.rows("kind-forms").some((r) => r.kind === GoneFixed.name)) {
					break;
				}
				await sleep(25);
			}
			const goneThing = await store.make(
				{ kind: GoneFixed.name, name: "Gone orphan", workspace: pi, input: {}, fixed: true, by: BY },
				context,
			);
			await w.reload(acme.folder, context, EMPTY_FACET);

			// Corrupt `plugin.json` on disk and re-judge through the real `PluginSelection`.
			await writeFile(join(pluginDir, "plugin.json"), "{invalid json");
			const snap2 = await selection.judge(rawDiscovery, context);
			selection.adopt(snap2);
			assert.equal(snap2.rows.at(0)?.manifest, null, "corrupted plugin.json produces manifest: null");
			currentRows = pluginRows(snap2, { kinds: {} });
			discovery.set({ plugins: [...currentRows.all], problems: [] });

			await w.host.root(
				async (ctx) => {
					const ownAbsence = await ctx.get(PluginAbsence, { name: acme.plugin });
					const goneAbsence = await ctx.get(PluginAbsence, { name: gonePlugin.name });
					(await ownAbsence.absent.watch(ctx)).start(async () => {});
					(await goneAbsence.absent.watch(ctx)).start(async () => {});

					assert.equal(
						ownAbsence.absent.value,
						false,
						"PluginSelection remembered claim protects own fixed thing after manifest becomes unreadable",
					);
					assert.equal(
						await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
						"invalid fixedStays",
						"remembered claim blocks deleting own fixed thing",
					);
					assert.equal(
						goneAbsence.absent.value,
						true,
						"unrelated uninstalled third-party plugin stays absent despite own folder's claimed unreadable manifest",
					);
					await store.remove({ workspace: pi, thing: goneThing }, context);
					assert.equal(
						w.rows("things").some((r) => r.thing === goneThing),
						false,
						"unrelated uninstalled orphan deleted cleanly",
					);
				},
				context,
				{ principal: asOwner },
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	await it("on cold startup, an unidentified manifest: null row protects same-origin fixed things without blocking other-origin orphans", async () => {
		const coldUnidentifiedInstalled: PluginRow = {
			...pluginRow({ kind: "refused", reason: "bad json" }, null),
			plugin: ids.pluginPath("mystery-installed"),
			dir: "/installed/mystery-installed",
			origin: "installed",
			manifest: null,
		};
		const { w, store, pi, asOwner, fixed, discovery } = await setupWithDiscovery({
			initial: [coldUnidentifiedInstalled],
		});
		const builtInPlugin = plugin("pi.gone");
		const BuiltInFixed = builtInPlugin.thing("fixed", {
			version: 1,
			input: obj({}),
			ticks: { use: { label: { namespace: "pi.gone", key: "use", params: [] }, atLeast: viewer } },
		});
		const builtInFacet = defineFacet((host) => thingServer(host, BuiltInFixed, { implement: () => ({}) }));
		await w.reload(acme.folder, context, builtInFacet);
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
				const thirdPartyAbsence = await ctx.get(PluginAbsence, { name: acme.plugin });
				const builtInAbsence = await ctx.get(PluginAbsence, { name: builtInPlugin.name });
				(await thirdPartyAbsence.absent.watch(ctx)).start(async () => {});
				(await builtInAbsence.absent.watch(ctx)).start(async () => {});

				// Third-party fixed thing is protected by the cold unidentified installed row.
				assert.equal(
					thirdPartyAbsence.absent.value,
					false,
					"cold unidentified installed row protects third-party fixed thing",
				);
				assert.equal(
					await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
					"invalid fixedStays",
					"cold unidentified installed row blocks deleting third-party fixed thing",
				);

				// Built-in (`pi.gone`) fixed orphan is NOT blocked by an unidentified installed row and can be deleted.
				assert.equal(
					builtInAbsence.absent.value,
					true,
					"cold unidentified installed row does not block built-in orphan",
				);
				await store.remove({ workspace: pi, thing: builtInThing }, context);
				assert.equal(
					w.rows("things").some((r) => r.thing === builtInThing),
					false,
					"built-in orphan deleted despite unidentified installed row",
				);

				// Swapping the broken installed folder for an unrelated built-in (`earendil`) `manifest: null` row protects
				// built-in plugins without blocking confirmed third-party uninstall or deleting the third-party orphan.
				const unrelatedBuiltInBroken: PluginRow = {
					...coldUnidentifiedInstalled,
					origin: "earendil",
					root: "/shipped",
					plugin: ids.pluginPath("other-builtin-broken"),
					dir: "/shipped/other-builtin-broken",
				};
				discovery.set({ plugins: [unrelatedBuiltInBroken], problems: [] });
				await until(
					builtInAbsence.absent,
					(v) => !v,
					within("unidentified earendil manifest: null protects built-in plugins", ctx),
				);
				await until(
					thirdPartyAbsence.absent,
					(v) => v,
					within("unrelated earendil manifest: null does not block confirmed third-party uninstall", ctx),
				);
				await store.remove({ workspace: pi, thing: fixed }, context);
				assert.equal(
					w.rows("things").some((r) => r.thing === fixed),
					false,
					"third-party fixed orphan deleted even while an unrelated built-in plugin has manifest: null",
				);
			},
			context,
			{ principal: asOwner },
		);
	});

	await it("blocks fixed-orphan deletion when discovery reports problems (e.g., malformed package.json) scoped to the problem root's origin", async () => {
		const { w, store, pi, asOwner, fixed, discovery } = await setupWithDiscovery({
			initial: [],
			problems: [{ path: "/installed/broken-pkg", root: "/installed", error: "package.json: Unexpected token" }],
			rootOrigins: new Map([["/installed", "installed"]]),
		});
		const builtInPlugin = plugin("pi.gone");
		const BuiltInFixed = builtInPlugin.thing("fixed", {
			version: 1,
			input: obj({}),
			ticks: { use: { label: { namespace: "pi.gone", key: "use", params: [] }, atLeast: viewer } },
		});
		await w.reload(
			acme.folder,
			context,
			defineFacet((host) => thingServer(host, BuiltInFixed, { implement: () => ({}) })),
		);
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
				const absence = await ctx.get(PluginAbsence, { name: acme.plugin });
				const builtInAbsence = await ctx.get(PluginAbsence, { name: builtInPlugin.name });
				(await absence.absent.watch(ctx)).start(async () => {});
				(await builtInAbsence.absent.watch(ctx)).start(async () => {});

				assert.equal(absence.absent.value, false, "malformed package.json problem prevents absent: true");
				assert.equal(
					await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
					"invalid fixedStays",
					"malformed package.json problem blocks deleting third-party fixed thing",
				);
				// Configured root origin scopes the problem to third-party, so unrelated built-in orphans remain deletable.
				assert.equal(
					builtInAbsence.absent.value,
					true,
					"third-party root problem does not block built-in pi.* orphan",
				);
				await store.remove({ workspace: pi, thing: builtInThing }, context);
				assert.equal(
					w.rows("things").some((r) => r.thing === builtInThing),
					false,
					"built-in orphan deleted despite malformed package.json in third-party root",
				);

				// Clearing discovery problems confirms absence and allows deleting the third-party orphan.
				discovery.set({ plugins: [], problems: [] });
				await until(absence.absent, (v) => v, within("absence confirmed once discovery problem clears", ctx));
				await store.remove({ workspace: pi, thing: fixed }, context);
				assert.equal(
					w.rows("things").some((r) => r.thing === fixed),
					false,
					"fixed orphan deleted once discovery problem cleared",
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
		const { w, store, pi, asOwner, fixed, discovery, setApplied } = await setupWithDiscovery({
			initial: [brokenOther],
			applied: {
				kinds: {
					server: [{ plugin: brokenOther.plugin, root: "/installed", dir: otherDir, name: otherPlugin }],
				},
			},
		});
		await w.reload(acme.folder, context, EMPTY_FACET);

		// Drop `other-broken` from applied() and emit a new discovery snapshot while `other-broken` remains unreadable on disk.
		setApplied({ kinds: {} });
		discovery.set({ plugins: [brokenOther], problems: [] });

		await w.host.root(
			async (ctx) => {
				const absence = await ctx.get(PluginAbsence, { name: acme.plugin });
				(await absence.absent.watch(ctx)).start(async () => {});
				await until(
					absence.absent,
					(v) => v,
					within("unrelated uninstalled third-party plugin stays absent after applied() drops other-broken", ctx),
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

	await it("blocks third-party fixed-orphan deletion until a discovery snapshot confirms owner folders were searched", async () => {
		const { w, store, pi, asOwner, fixed, discovery, policy, setOwnFoldersSearched } = await setupWithDiscovery({
			initial: [],
			ownFolderOn: false,
		});
		const builtInPlugin = plugin("pi.gone");
		const BuiltInFixed = builtInPlugin.thing("fixed", {
			version: 1,
			input: obj({}),
			ticks: { use: { label: { namespace: "pi.gone", key: "use", params: [] }, atLeast: viewer } },
		});
		const builtInFacet = defineFacet((host) => thingServer(host, BuiltInFixed, { implement: () => ({}) }));
		await w.reload(acme.folder, context, builtInFacet);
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
				const thirdPartyAbsence = await ctx.get(PluginAbsence, { name: acme.plugin });
				const builtInAbsence = await ctx.get(PluginAbsence, { name: builtInPlugin.name });
				(await thirdPartyAbsence.absent.watch(ctx)).start(async () => {});
				(await builtInAbsence.absent.watch(ctx)).start(async () => {});

				assert.equal(thirdPartyAbsence.absent.value, false, "unsearched owner folders protect third-party plugins");
				assert.equal(
					await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
					"invalid fixedStays",
					"unsearched owner folders block deleting third-party fixed thing",
				);
				assert.equal(
					builtInAbsence.absent.value,
					true,
					"unsearched owner folders do not block built-in pi.* plugins",
				);
				await store.remove({ workspace: pi, thing: builtInThing }, context);
				assert.equal(
					w.rows("things").some((r) => r.thing === builtInThing),
					false,
					"built-in orphan deleted while owner folders were not searched",
				);

				// Enabling policy.ownFolder.on alone MUST NOT allow deletion before discovery delivers a post-enable snapshot.
				policy.set({ ownFolder: { on: true, origin: null }, change: { kind: "same" } });
				assert.equal(
					thirdPartyAbsence.absent.value,
					false,
					"policy flip without a post-search discovery snapshot keeps absent: false",
				);
				assert.equal(
					await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
					"invalid fixedStays",
					"policy flip without a post-search discovery snapshot still refuses deletion",
				);

				// Only once a post-enable discovery snapshot confirms owner folders were searched does absence become true.
				setOwnFoldersSearched(true);
				discovery.set({ plugins: [], problems: [] });
				await until(
					thirdPartyAbsence.absent,
					(v) => v,
					within("third-party absence confirmed once post-enable discovery snapshot arrives", ctx),
				);
				await store.remove({ workspace: pi, thing: fixed }, context);
				assert.equal(
					w.rows("things").some((r) => r.thing === fixed),
					false,
					"third-party fixed orphan deleted once post-enable discovery snapshot arrived",
				);
			},
			context,
			{ principal: asOwner },
		);
	});

	await it("refreshes an already-open orphan row and enables Delete on the unknown -> first confirmed discovery transition", async () => {
		let discoveryObserver: FollowObserver<unknown> | undefined;
		const policy = new FollowedValue<PluginsPolicy>({
			ownFolder: { on: true, origin: null },
			change: { kind: "same" },
		});
		const basePlugins = idlePluginsView(new PluginFailures());
		const baseRows = basePlugins.rows();
		const runtime = runtimeFacet(standInConfig(), undefined, {
			...basePlugins,
			// Return `undefined` on initial attach so `ThingsStore` opens with unknown discovery,
			// then deliver the first confirmed (empty) discovery snapshot while `ManagedThingsList` is already open.
			discovery: async (obs) => {
				discoveryObserver = obs;
			},
			policy: policy.attach,
			rows: () => ({
				...baseRows,
				all: [],
				discovery: discoverySnapshot({ plugins: [], problems: [] }, true, new Map()),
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
		// Use an Editor (Move without Share) so `bareAt` includes the agents-only fixed row ONLY when removableFixed is true.
		const edId = await store.createPerson({ name: "Ed", madeBy: BY }, context);
		await store.setRole(
			{ workspace: pi, party: { kind: "person", person: edId }, role: "editor", source: BY, by: BY },
			context,
		);
		const asEd: PiRoamPrincipal = { kind: "person", person: edId, name: "Ed" };
		let agentFixed: ThingId | undefined;
		for (let i = 0; i < 40 && agentFixed === undefined; i++) {
			const row = w.rows("things").find((r) => r.kind === AgentFixedKind.name);
			if (row !== undefined) {
				agentFixed = ids.thing(String(row.thing));
			} else {
				await sleep(25);
			}
		}
		assert.ok(agentFixed !== undefined, "agents-only fixed seed created");
		assert.ok(discoveryObserver !== undefined, "discovery observer registered");

		// Unload its facet so its kind is unregistered while discovery is still unknown.
		await w.reload(acme.folder, context, EMPTY_FACET);

		await w.host.root(
			async (ctx) => {
				const managed = await ctx.get(ManagedThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				(await managed.list.watch(ctx)).start(async () => {});
				// Agents-only fixed row is NOT listed as a bare row for Editor while discovery is unknown.
				await until(
					managed.list,
					(l) => !l.rows.some((r) => r.thing === agentFixed),
					within("agents-only fixed row omitted while discovery is unknown", ctx),
				);
				assert.equal(
					await refusal(store.remove({ workspace: pi, thing: agentFixed }, context)),
					"invalid fixedStays",
					"delete refused while discovery state is unknown",
				);

				// First confirmed discovery snapshot arrives (empty plugins, identical excluded set) -> World must refresh!
				discoveryObserver?.advance(
					{ kind: "value", value: { plugins: [], problems: [] }, ops: [], retired: false },
					context,
				);

				await until(
					managed.list,
					(l) => l.rows.some((r) => r.thing === agentFixed && !r.available),
					within(
						"already-open list refreshes to expose agents-only fixed orphan on first confirmed discovery",
						ctx,
					),
				);
			},
			context,
			{ principal: asEd },
		);
		await w.host.root(
			async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace: pi }, { readyTimeout: 500 });
				await until(ws.state, () => ws.removeThing !== undefined, within("Move in Pi", ctx));
				const removeThing = ws.removeThing;
				if (removeThing === undefined) {
					throw new Error("removeThing unavailable");
				}
				await removeThing({ thing: agentFixed }, ctx);
			},
			context,
			{ principal: asOwner },
		);
		assert.equal(
			w.rows("things").some((r) => r.thing === agentFixed),
			false,
			"agents-only fixed orphan deleted once first confirmed discovery arrived",
		);
	});

	await it("prunes remembered applied identity as soon as an unreadable folder is claimed by another plugin", () => {
		const remembered = new Map<string, PluginName>();
		const dir = "/own/slot";
		const root = "/own";
		const oldPlugin = ids.plugin("acme.old");
		const newPlugin = ids.plugin("acme.new");
		const brokenRow: PluginRow = {
			...pluginRow({ kind: "refused", reason: "bad json" }, null),
			plugin: ids.pluginPath("slot"),
			root,
			dir,
			origin: "yours",
			manifest: null,
		};
		const claimedNewRow: PluginRow = {
			...pluginRow({ kind: "chosen" }),
			plugin: ids.pluginPath("slot"),
			root,
			dir,
			origin: "yours",
			manifest: {
				name: newPlugin,
				version: "1.0.0",
				title: "New",
				description: "Replacement plugin.",
				icon: null,
				requires: [],
				default: "on",
			},
		};
		const appliedOld: AppliedIdentity = {
			kinds: { server: [{ plugin: ids.pluginPath("slot"), root, dir, name: oldPlugin }] },
		};

		// Cold startup: broken folder identified via applied() -> remembered for acme.old.
		const first = computePluginAbsence(
			{
				rows: [brokenRow],
				problems: [],
				claims: { names: new Set(), unclaimed: [{ root, dir, origin: "yours" }] },
				ownFoldersSearched: true,
				rootOrigins: new Map(),
			},
			appliedOld,
			remembered,
		);
		assert.equal(isPluginAbsent(first, oldPlugin), false, "acme.old protected via applied identity");
		assert.equal(remembered.size, 1);

		// Folder replaced by readable acme.new: remembered entry for acme.old is pruned immediately.
		const replaced = computePluginAbsence(
			{
				rows: [claimedNewRow],
				problems: [],
				claims: { names: new Set([newPlugin]), unclaimed: [] },
				ownFoldersSearched: true,
				rootOrigins: new Map(),
			},
			{ kinds: {} },
			remembered,
		);
		assert.equal(remembered.size, 0, "remembered identity pruned once folder is claimed");
		assert.equal(isPluginAbsent(replaced, oldPlugin), true, "acme.old is now confirmed absent");
		assert.equal(isPluginAbsent(replaced, newPlugin), false, "acme.new is present");

		// Folder later breaks again with no applied metadata: acme.old is NOT resurrected; folder obscures third-party.
		const brokenAgain = computePluginAbsence(
			{
				rows: [brokenRow],
				problems: [],
				claims: { names: new Set(), unclaimed: [{ root, dir, origin: "yours" }] },
				ownFoldersSearched: true,
				rootOrigins: new Map(),
			},
			{ kinds: {} },
			remembered,
		);
		assert.equal(brokenAgain?.present.has(oldPlugin), false, "stale acme.old identity was not resurrected");
		assert.equal(isPluginAbsent(brokenAgain, newPlugin), false, "unidentified broken folder protects third-party");
	});

	await it("non-excluded PluginAbsenceState changes refresh only lists and absenceRevision without dropping memos or re-asking views", async () => {
		const { w, pi, asOwner, discovery } = await setupWithDiscovery({
			initial: [pluginRow()],
		});
		const engine = await engineOf(w.host, context);

		await w.host.root(
			async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace: pi }, { readyTimeout: 500 });
				const managed = await ctx.get(ManagedThingsList, { workspace: pi, kind: NO_KIND, from: "" });
				const absence = await ctx.get(PluginAbsence, { name: ids.plugin("acme.other") });
				await until(ws.state, (s) => s.kind === "live", within("workspace live", ctx));
				(await managed.list.watch(ctx)).start(async () => {});
				(await absence.absent.watch(ctx)).start(async () => {});
				await until(managed.list, (l) => l.rows.length > 0, within("list ready", ctx));
				assert.equal(absence.absent.value, true, "unrelated plugin initially absent");
				assert.ok(engine.held().memos > 0, "workspace memos populated");

				const asksBefore = w.count("pi.things.world-asks");
				const computesBefore = w.count("pi.things.world-computes");
				const listsBefore = w.count("pi.things.world-lists");

				// Change `obscureThirdParty` via a discovery problem while keeping `excluded` unchanged (empty).
				discovery.set({
					plugins: [pluginRow()],
					problems: [{ path: "/installed/broken", root: "/installed", error: "bad json" }],
				});
				await until(absence.absent, (v) => !v, within("absence flips to false", ctx));

				assert.equal(
					w.count("pi.things.world-asks") - asksBefore,
					0,
					"non-excluded absence change must not re-ask Gives views",
				);
				assert.equal(
					w.count("pi.things.world-computes") - computesBefore,
					0,
					"non-excluded absence change must not clear workspace access memos",
				);
				assert.ok(
					w.count("pi.things.world-lists") - listsBefore > 0,
					"non-excluded absence change still refreshes computed lists",
				);

				// Changing `excluded` (disabling a plugin) DOES trigger excludedChanged() / #accessAnew().
				const asksBeforeExclude = w.count("pi.things.world-asks");
				const computesBeforeExclude = w.count("pi.things.world-computes");
				discovery.set({
					plugins: [pluginRow({ kind: "chosen" }, { kind: "free", on: false, from: "app" })],
					problems: [{ path: "/installed/broken", root: "/installed", error: "bad json" }],
				});
				assert.ok(w.count("pi.things.world-asks") - asksBeforeExclude > 0, "excluded change re-asks Gives views");
				assert.ok(
					w.count("pi.things.world-computes") - computesBeforeExclude > 0,
					"excluded change recomputes cleared memos",
				);
			},
			context,
			{ principal: asOwner },
		);
	});

	await it("fails closed on idlePluginsView (discovery: null) and when runtime omits plugins", async () => {
		const idle = idlePluginsView(new PluginFailures()).rows();
		assert.equal(idle.discovery, null, "idle view has no completed discovery snapshot");
		const idleAbsence = computePluginAbsence(idle.discovery, idle.applied());
		assert.equal(
			isPluginAbsent(idleAbsence, ids.plugin("pi.gone")),
			false,
			"idle view protects built-in plugins until real discovery runs",
		);
		assert.equal(
			isPluginAbsent(idleAbsence, acme.plugin),
			false,
			"idle view protects third-party plugins until real discovery runs",
		);

		// Default `world()` omits `runtime.value.plugins` -> discovery and policy are unknown.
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

		await w.reload(acme.folder, context, EMPTY_FACET);

		await w.host.root(
			async (ctx) => {
				const absence = await ctx.get(PluginAbsence, { name: acme.plugin });
				(await absence.absent.watch(ctx)).start(async () => {});
				assert.equal(absence.absent.value, false, "unknown runtime plugins must report absent: false");
			},
			context,
			{ principal: asOwner },
		);
		assert.equal(
			await refusal(store.remove({ workspace: pi, thing: fixed }, context)),
			"invalid fixedStays",
			"unknown discovery/policy state must never permit deleting fixed things",
		);
	});
});
