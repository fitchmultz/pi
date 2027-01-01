// Session instruction sections and the direct fallback when no shared sources are wired.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type Context, BACKGROUND_CONTEXT as context, forbidden, ThingsList } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import {
	type ConversationKey,
	conversationId,
	conversationKey,
	type Location,
} from "@earendil-works/pi-roam/v1/harness";
import { ids, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { type ExecutionEnv, NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type { HeldThing, OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import type { AgentsFilesKind, AgentsFilesSwitches } from "../contract.ts";
import { AgentsLoads } from "../loads.ts";
import { projectContextSections } from "../project-context.ts";
import { Box } from "./box.ts";
import { harnessStandIn, type Locations, stillPending } from "./harness-stand-in.ts";

const ON: AgentsFilesSwitches = { serverGlobal: true, machineGlobal: true, workingFolder: true };
const MACHINE = ids.thing("this-device", Machine);
const MAIN = conversationId(ROOT_CONVERSATION);
const SUB = conversationKey(conversationId("7" as ConversationKey));

/** The test's folder: the home and the working folders are in it. */
let folder: string;
let home: string | undefined;
/** Reads of files, counted by the folder an environment works in. */
let reads: Map<string, number>;
/** Where each conversation works now. */
let locations: Record<ConversationKey, Location>;
/** Whether the machine gives no environment now (Work withdrawn), though the conversations still work there. */
let withdrawn: boolean;
/** Whether the machine is another one than the server's (its environments then have an id of their own). */
let remote: boolean;
let loads: AgentsLoads;
/** `locations` as the open harness has them: read at each use. */
const NOW = {
	get value() {
		return locations;
	},
};
/** The open harness, its conversations working at `locations`. */
let harnesses: Box<OpenHarness | undefined>;

beforeEach(async () => {
	folder = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-agents-loads-")));
	home = process.env.HOME;
	// The environment resolves `~` with Node's `homedir()`, which reads `HOME`.
	process.env.HOME = join(folder, "home");
	reads = new Map();
	locations = {};
	withdrawn = false;
	remote = false;
	loads = new AgentsLoads(counted(new NodeExecutionEnv({ cwd: "/" }), "server"));
	harnesses = new Box<OpenHarness | undefined>(harnessStandIn(NOW, envAt));
	loads.attach(harnesses);
});

afterEach(async () => {
	loads.close();
	if (home === undefined) delete process.env.HOME;
	else process.env.HOME = home;
	await rm(folder, { recursive: true, force: true });
});

/** `env`, its reads counted under `name`. */
function counted(env: ExecutionEnv, name: string): ExecutionEnv {
	const readTextFile = env.readTextFile.bind(env);
	return Object.assign(env, {
		readTextFile: async (path: string, ctx: Context) => {
			reads.set(name, (reads.get(name) ?? 0) + 1);
			return readTextFile(path, ctx);
		},
	});
}

/** The environment the machine gives at `location` now: a new one each time, as a request gets; none once withdrawn. */
async function envAt(location: Location): Promise<ExecutionEnv | undefined> {
	if (withdrawn) return undefined;
	const env = counted(new NodeExecutionEnv({ cwd: location.folder }), location.folder);
	return remote ? Object.assign(env, { id: "gpu-env" }) : env;
}

/** A working folder `name` below the test's folder with its AGENTS.md saying `text`; its location. */
async function workIn(name: string, text: string): Promise<Location> {
	await mkdir(join(folder, name), { recursive: true });
	await writeFile(join(folder, name, "AGENTS.md"), text);
	return { machine: MACHINE, folder: ids.folder(join(folder, name)) };
}

/** The files (tagged) for a request of `conversation`, joined, with the environment the harness gives it (none: none). */
async function request(conversation = MAIN): Promise<string> {
	const at = locations[conversationKey(conversation)];
	const env = at === undefined ? undefined : await envAt(at);
	return (await loads.files(conversation, env, ON, context)).map(({ tagged }) => tagged).join("\n\n");
}

/** The reads of the folder `location` names. */
const readsOf = (location: Location) => reads.get(location.folder) ?? 0;

describe("the direct AGENTS.md fallback", () => {
	it("reads again when no shared source is available", async () => {
		const work = await workIn("work", "Use npm.");
		locations = { [ROOT_CONVERSATION]: work };
		await loads.ready(context);
		assert.match(await request(), /Use npm\./);
		const before = readsOf(work);
		await writeFile(join(work.folder, "AGENTS.md"), "Use pnpm.");
		assert.match(await request(), /Use pnpm\./);
		assert.ok(readsOf(work) > before, "a request reads again without a watcher");
	});

	it("gives only the server's instructions without a work environment", async () => {
		const work = await workIn("work", "Use npm.");
		await workIn("home/.config/pi", "Global rules.");
		locations = { [ROOT_CONVERSATION]: work };
		await loads.ready(context);
		assert.match(await request(), /Use npm\./);
		withdrawn = true;
		const without = await request();
		assert.match(without, /Global rules\./);
		assert.doesNotMatch(without, /Use npm\./, "no environment: not the folder's file");
	});

	it("does not read through a refused call before its live reference hears the revocation", async () => {
		await workIn("home/.config/pi", "Global rules.");
		const live = new Box({ kind: "live" });
		const snapshot = new Box({ kind: "reading" });
		const runtime = {
			session: ids.session("refused-global"),
			host: {
				hold: (type: { readonly name: string }) =>
					type.name === ThingsList.name
						? { list: new Box({ rows: [] }), release: () => {} }
						: {
								state: live,
								snapshot,
								current: async () => {
									throw forbidden("source revoked");
								},
								release: () => {},
							},
			},
		} as unknown as NonNullable<Parameters<AgentsLoads["attach"]>[1]>;
		loads.attach(harnesses, runtime);
		assert.deepEqual(await loads.files(undefined, undefined, ON, context), []);
		assert.equal(live.value.kind, "live");
		assert.equal(reads.get("server"), undefined, "a denied result must not fall back to local reads");
	});
});

// #13494: the first request of a session went out without what its place gives.
describe("the AGENTS.md loads' readiness (#13494)", () => {
	it("waits for the harness registry", async () => {
		const work = await workIn("work", "Use npm.");
		locations = { [ROOT_CONVERSATION]: work };
		const early = new AgentsLoads(counted(new NodeExecutionEnv({ cwd: "/" }), "server"));
		try {
			const ready = early.ready(context);
			assert.ok(await stillPending(ready), "the registry waited for");
			early.attach(harnesses);
			await ready;
			assert.ok(early.keys.includes(join(work.folder, "AGENTS.md")), "the registry waited for");
		} finally {
			early.close();
		}
	});

	it("reads the files of the locations as they are now, before a sync hears of them", async () => {
		loads.sync();
		await loads.ready(context);
		assert.deepEqual(ownKeys(), [], "no location known yet");
		const work = await workIn("work", "Use npm.");
		locations = { [ROOT_CONVERSATION]: work };
		await loads.ready(context);
		assert.deepEqual(ownKeys(), [join(work.folder, "AGENTS.md")], "the current location's file");
	});

	it("opens nothing for a change heard late, once the locations changed again", async () => {
		const [old, work] = [await workIn("old", "Old rules."), await workIn("work", "Use npm.")];
		const now = new Box<Locations>({});
		const asked = new Set<string>();
		const env = async (location: Location) => {
			asked.add(location.folder);
			return envAt(location);
		};
		harnesses.set(harnessStandIn(now, env));
		// The worker's follower, told of each change a turn after it.
		const watch = await now.watch(context);
		const told = Promise.withResolvers<void>();
		let calls = 0;
		watch.start(async () => {
			loads.sync();
			if (++calls === 2) told.resolve();
		});
		now.set({ [ROOT_CONVERSATION]: old });
		now.set({ [ROOT_CONVERSATION]: work });
		await loads.ready(context);
		// A sync asks for a load's environment before it returns.
		await told.promise;
		assert.deepEqual([...asked], [work.folder], "the earlier location never opened");
		assert.deepEqual(ownKeys(), [join(work.folder, "AGENTS.md")]);
	});

	it("closes every load once no harness is open", async () => {
		const work = await workIn("work", "Use npm.");
		locations = { [ROOT_CONVERSATION]: work };
		loads.sync();
		await loads.ready(context);
		harnesses.set(undefined);
		loads.sync();
		assert.deepEqual(ownKeys(), []);
	});
});

/**
 * The AGENTS.md files thing the agents hold, every switch on: a stand-in (the sections read only its grant and its
 * switches' values), as a real reference needs a server.
 */
const NEAREST = {
	ref: {
		granted: new Set(["read"]),
		serverGlobal: { value: true },
		machineGlobal: { value: true },
		workingFolder: { value: true },
	},
} as unknown as HeldThing<typeof AgentsFilesKind>;

/** The sections the part gives now, rendered for a request of `conversation`: each shown one's text by its key. */
async function sectionsFor(
	conversation = MAIN,
	sections = projectContextSections(NEAREST, loads, loads.keys),
): Promise<ReadonlyMap<string, string>> {
	const at = locations[conversationKey(conversation)];
	const input = { conversationId: conversation, env: at === undefined ? undefined : await envAt(at) } as never;
	const shown = new Map<string, string>();
	for (const section of sections) {
		const text = await section.render(input, context);
		if (text !== undefined) shown.set(section.key, text);
	}
	return shown;
}

/** The file `path` (below the test's folder) as its section shows it, keyed by its full path. */
function fileSection(path: string, text: string): [string, string] {
	const full = join(folder, path);
	return [full, `<project_instructions path="${full}">\n${text}\n</project_instructions>`];
}

/** The keys the loads know of files in the test's folder (the walk up to `/` may find others above it). */
const ownKeys = () => loads.keys.filter((key) => key.includes(folder));

describe("the AGENTS.md sections over the loads", () => {
	it("give two conversations in different folders each only their own files", async () => {
		const main = await workIn("work/main", "Main rules.");
		const own = await workIn("work/sub", "Sub rules.");
		locations = { [ROOT_CONVERSATION]: main, [SUB]: own };
		loads.sync();
		await loads.ready(context);
		const [mains, subs] = [
			fileSection("work/main/AGENTS.md", "Main rules."),
			fileSection("work/sub/AGENTS.md", "Sub rules."),
		];
		assert.deepEqual(new Set(ownKeys()), new Set([mains[0], subs[0]]), "a section for each conversation's file");
		const forMain = await sectionsFor();
		const forSub = await sectionsFor(conversationId(SUB));
		assert.deepEqual([forMain.get(mains[0]), forMain.has(subs[0])], [mains[1], false], "the main conversation's own");
		assert.deepEqual([forSub.get(subs[0]), forSub.has(mains[0])], [subs[1], false], "the subagent's own");
	});

	it("drop the section of a file once it is removed from every location", async () => {
		await workIn("work", "Shared rules.");
		const main = await workIn("work/main", "Main rules.");
		const own = await workIn("work/sub", "Sub rules.");
		locations = { [ROOT_CONVERSATION]: main, [SUB]: own };
		loads.sync();
		await loads.ready(context);
		const shared = join(folder, "work/AGENTS.md");
		assert.ok(ownKeys().includes(shared));
		await rm(shared);
		await loads.ready(context);
		assert.ok(!ownKeys().includes(shared), "the file's section gone once no location has it");
		assert.ok(
			(await sectionsFor()).has(join(folder, "work/main/AGENTS.md")),
			"the main conversation's own file stays",
		);
	});

	it("key a file on another machine by the machine's name and its path", async () => {
		remote = true;
		await mkdir(join(folder, "home", ".config", "pi"), { recursive: true });
		await writeFile(join(folder, "home", ".config", "pi", "AGENTS.md"), "Global rules.");
		const work = await workIn("work", "Use npm.");
		// The agents hold the machine they work on, named by people "gpu"; its home has the server's path.
		const machine = { thing: MACHINE, implements: Machine.name, ref: { name: { value: "gpu" } } };
		loads.attachHolding({ value: { things: new Map([[Machine.name, [machine]]]) } } as never);
		locations = { [ROOT_CONVERSATION]: work };
		loads.sync();
		await loads.ready(context);
		const global = join(folder, "home", ".config", "pi", "AGENTS.md");
		assert.deepEqual(
			ownKeys(),
			[global, `gpu:${global}`, `gpu:${join(work.folder, "AGENTS.md")}`],
			"the server's file by its path, the machine's by its name and path",
		);
		const before = projectContextSections(NEAREST, loads, loads.keys);
		machine.ref.name.value = "renamed";
		const whileRenaming = await sectionsFor(MAIN, before);
		assert.equal(
			whileRenaming.get(`gpu:${join(work.folder, "AGENTS.md")}`),
			fileSection("work/AGENTS.md", "Use npm.")[1],
			"the first request still renders the file at its compiled key",
		);
		const sections = await sectionsFor();
		assert.equal(
			sections.get(`renamed:${join(work.folder, "AGENTS.md")}`),
			fileSection("work/AGENTS.md", "Use npm.")[1],
		);
		assert.ok(
			!sections.has(`gpu:${join(work.folder, "AGENTS.md")}`),
			"the first request after a rename uses the live name",
		);
	});
});
