// The mcp plugin's store (`store.ts`): a make gives a server a life of its own (not the initial document's
// `LEGACY_LIFE`), and a stdio server's folder is stored in either system's spelling (a Windows one too). Its live
// transport changes are tested with device policy (`policy.test.ts`).

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	arr,
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	FolderColumn,
	type Host,
	lit,
	method,
	nul,
	obj,
	openStore,
	opt,
	type PiRoamPrincipal,
	Server,
	sqliteBackend,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { callerKey, openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { RUNTIME, THINGS } from "../../../test/things/world.ts";
import { McpServerKind } from "../contract.ts";
import { mcpPlugin } from "../plugin.ts";
import { LEGACY_LIFE, McpStore, serveStore } from "../store.ts";

let path: string;

beforeEach(async () => {
	path = join(await mkdtemp(join(tmpdir(), "pi-roam-mcp-store-")), "store.db");
});

afterEach(() => rm(join(path, ".."), { recursive: true, force: true }));

describe("a server's document", () => {
	it("gets a life of its own at its make, and keeps a Windows folder as written", async () => {
		await on(async (host) => {
			const store = await host.get(McpStore, {}, context);
			const server = ids.thing("windows", McpServerKind);
			const transport = {
				kind: "stdio" as const,
				command: "npx",
				args: ["-y", "x"],
				folder: ids.folder("C:\\Users\\anna"),
			};
			await store.make({ server, transport, source: "" }, context);
			const stored = await store.servers.get(server, context);
			assert.deepEqual(stored?.transport, transport);
			assert.deepEqual(stored?.secrets, {});
			assert.ok(stored !== undefined && stored.life !== LEGACY_LIFE, "a make's own life");
		});
	});

	it("persists SecretReference values intact for headers and env and rejects malformed names", async () => {
		await on(async (host) => {
			const store = await host.get(McpStore, {}, context);
			const httpServer = ids.thing("http-refs", McpServerKind);
			const httpTransport = {
				kind: "http" as const,
				url: "https://mcp.example.com/mcp",
				headers: {
					Authorization: { secret: "api_token" },
					"X-Sub": { secret: "bundle", key: "sub" },
					"X-Plain": "visible",
				},
			};
			await store.make({ server: httpServer, transport: httpTransport, source: "" }, context);
			await store.setSecretToken(
				{ server: httpServer, name: "api_token", token: "tok-1", revision: "rev-1" },
				context,
			);
			const storedHttp = await store.servers.get(httpServer, context);
			assert.deepEqual(storedHttp?.transport, httpTransport);
			assert.deepEqual(storedHttp?.secrets, { api_token: { token: "tok-1", revision: "rev-1" } });

			const stdioServer = ids.thing("stdio-refs", McpServerKind);
			const stdioTransport = {
				kind: "stdio" as const,
				command: "node",
				args: ["server.js"],
				env: { API_TOKEN: { secret: "cli_token" }, MODE: "dev" },
			};
			await store.make({ server: stdioServer, transport: stdioTransport, source: "" }, context);
			assert.deepEqual((await store.servers.get(stdioServer, context))?.transport, stdioTransport);

			await assert.rejects(
				store.make(
					{
						server: ids.thing("bad-proto", McpServerKind),
						transport: {
							kind: "http",
							url: "https://mcp.example.com/mcp",
							headers: { Authorization: { secret: "__proto__" } },
						},
						source: "",
					},
					context,
				),
				/expected to match|malformed secret name/,
			);
			await assert.rejects(
				store.setSecretToken(
					{ server: httpServer, name: "constructor", token: "tok-2", revision: "rev-2" },
					context,
				),
				/expected to match|malformed secret name/,
			);
		});
	});

	it("migrates a version 1 server document to version 2 with empty secrets", async () => {
		const StoredV1 = obj({
			transport: union([
				obj({ kind: lit("http"), url: str() }),
				obj({ kind: lit("stdio"), command: str(), args: arr(str()), folder: opt(FolderColumn) }),
				nul(),
			]),
			alias: str(),
			source: str(),
			token: str(),
			retired: arr(str()),
			life: str(),
		});
		const ServersV1 = mcpPlugin.document("servers", {
			schema: StoredV1,
			version: 1,
			keyed: true,
			persist: true,
			initial: () => ({ transport: null, alias: "", source: "", token: "", retired: [], life: LEGACY_LIFE }),
			checkpointWhen: () => true,
		});
		const OldStore = mcpPlugin.local("store", {
			version: 1,
			params: {},
			members: {
				seed: method(obj({ server: str(), url: str() })),
			},
		});
		const server = ids.thing("legacy-v1", McpServerKind);
		const oldFacet = defineFacet((h) => {
			h.serve(OldStore, (_params, self) => {
				const docs = self.document(ServersV1);
				return {
					seed: async ({ server: id, url }, ctx) => {
						await docs.change(
							id,
							(draft) => {
								draft.transport = { kind: "http", url };
								draft.alias = "legacy";
								draft.token = "oauth-tok";
								draft.life = "v1-life";
							},
							ctx,
						);
						return null;
					},
				};
			});
		});
		{
			const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
			const host = createHost<PiRoamPrincipal>({
				address: Server(),
				principal: { kind: "server" },
				principalKey: callerKey,
				store,
				onError: (error) => assert.fail(error.kind),
			});
			try {
				await host.load([{ name: mcpPlugin.name, facet: oldFacet }], context);
				await (await host.get(OldStore, {}, context)).seed({ server, url: "https://old.example/mcp" }, context);
			} finally {
				await host.close(context);
				await store.close(context);
			}
		}
		await on(async (host) => {
			const store = await host.get(McpStore, {}, context);
			const migrated = await store.servers.get(server, context);
			assert.deepEqual(migrated, {
				transport: { kind: "http", url: "https://old.example/mcp" },
				alias: "legacy",
				source: "",
				token: "oauth-tok",
				secrets: {},
				retired: [],
				life: "v1-life",
			});
		});
	});
});

/** A host on the store file at `path` with the store served, for `work`; closed after it. */
async function on(work: (host: Host<PiRoamPrincipal>) => Promise<void>): Promise<void> {
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	const host = createHost<PiRoamPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		principalKey: callerKey,
		store,
		onError: (error) => assert.fail(error.kind),
	});
	try {
		// The runtime's config files: `McpStore` fences its keeper's writes by this Pi's mcp.json.
		// The things layer: the store holds the things whose facts it settles.
		const facet = defineFacet((h) => serveStore(h));
		await host.load([RUNTIME, THINGS, { name: mcpPlugin.name, facet }], context);
		await work(host);
	} finally {
		await host.close(context);
		await store.close(context);
	}
}
