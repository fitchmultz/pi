// A fresh store, its live World, and the held page lists for one case.

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import {
	type Ctx,
	checkValue,
	compareNames,
	BACKGROUND_CONTEXT as context,
	type GetOptions,
	LocateAnswer,
	ManagedThingsList,
	NO_KIND,
	NOT_ASKED,
	type Party,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
	type Role,
	type Schema,
	type Source,
	type Static,
	type ThingId,
	ThingsList,
	type Watchable,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { ThingsStore } from "../../src/things/contract.server.ts";
import { partyKey, sourceKey } from "../../src/things/contract.ts";
import { ShareList, type ShareRow } from "../../src/things/lists.ts";
import { NO_PARENT } from "../../src/things/tables.ts";
import { defined } from "../defined.ts";
import { Board, TestArea } from "./kinds.ts";
import { worldWithEngine } from "./world.ts";

export const BY: Source = { kind: "plugin", plugin: ids.plugin("test.maker") };

/** A person's row as a probe writes it straight into the table (its name and owner flag set per row). */
const PROBE_BY = { kind: "plugin", plugin: ids.plugin("test.maker") } as const;
export const PROBE_PERSON = {
	person: ids.person(""),
	name: "",
	owner: 0,
	madeBy: PROBE_BY,
	madeByKey: sourceKey({ kind: "plugin", plugin: ids.plugin("test.maker") }),
} as const;

type Rows<R> = Watchable<{ readonly rows: readonly R[] }>;
export type Held<R> = { readonly ref: { readonly list: Rows<R> }; readonly rows: () => readonly R[] };

/** A whole list's order on the page: hidden rows last, unnamed agents after the named rows, then by folded name. */
type PageRow = Parameters<typeof compareNames>[0] & { readonly hidden?: boolean; readonly unnamed?: boolean };
function pageOrder(x: PageRow, y: PageRow): number {
	if ((x.hidden ?? false) !== (y.hidden ?? false)) {
		return x.hidden === true ? 1 : -1;
	}
	if ((x.unnamed ?? false) !== (y.unnamed ?? false)) {
		return x.unnamed === true ? 1 : -1;
	}
	return compareNames(x, y);
}

/** An observer of a list held straight from the World that reads only its first value. */
export const QUIET = { advance(): void {}, end(): void {} };

/** The names of `rows`, in their order. */
export const names = (rows: readonly { readonly name: string }[]): string[] => rows.map(({ name }) => name);

export function readListValue<S extends Schema>(schema: S, value: unknown): Static<S> {
	const matches = (candidate: unknown): candidate is Static<S> => checkValue(schema, candidate) === undefined;
	assert.ok(matches(value), "unexpected list value");
	return value;
}

type ListFixture = Awaited<ReturnType<typeof worldWithEngine>> & {
	readonly store: Reference<typeof ThingsStore>;
	readonly pi: WorkspaceId;
};

/** Sets up the things host for a single case; cleanup is registered before any store or list lookup. */
export async function listWorld(
	t: TestContext,
	more: Parameters<typeof worldWithEngine>[1] = [],
): Promise<ListFixture & ReturnType<typeof listHelpers>> {
	const { w, engine } = await worldWithEngine(context, more);
	t.after(() => w.close(context));
	const store = await w.host.get(ThingsStore, {}, context);
	const pi = defined((await store.workspaces.children.page({ parent: NO_PARENT }, 1, context)).items[0]).workspace;
	const fixture = { w, engine, store, pi };
	return { ...fixture, ...listHelpers(fixture) };
}

function listHelpers({ w, engine, store }: ListFixture) {
	const plain = (parent: WorkspaceId, name: string) =>
		store.makeWorkspace({ kind: TestArea.name, workspace: parent, name, input: {}, by: BY }, context);

	const board = (workspace: WorkspaceId, name: string, kind = Board.name) =>
		store.make({ kind, workspace, name, input: {}, by: BY }, context);

	/** Gives `party` role `role` at `workspace`, or on `thing` there. */
	const role = (workspace: WorkspaceId, party: Party, given: Role, thing?: ThingId) =>
		store.setRole(
			{ workspace, ...(thing === undefined ? {} : { thing }), party, role: given, source: BY, by: BY },
			context,
		);

	/** A person with role `given` (Editor by default) at `workspace` (when given): their principal and party. */
	async function person(name: string, workspace?: WorkspaceId, given: Role = "editor") {
		const id = await store.createPerson({ name, madeBy: BY }, context);
		const party: Party = { kind: "person", person: id };
		if (workspace !== undefined) {
			await role(workspace, party, given);
		}
		const principal: PiRoamPrincipal = { kind: "person", person: id, name };
		return { principal, party, id, caller: { kind: "person", person: id } as const };
	}

	/**
	 * Runs `fn` as `principal` holding the reference from `open`, its list followed; its rows as a page orders a
	 * whole list (hidden last, unnamed agents after the named rows, then by folded name: `compareNames`).
	 */
	function holding<R extends PageRow>(
		principal: PiRoamPrincipal,
		open: (ctx: Ctx<PiRoamPrincipal>, options: GetOptions) => Promise<Held<R>["ref"]>,
		fn: (held: Held<R>, ctx: Ctx<PiRoamPrincipal>) => Promise<void>,
	): Promise<void> {
		return w.host.root(
			async (ctx) => {
				const ref = await open(ctx, { readyTimeout: 500 });
				(await ref.list.watch(ctx)).start(async () => {});
				await fn({ ref, rows: () => [...ref.list.value.rows].sort(pageOrder) }, ctx);
			},
			context,
			{ principal },
		);
	}

	/**
	 * Runs `fn` as `principal` holding `open`'s list, its member followed; its rows now.
	 * Rejects as the hold does (a denied caller).
	 */
	function holdingRows<R>(
		principal: PiRoamPrincipal,
		open: (ctx: Ctx<PiRoamPrincipal>) => Promise<Rows<R>>,
		fn: (rows: () => readonly R[], watched: Rows<R>, ctx: Ctx<PiRoamPrincipal>) => Promise<void>,
	): Promise<void> {
		return w.host.root(
			async (ctx) => {
				const list = await open(ctx);
				(await list.watch(ctx)).start(async () => {});
				await fn(() => list.value.rows, list, ctx);
			},
			context,
			{ principal },
		);
	}

	/** `who`'s management listing at `workspace` as `[thing, letIn]`, and their things list's things. */
	const listings = async (who: PiRoamPrincipal, workspace: WorkspaceId) => {
		const seen: { managed: (readonly [ThingId, boolean])[]; things: ThingId[] } = { managed: [], things: [] };
		await holding(
			who,
			(ctx, options) => ctx.get(ManagedThingsList, { workspace, kind: NO_KIND, from: "" }, options),
			async (held) => {
				seen.managed = held.rows().map(({ thing, letIn }) => [thing, letIn] as const);
			},
		);
		await holding(
			who,
			(ctx, options) => ctx.get(ThingsList, { workspace, kind: NO_KIND, from: "" }, options),
			async (held) => {
				seen.things = held.rows().map(({ thing }) => thing);
			},
		);
		return seen;
	};

	/** `who`'s share list at `workspace` (or on `thing` there), each row as `name (from) role [owner]`. */
	const sharePeople = async (
		who: PiRoamPrincipal,
		workspace: WorkspaceId,
		places: Record<string, string>,
		thing = NOT_ASKED.thing,
	) => {
		let seen: readonly { name: string; from: string | null; role: string; owner: boolean }[] = [];
		await holding(
			who,
			(ctx, options) => ctx.get(ShareList, { workspace, thing }, options),
			async (held) => {
				seen = held.rows();
			},
		);
		return seen.map(
			({ name, from, role: given, owner }) =>
				`${name} (${from === null ? "here" : places[from]}) ${given}${owner ? " owner" : ""}`,
		);
	};

	/** Holds `Locate` of person `person` at `workspace` for the machine's owner: who set the row it answers now. */
	async function locating(workspace: WorkspaceId, id: PersonId) {
		const owner = await store.machineOwner({}, context);
		let value: unknown;
		const held = defined(
			await engine.attachValue(
				{
					kind: "locate",
					workspace,
					asker: { kind: "person", person: owner.person },
					person: id,
					group: NOT_ASKED.group,
					thing: NOT_ASKED.thing,
					under: NOT_ASKED.under,
				},
				{
					advance: (change: { readonly kind: string; readonly value?: unknown }) => {
						if (change.kind === "value") {
							value = change.value;
						}
					},
					end: () => {},
				},
			),
		);
		value = held.value;
		// Who set the row: a person's or agent's name, else its kind ("removed").
		const setter = () => {
			const answer = readListValue(LocateAnswer, value);
			if (answer.kind !== "ready" || answer.placement !== "people") {
				return;
			}
			const { by } = answer.row;
			return by.kind === "person" || by.kind === "agent" ? by.name : by.kind;
		};
		return { setter, detach: held.detach };
	}

	/** `who`'s row of `party` in the share list of `workspace` (on `thing` there). */
	const shareRowOf = async (who: PiRoamPrincipal, workspace: WorkspaceId, party: Party, thing = NOT_ASKED.thing) => {
		let found: ShareRow | undefined;
		await holding(
			who,
			(ctx, options) => ctx.get(ShareList, { workspace, thing }, options),
			async (held) => {
				found = held.rows().find((row) => row.partyKey === partyKey(party));
			},
		);
		return found;
	};

	return {
		plain,
		board,
		role,
		person,
		holding,
		holdingRows,
		listings,
		sharePeople,
		locating,
		shareRowOf,
	};
}
