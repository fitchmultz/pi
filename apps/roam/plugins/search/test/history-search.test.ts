// Cross-session history search and read enforce live session read permissions and same-workspace isolation
// without ever starting a sibling session worker.

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	epochOf,
	type Party,
	type Role,
	type SessionId,
	sessionOf,
	type ThingId,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	Place,
	TEST_PLACES,
	type TestServer,
	type TestThings,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { BY } from "../../../test/things/kind-server.ts";
import { SearchHistory } from "../contract.ts";
import { SearchIndex } from "../own.server.ts";

let t: TestServer;
let store: TestThings;
const CONV = ids.conversation("1");

beforeEach(async () => {
	t = await testServer({ plugins: [TEST_PLACES] }, context);
	store = await thingsStore(t.host, context);
});

afterEach(async () => {
	try {
		const runtime = await t.host.registry(ServerRuntime, context);
		const runner = await runtime.value.runner(context);
		assert.ok(runner);
		assert.deepEqual(Object.keys(runner.state()), [], "cross-session history search/read never starts a worker");
	} finally {
		await t.close(context);
	}
});

await it("scopes all: true strictly to readable sibling sessions in the same workspace and enforces live revocation on read", async () => {
	const workspace = await store.makeWorkspace(
		{ workspace: store.pi, kind: Place.name, name: "Shared Project", input: {}, by: BY },
		context,
	);
	const otherWorkspace = await store.makeWorkspace(
		{ workspace: store.pi, kind: Place.name, name: "Other Project", input: {}, by: BY },
		context,
	);

	const caller = await makeSession("Caller Session", workspace, true);
	const readableSibling = await makeSession("Readable Sibling", workspace, true);
	const privateSibling = await makeSession("Private Sibling", workspace, false);
	const deniedSibling = await makeSession("Denied Sibling", workspace, true);
	const otherWorkspaceSession = await makeSession("Other Workspace Session", otherWorkspace, true);

	// Grant caller's agent Viewer on the shared parent workspace and on the other workspace,
	// plus an explicit `none` on deniedSibling.
	const callerAgent: Party = { kind: "agent", session: caller };
	await setRole(workspace, callerAgent, "viewer");
	await setRole(deniedSibling, callerAgent, "none");
	await setRole(otherWorkspace, callerAgent, "viewer");

	await indexEntries(caller, [{ entry: 1, role: "user", text: "beryl caller prose", at: 10 }]);
	await indexEntries(
		readableSibling,
		[
			{ entry: 1, role: "user", text: "neighbor before in sibling", at: 19 },
			{ entry: 2, role: "user", text: "beryl sibling prose", at: 20 },
			{ entry: 4, role: "assistant", text: "neighbor after in sibling", at: 22 },
		],
		[{ entry: 3, role: "toolResult", text: "[toolResult: bash, done]\nberyl_sibling_tool", at: 21 }],
	);
	await indexEntries(privateSibling, [{ entry: 1, role: "user", text: "beryl private_leak_canary", at: 30 }]);
	await indexEntries(deniedSibling, [{ entry: 1, role: "user", text: "beryl denied_leak_canary", at: 40 }]);
	await indexEntries(otherWorkspaceSession, [
		{ entry: 1, role: "user", text: "beryl other_workspace_canary", at: 50 },
	]);

	await t.host.root(
		async (ctx) => {
			const history = await ctx.get(SearchHistory, {});

			// Prose all: true finds caller + readableSibling ONLY.
			const found = await history.search({ query: "beryl", conversation: CONV, limit: 20, all: true }, ctx);
			assert.deepEqual(
				new Set(
					found.hits.map(({ session, sessionTitle, entry }) => `${session ?? ""}:${sessionTitle ?? ""}:${entry}`),
				),
				new Set([`${caller}:Caller Session:1`, `${readableSibling}:Readable Sibling:2`]),
			);

			// Unreadable or other-workspace canaries never appear.
			for (const canary of ["private_leak_canary", "denied_leak_canary", "other_workspace_canary"]) {
				const leak = await history.search(
					{ query: canary, conversation: CONV, limit: 20, all: true, includeToolResults: true },
					ctx,
				);
				assert.deepEqual(leak.hits, [], `${canary} must not leak`);
			}

			// Tool result in sibling is opt-in via includeToolResults.
			assert.deepEqual(
				(await history.search({ query: "beryl_sibling_tool", conversation: CONV, limit: 20, all: true }, ctx)).hits,
				[],
			);
			const toolFound = await history.search(
				{ query: "beryl_sibling_tool", conversation: CONV, limit: 20, all: true, includeToolResults: true },
				ctx,
			);
			assert.deepEqual(
				toolFound.hits.map(({ session, entry, role, sessionTitle }) => [session, entry, role, sessionTitle]),
				[[readableSibling, 3, "toolResult", "Readable Sibling"]],
			);

			// Reading authorized sibling + forged unauthorized items returns only authorized and puts all denied into missing.
			const read = await history.read(
				{
					items: [
						{ session: readableSibling, conversation: CONV, entry: ids.entry(2) },
						{ session: privateSibling, conversation: CONV, entry: ids.entry(1) },
						{ session: deniedSibling, conversation: CONV, entry: ids.entry(1) },
						{ session: otherWorkspaceSession, conversation: CONV, entry: ids.entry(1) },
					],
					around: 1,
					includeToolResults: true,
				},
				ctx,
			);
			assert.deepEqual(read.entries, [
				{
					session: readableSibling,
					sessionTitle: "Readable Sibling",
					conversation: CONV,
					entry: 1,
					role: "user",
					text: "neighbor before in sibling",
				},
				{
					session: readableSibling,
					sessionTitle: "Readable Sibling",
					conversation: CONV,
					entry: 2,
					role: "user",
					text: "beryl sibling prose",
				},
				{
					session: readableSibling,
					sessionTitle: "Readable Sibling",
					conversation: CONV,
					entry: 3,
					role: "toolResult",
					text: "[toolResult: bash, done]\nberyl_sibling_tool",
				},
			]);
			assert.deepEqual(read.missing, [
				{ session: privateSibling, conversation: CONV, entry: 1 },
				{ session: deniedSibling, conversation: CONV, entry: 1 },
				{ session: otherWorkspaceSession, conversation: CONV, entry: 1 },
			]);

			// Revoking access immediately blocks both search and read on the same hold.
			await setRole(readableSibling, callerAgent, "none");
			const afterRevokeSearch = await history.search(
				{ query: "beryl", conversation: CONV, limit: 20, all: true },
				ctx,
			);
			assert.deepEqual(
				afterRevokeSearch.hits.map(({ session }) => session),
				[caller],
			);
			const afterRevokeRead = await history.read(
				{ items: [{ session: readableSibling, conversation: CONV, entry: ids.entry(2) }] },
				ctx,
			);
			assert.deepEqual(afterRevokeRead, {
				entries: [],
				missing: [{ session: readableSibling, conversation: CONV, entry: 2 }],
			});
		},
		context,
		{ principal: { kind: "worker", session: caller } },
	);
});

