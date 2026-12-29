// The mcp plugin on a session's worker: the MCP servers' tools in code mode, from the MCP server things the agents hold
// and from the servers of `mcp.json` files, in one naming; and the kinds' own tools (`agent-tools.ts`,
// `files-agent-tools.ts`).
//
// Tools are named as pi names MCP tools (`mcp__<server>__<tool>`), the one exception to the harness's naming rule
// (names.md); a thing's `<server>` is its alias (its name unless set). Of servers whose aliases give the same, the
// nearest keeps it and each other one gets a short hash of its id, stable whatever else is held; a file server keeps its
// name's part unless a thing has it. Two tools whose names would meet both get pi-mcp's hash, whatever the listing's
// order.
//
// A tool's parameters are its input schema, behind code mode only: no model API reads it. A thing's call is checked
// again through the server's thing (`call`, Use): it runs only while the reference is live, grants Use, and the server
// still lists the tool. A server whose tools are still coming gives its namespace marked pending: a call waits until
// they are listed, or fails once the first attempt failed. The nearest MCP files thing held tells the file servers its
// switches and sign-ins (none held: none run); objects of their own give them the machine part's starter and fetcher,
// and the server's side of their sign-ins (`McpFileAuth`).

import {
	type Context,
	contribute,
	defineFacet,
	forbidden,
	type NativeWatchable,
	until,
	untilAborted,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	createMcpToolName,
	defineExtension,
	type Extension,
	type ToolExecutionApi,
	type ToolNamespace,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineFetches, MachineProcesses } from "@earendil-works/pi-roam/v1/worker/environments";