async function makeSession(name: string, parent: WorkspaceId, shared: boolean): Promise<SessionId> {
	const workspace = sessionOf(
		await store.makeWorkspace(
			{
				workspace: parent,
				kind: SessionWorkspace.name,
				name,
				input: { shared, model: null, location: null },
				by: BY,
			},
			context,
		),
	);
	const agent = (await store.placesIn(workspace, context)).find(({ kind }) => kind === AgentKind.name);
	assert.ok(agent);
	await until(
		store.madePending,
		(rows) => rows.every(({ thing }) => thing !== agent.thing),
		within("session made", context),
	);
	return workspace;
}

async function setRole(workspace: WorkspaceId, party: Party, role: Role, thing?: ThingId): Promise<void> {
	await store.setRole({ workspace, thing, party, role, source: BY, by: BY }, context);
}

async function indexEntries(
	session: SessionId,
	messages: readonly {
		readonly entry: number;
		readonly role: "user" | "assistant";
		readonly text: string;
		readonly at: number;
	}[],
	toolMessages: readonly {
		readonly entry: number;
		readonly role: "assistant" | "toolResult";
		readonly text: string;
		readonly at: number;
	}[] = [],
): Promise<void> {
	await t.host.root(async (ctx) => {
		const index = await ctx.get(SearchIndex, {});
		const of = { session, conversation: CONV };
		const bookmark = await index.bookmark(of, ctx);
		assert.ok(bookmark);
		const through = ids.entry(Math.max(...messages.map((m) => m.entry), ...toolMessages.map((m) => m.entry)));
		await index.index(
			{
				...of,
				...bookmark,
				after: bookmark.through,
				through,
				messages: messages.map(({ entry, role, text, at }) => ({
					entry: ids.entry(entry),
					role,
					text,
					messageAt: epochOf(at),
				})),
				toolMessages: toolMessages.map(({ entry, role, text, at }) => ({
					entry: ids.entry(entry),
					role,
					text,
					messageAt: epochOf(at),
				})),
			},
			ctx,
		);
	}, context);
}