import {
	againAll,
	againWhen,
	type CodeModeTool,
	type HarnessPart,
	HarnessPlugins,
	type HeldThing,
	HeldThings,
	type Holding,
	managedHeld,
	type OpenHarness,
	SessionHarness,
	switchedTools,
	switchesTools,
	thingHarness,
	thingTools,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { SERVERS, serverTools } from "./agent-tools.ts";
import {
	answerOf,
	hashedPart,
	isObject,
	listMcpResourcesTool,
	type McpListResourcesResult,
	type McpReadResourceResult,
	type McpResourceServer,
	namePart,
	namespaceOf,
	READ_MCP_RESOURCE_TOOL,
	readMcpResourceTool,
	saveMcpOutputTool,
	toolShape,
} from "./code-mode-tools.ts";
import { MCP_SERVER_SWITCHES, McpServerKind, McpServerToolsKind, type McpTool } from "./contract.ts";
import { McpFileAuth } from "./file-auth.ts";
import { serveFileReport } from "./file-report.ts";
import type { FileServerRun } from "./file-server.ts";
import { FileServers } from "./file-servers.ts";
import { fileResourceName, fileTools, resolveFileResourceNames, type ToolEntry } from "./file-tools.ts";
import { FILES_TOOLS } from "./files-agent-tools.ts";
import { McpFilesKind } from "./files-kind.ts";
import { firstConnect } from "./own.ts";
import { mcpPlugin } from "./plugin.ts";
import { McpSettingsServers } from "./settings-servers.ts";

/** An MCP server the agents hold. */
type Held = HeldThing<typeof McpServerKind>;

/** A held server with Use: the thing, its reference with Use, and its part of the tool names. */
type Server = {
	readonly held: Held;
	readonly use: NonNullable<ReturnType<typeof withUse>>;
	readonly part: string;
};

const ResourceTools = mcpPlugin.registry<Holding | null | undefined, readonly Extension[]>("resource-tools", {
	version: 1,
});

export default defineFacet((host, self) => {
	// The facet's file servers (a reload's facet has its own): the parts read them, an object of their own follows the
	// open harness for them (a registry is read from an object's `self`).
	const files = new FileServers();
	// Currently held MCP server things with Use, updated each time the harness part re-evaluates.
	let heldServers: readonly Server[] = [];

	const resolveResourceServers = (api: ToolExecutionApi, context: Context, targetServer?: string) =>
		resourceServersOf(heldServers, files, api, context, targetServer);

	const resources = [
		defineExtension({
			name: mcpPlugin.id("resources"),
			namespace: {
				name: "mcp_resources",
				description:
					"MCP resource discovery and blob-backed media output tools (`list_mcp_resources`, `read_mcp_resource`, `save_mcp_output`).",
			},
			tools: [
				saveMcpOutputTool(),
				listMcpResourcesTool(resolveResourceServers),
				readMcpResourceTool(resolveResourceServers),
			],
		}),
	];
	const noResources: readonly Extension[] = [];
	// Compose with the holding so the first request sees the helpers without waiting for the file servers' watches.
	host.serve(ResourceTools, {
		compose: ([holding]) => {
			const things = holding?.value?.things;
			const server = things?.get(McpServerKind.name)?.some(({ granted }) => granted.has("use")) === true;
			const config = things?.get(McpFilesKind.name)?.at(-1)?.granted.has("read") === true;
			return server || config ? resources : noResources;
		},
	});

	thingHarness(self, McpServerKind, (things) => {
		const servers = serversOf(things);
		heldServers = servers;
		const taken = new Set(servers.map(({ part }) => part));
		const reservedResources = reservedThingResourceNames(servers);
		const fromFiles = fileTools(files, taken, reservedResources);
		const entries = [...servers.flatMap((server) => thingEntries(server, servers)), ...fromFiles.entries];
		// A name two tools would share (`a-b` and `a_b`) gets pi-mcp's hash for both, whatever the listing's order: a
		// relisting never hands a script's name to another tool.
		const plainOf = (entry: ToolEntry) => createMcpToolName(entry.part, entry.tool);
		const shared = new Set<string>();
		const seen = new Set<string>();
		for (const entry of entries) {
			const plain = plainOf(entry);
			(seen.has(plain) ? shared : seen).add(plain);
		}
		const tools = entries.map((entry) => {
			const plain = plainOf(entry);
			return entry.make(shared.has(plain) ? createMcpToolName(entry.part, entry.tool, () => true) : plain);
		});
		const followed: NativeWatchable<unknown>[] = servers.flatMap(({ held, use }) => [
			held.ref.name,
			use.alias,
			use.inputSchemas,
			use.instructions,
			use.hasResources,
		]);
		// A server's name and alias, its schemas (made anew at each listing, with its tools) and its instructions,
		// compared by identity: a change gives the part again; so does a file server's start, stop or listing.
		const named = againWhen(followed, (value) => value);
		// A first connect that fails: the server's tools are no longer coming.
		const connected = againWhen(
			servers.map(({ use }) => use.status),
			(status) => firstConnect(status),
		);
		const again: NonNullable<HarnessPart["again"]> = (refresh) => {
			const stops = [named(refresh), connected(refresh), files.onTools(refresh)];
			return () => {
				for (const stop of stops) stop();
			};
		};
		// Ready once the file servers at the conversations' locations started and connected or failed once, at most 1 s
		// for the connects: a server slow to start gives its tools at a later request (`FileServers.ready`).
		const namespaces = [...servers.flatMap(pendingNamespace), ...fromFiles.pending];
		return { tools, namespaces, again, ready: (context) => files.ready(context) };
	});
	// The tools that set servers up, through the MCP server tools in effect (the servers' own tools, above, don't go with
	// them), and the mcp.json switches' (make, read, set).
	switchedTools(self, McpServerToolsKind, serverTools, SERVERS);
	switchesTools(self, McpServerToolsKind, {
		namespace: SERVERS,
		makes: "a server",
		names: MCP_SERVER_SWITCHES,
		seed: "MCP server tools",
	});
	thingTools(self, McpFilesKind, FILES_TOOLS);
	thingHarness(self, McpFilesKind, (things) => {
		// An `override` kind: the nearest held applies (held nearest last), the ones above it don't.
		const nearest = things.at(-1);
		const read = withTicks(nearest?.ref, "read");
		files.want(
			nearest === undefined || read === undefined
				? undefined
				: {
						thing: nearest.thing,
						switches: { machineFile: read.machineFile.value, projectFile: read.projectFile.value },
						signIns: read.signIns.value,
					},
		);
		const managed = managedHeld(things);
		if (read === undefined || managed.again === undefined) return managed;
		const changed = againWhen<unknown, unknown>([read.machineFile, read.projectFile, read.signIns], (value) => value);
		return { ...managed, again: againAll(managed.again, changed) };
	});
	serveFileReport(host, files);
	// The machine part's starter from an object of its own: a worker without the environments plugin (a test's) still
	// follows the locations, its servers' starts refused until a starter is there.
	contribute(host, mcpPlugin.id("file-starter"), (part) => {
		const starter = part.registry(MachineProcesses);
		const fetcher = part.registry(MachineFetches);
		part.onLive(async (ctx) => {
			files.attachStarter(() => starter.value);
			files.attachFetcher(() => fetcher.value);
			try {
				await untilAborted(ctx);
			} finally {
				files.attachStarter(undefined);
				files.attachFetcher(undefined);
			}
		});
	});
	// The sign-ins of the servers by URL, on the server, from an object of its own: held for the worker's life.
	contribute(host, mcpPlugin.id("file-auth"), (part) => {
		const runtime = part.registry(WorkerRuntime);
		const auth = part.get(McpFileAuth, { session: runtime.value.session });
		part.onLive(async (ctx) => {
			files.attachAuth(auth);
			try {
				await untilAborted(ctx);
			} finally {
				files.attachAuth(undefined);
			}
		});
	});
	// The Settings servers that replace entries by URL, on the server: their keys followed for the worker's life (none
	// known, `null`, until the first answer: no server by URL starts before it).
	contribute(host, mcpPlugin.id("settings-servers"), (part) => {
		const runtime = part.registry(WorkerRuntime);
		const settings = part.get(McpSettingsServers, { session: runtime.value.session });
		part.onLive(async (ctx) => {
			const keys = await settings.keys.watch(ctx);
			try {
				files.take(keys.value);
				keys.start(async (call) => {
					if (call.kind === "value") files.take(call.value);
				});
				await untilAborted(ctx);
			} finally {
				files.take(null);
				await keys.stop();
			}
		});
	});
	contribute(host, mcpPlugin.id("file-servers"), (part) => {
		const harnesses = part.registry(SessionHarness);
		const held = part.registry(HeldThings);
		part.contribute(ResourceTools, held);
		part.contribute(HarnessPlugins, part.registry(ResourceTools));
		part.onLive(async (ctx) => {
			let stop: (() => Promise<unknown>) | undefined;
			// Each harness the worker opens (a reload's new one): its locations followed, the earlier one's let go.
			const follow = async (open: OpenHarness | undefined) => {
				await stop?.();
				stop = undefined;
				files.attach(open);
				if (open === undefined) return files.sync({});
				const watch = await open.locations.watch(ctx);
				stop = () => watch.stop();
				files.sync(watch.value);
				watch.start(async (call) => {
					if (call.kind === "value") files.sync(call.value);
				});
			};
			const opened = await harnesses.watch(ctx);
			const holding = await held.watch(ctx);
			try {
				opened.start(async () => follow(harnesses.value));
				// A machine's Work given or taken back changes where programs may run.
				holding.start(async () => files.refresh());
				files.refresh();
				await follow(harnesses.value);
				await untilAborted(ctx);
			} finally {
				await opened.stop();
				await holding.stop();
				await stop?.();
				await files.close();
			}
		});
	});
});

/** `held`'s reference with Use, while it is live and grants it. */
function withUse(held: Held) {
	return withTicks(held.ref, "use");
}

/**
 * The held servers with Use, each with its part of the tool names: its name as a name part; of servers whose names give
 * the same part, the nearest (held last) keeps it, each other one gets a short hash of its id after it, longer while
 * that would be another server's part (one named `Fake_066d1e`), so no two servers share a namespace.
 */
function serversOf(things: readonly Held[]): Server[] {
	const using = things.flatMap((held) => {
		// Offered by the grant as published (`granted`), read through the reference while it has Use now.
		const use = held.granted.has("use") ? withUse(held) : undefined;
		// The alias names the tools; `""` follows the thing's name.
		return use === undefined ? [] : [{ held, use, plain: namePart(use.alias.value || held.ref.name.value) }];
	});
	const nearest = new Map(using.map(({ held, plain }) => [plain, held.thing] as const));
	const taken = new Set(nearest.keys());
	return using.map(({ held, use, plain }) => ({
		held,
		use,
		part: nearest.get(plain) === held.thing ? plain : hashedPart(plain, held.thing, taken),
	}));
}

/** `server`'s namespace marked pending while its tools are still coming: none listed yet, on its first connect. */
function pendingNamespace({ held, use, part }: Server): ToolNamespace[] {
	if (use.tools.value.length > 0 || !firstConnect(use.status.value)) return [];
	return [{ ...namespaceOf(part, held.ref.name.value, "", use.instructions.value), pending: true }];
}

/** The tools `server` lists, each a `ToolEntry` (those whose input schema is no object left out). */
function thingEntries(server: Server, allServers: readonly Server[]): ToolEntry[] {
	const { held, use, part } = server;
	const namespace = namespaceOf(part, held.ref.name.value, "", use.instructions.value);
	const schemas = use.inputSchemas.value;
	return use.tools.value.flatMap((tool) => {
		const schema = schemas[tool.name];
		return isObject(schema)
			? [
					{
						part,
						tool: tool.name,
						make: (name: string) => ({ ...mcpTool(server, allServers, tool, schema), name, namespace }),
					},
				]
			: [];
	});
}

/**
 * Tool `tool` of `server` as a tool behind code mode, but its name and namespace: its parameters the tool's input
 * schema, its call through the server's thing (checked again at the call), its answer the server's result.
 */
function mcpTool(
	serverEntry: Server,
	allServers: readonly Server[],
	tool: McpTool,
	schema: Record<string, unknown>,
): Omit<CodeModeTool, "name" | "namespace"> {
	const { held, use } = serverEntry;
	const server = held.ref.name.value;
	return {
		thing: held.thing,
		...toolShape(server, tool, schema, use.outputSchemas.value[tool.name]),
		execute: async (args, api, context) => {
			// Loading (a link down a moment, a reload) says nothing about access: the call waits until it settles; in
			// every other state but live the grant is only its last value: refused.
			if (held.ref.state.value.kind === "loading") await settled(held.ref.state, context);
			const live = held.ref.state.value.kind === "live" ? withUse(held) : undefined;
			if (live === undefined) throw forbidden(`mcp: the tools of MCP server "${server}" are no longer given here`);
			// A call the model emitted before the server listed other tools: refused once the tool is gone.
			if (live.inputSchemas.value[tool.name] === undefined) {
				throw forbidden(`mcp: MCP server "${server}" no longer lists the tool ${tool.name}`);
			}
			// Durable checked `args` against `parameters`, an object schema; its type can't follow a runtime schema.
			const called = await live.call({ tool: tool.name, arguments: args as Record<string, unknown> }, context);
			const resourceName = resolveHeldResourceNames(allServers).get(serverEntry) ?? (live.alias.value || server);
			return answerOf(resourceName, tool.name, called, {
				media: api.media,
				...(live.hasResources.value ? { readResourceTool: READ_MCP_RESOURCE_TOOL } : {}),
			});
		},
	};
}

/**
 * Deterministic resource server names for the full configured list of held MCP server things, regardless of whether an
 * earlier held link is currently `"loading"` or lacks resources.
 */
function resolveHeldResourceNames(servers: readonly Server[]): Map<Server, string> {
	const used = new Set<string>();
	const resolved = new Map<Server, string>();
	for (const server of servers) {
		const preferred = server.use.alias.value || server.held.ref.name.value;
		const name = fileResourceName(preferred, server.part, used);
		used.add(name);
		resolved.set(server, name);
	}
	return resolved;
}

/** Connected MCP servers (held things and `mcp.json` file servers at the conversation's location) exposing resources. */
async function resourceServersOf(
	servers: readonly Server[],
	files: FileServers,
	api: ToolExecutionApi,
	context: Context,
	targetServer?: string,
): Promise<McpResourceServer[]> {
	const heldNames = resolveHeldResourceNames(servers);
	const usedNames = new Set(heldNames.values());
	const location = await files.harness?.location(conversationKey(api.conversationId), context);
	const fileResolved =
		location === undefined
			? new Map<FileServerRun, { readonly name: string; readonly part: string }>()
			: resolveFileResourceNames(files.runsAt(location), new Set(servers.map(({ part }) => part)), usedNames);

	type Candidate =
		| { readonly kind: "held"; readonly server: Server; readonly displayName: string; readonly part: string }
		| { readonly kind: "file"; readonly run: FileServerRun; readonly displayName: string; readonly part: string };

	const candidates: Candidate[] = [
		...servers.map((server) => ({
			kind: "held" as const,
			server,
			displayName: heldNames.get(server) ?? server.part,
			part: server.part,
		})),
		...[...fileResolved.entries()].map(([run, { name: displayName, part }]) => ({
			kind: "file" as const,
			run,
			displayName,
			part,
		})),
	];

	let selected: readonly Candidate[];
	if (targetServer === undefined) {
		selected = candidates;
	} else {
		// Match exact `displayName` first before falling back to `part`, and only settle that single matched server.
		const matched =
			candidates.find((candidate) => candidate.displayName === targetServer) ??
			candidates.find((candidate) => candidate.part === targetServer);
		selected = matched === undefined ? [] : [matched];
	}

	const result: McpResourceServer[] = [];
	for (const candidate of selected) {
		if (candidate.kind === "held") {
			const { held } = candidate.server;
			const { displayName, part } = candidate;
			if (held.ref.state.value.kind === "loading") await settled(held.ref.state, context);
			const live = held.ref.state.value.kind === "live" ? withUse(held) : undefined;
			if (live === undefined || !live.hasResources.value) continue;
			result.push({
				name: displayName,
				part,
				listResources: async (cursor, all, ctx) => {
					const current = await requireLiveUse(held, displayName, ctx);
					return (await current.listResources(
						{ ...(cursor === undefined ? {} : { cursor }), ...(all ? { all: true } : {}) },
						ctx,
					)) as McpListResourcesResult;
				},
				readResource: async (uri, ctx) => {
					const current = await requireLiveUse(held, displayName, ctx);
					return (await current.readResource({ uri }, ctx)) as McpReadResourceResult;
				},
			});
		} else {
			const { run, displayName, part } = candidate;
			if (run.starting) await run.settled(context);
			if (location === undefined || !files.runsAt(location).includes(run) || !run.hasResources) continue;
			result.push({
				name: displayName,
				part,
				listResources: async (cursor, all, ctx) =>
					(await run.listResources(cursor, all, ctx)) as McpListResourcesResult,
				readResource: async (uri, ctx) => (await run.readResource(uri, ctx)) as McpReadResourceResult,
			});
		}
	}

	return result;
}

/** Resource server names reserved by held MCP server things. */
function reservedThingResourceNames(servers: readonly Server[]): Set<string> {
	return new Set(resolveHeldResourceNames(servers).values());
}

/** Re-checks live Use grant before forwarding a resource request to an MCP server thing. */
async function requireLiveUse(held: Held, server: string, context: Context) {
	if (held.ref.state.value.kind === "loading") await settled(held.ref.state, context);
	const live = held.ref.state.value.kind === "live" ? withUse(held) : undefined;
	if (live === undefined) throw forbidden(`mcp: the resources of MCP server "${server}" are no longer given here`);
	return live;
}

/** Waits until `state` leaves `loading`; rejects only with `context`'s abort reason. */
async function settled(state: Held["ref"]["state"], context: Context): Promise<void> {
	try {
		await until(state, (now) => now.kind !== "loading", context);
	} catch {
		context.abortSignal?.throwIfAborted();
	}
}
