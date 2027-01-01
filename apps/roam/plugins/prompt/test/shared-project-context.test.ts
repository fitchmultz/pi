// Shared Roam project instruction (`AGENTS.md`) reads across multiple real sessions on one server (`testServer` +
// `testHarness`, real `ThisDevice` environments and watchers, no browser). Pins: lazy startup (no eager server-global
// watch/read before a session opens), sibling sessions sharing one placed location share initial reads and watches
// (`O(1)` as sessions join), closing one holder keeps shared watches live while closing the last holder releases them,
// concurrent edits coalesce through a single-flight refresh (`maxConcurrent === 1`), rapid create-then-remove churn in
// a parent folder recovers without phantom keys or broken watches, distinct locations and Work-revoked/regranted
// sessions stay isolated while reusing warm shared sources, and global-only edits update all sessions with zero
// project reads (and vice versa).

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type Context, BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import {
	ids,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import {
	type ExecutionEnv,
	fauxAssistantMessage,
	NodeExecutionEnv,
	RemoteExecutionEnv,
} from "@earendil-works/pi-roam/v1/worker";
import { harnessBuiltIns } from "../../../test/support.ts";
import { BY } from "../../../test/things/kind-server.ts";
import { eventually } from "../../../test/until.ts";
import { tagged as formatTagged, NAMES } from "../project-context.ts";

/** Built-in worker plugins needed for real prompt + machine + mention sessions. */
const PROMPT = fileURLToPath(new URL("../", import.meta.url));
const ENVIRONMENTS = fileURLToPath(new URL("../../environments/", import.meta.url));
const MENTIONS = fileURLToPath(new URL("../../mentions/", import.meta.url));
const WORKER_PLUGINS = [PROMPT, ENVIRONMENTS, MENTIONS] as const;

const leaveOut = harnessBuiltIns("prompt", "mentions");
const INSTRUCTION_NAMES = new Set(NAMES);

/** Deterministic pause gate on `readTextFile` for one exact path, used to prove single-flight refresh. */
type ReadGate = {
	readonly path: string;
	readonly hit: PromiseWithResolvers<undefined>;
	readonly release: PromiseWithResolvers<undefined>;
	armed: boolean;
};

/** Prototype instrumentation covering both local (`NodeExecutionEnv`) and daemon (`RemoteExecutionEnv`) file ops. */
type EnvOpsTracker = {
	readonly readsOfFile: (filePath: string) => number;
	readonly readsUnderDir: (dirPath: string) => number;
	readonly watchCallsMatching: (dirPath: string) => number;
	readonly activeWatchesMatching: (dirPath: string) => number;
	readonly resetConcurrency: (filePath: string) => void;
	readonly inFlightOf: (filePath: string) => number;
	readonly maxConcurrentOf: (filePath: string) => number;
	readonly setGate: (gate: ReadGate | undefined) => void;
	readonly restore: () => void;
};

/** Resolves `raw` the same way `NodeExecutionEnv` does so path matching is exact across `~` and relative paths. */
function resolveEnvPath(cwd: string, raw: string): string {
	let normalized = raw;
	if (normalized === "~") {
		normalized = homedir();
	} else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
		normalized = join(homedir(), normalized.slice(2));
	}
	return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

/** Whether `candidate` equals `dir` or lies strictly inside `dir`. */
function isUnderOrEqual(candidate: string, dir: string): boolean {
	return candidate === dir || candidate.startsWith(`${dir}${sep}`);
}

/** Whether `candidate` is an instruction file target inside `dir` (excludes skills watches in the same folder). */
function isInstructionTargetUnder(candidate: string, dir: string): boolean {
	return INSTRUCTION_NAMES.has(basename(candidate)) && isUnderOrEqual(candidate, dir);
}

/** Wraps `readTextFile` and `watch` on both `NodeExecutionEnv.prototype` and `RemoteExecutionEnv.prototype`. */
function installEnvOpsTracker(): EnvOpsTracker {
	const fileReads = new Map<string, number>();
	const watchTargetsLog: (readonly string[])[] = [];
	const activeWatches = new Set<readonly string[]>();
	const inFlight = new Map<string, number>();
	const maxConcurrent = new Map<string, number>();
	let gate: ReadGate | undefined;

	const protos = [NodeExecutionEnv.prototype, RemoteExecutionEnv.prototype] as const;
	const originals = protos.map((proto) => ({
		proto,
		readTextFile: proto.readTextFile,
		watch: proto.watch,
	}));

	for (const { proto, readTextFile, watch } of originals) {
		proto.readTextFile = async function wrappedReadTextFile(this: ExecutionEnv, path: string, ctx: Context) {
			const resolved = resolveEnvPath(this.cwd, path);
			fileReads.set(resolved, (fileReads.get(resolved) ?? 0) + 1);
			const now = (inFlight.get(resolved) ?? 0) + 1;
			inFlight.set(resolved, now);
			maxConcurrent.set(resolved, Math.max(maxConcurrent.get(resolved) ?? 0, now));
			const activeGate = gate?.armed === true && gate.path === resolved ? gate : undefined;
			try {
				const result = await readTextFile.call(this, path, ctx);
				if (activeGate !== undefined) {
					activeGate.hit.resolve(undefined);
					await activeGate.release.promise;
				}
				return result;
			} finally {
				inFlight.set(resolved, Math.max(0, (inFlight.get(resolved) ?? 1) - 1));
			}
		};

		proto.watch = async function wrappedWatch(
			this: ExecutionEnv,
			targets: Parameters<ExecutionEnv["watch"]>[0],
			onChange: Parameters<ExecutionEnv["watch"]>[1],
			ctx: Context,
		) {
			const resolvedTargets = targets.map((target) => resolveEnvPath(this.cwd, target.path));
			watchTargetsLog.push(resolvedTargets);
			const started = await watch.call(this, targets, onChange, ctx);
			if (!started.ok) {
				return started;
			}
			activeWatches.add(resolvedTargets);
			const origStop = started.value.stop.bind(started.value);
			let stopped = false;
			return {
				ok: true,
				value: Object.assign(started.value, {
					stop: async (stopCtx: Context) => {
						if (!stopped) {
							stopped = true;
							activeWatches.delete(resolvedTargets);
						}
						await origStop(stopCtx);
					},
				}),
			};
		};
	}

	return {
		readsOfFile: (filePath) => fileReads.get(filePath) ?? 0,
		readsUnderDir: (dirPath) => {
			let total = 0;
			for (const [path, count] of fileReads) {
				if (isUnderOrEqual(path, dirPath)) {
					total += count;
				}
			}
			return total;
		},
		watchCallsMatching: (dirPath) =>
			watchTargetsLog.filter((targets) => targets.some((target) => isInstructionTargetUnder(target, dirPath)))
				.length,
		activeWatchesMatching: (dirPath) => {
			let count = 0;
			for (const targets of activeWatches) {
				if (targets.some((target) => isInstructionTargetUnder(target, dirPath))) {
					count++;
				}
			}
			return count;
		},
		resetConcurrency: (filePath) => {
			maxConcurrent.set(filePath, inFlight.get(filePath) ?? 0);
		},
		inFlightOf: (filePath) => inFlight.get(filePath) ?? 0,
		maxConcurrentOf: (filePath) => maxConcurrent.get(filePath) ?? 0,
		setGate: (next) => {
			gate = next;
		},
		restore: () => {
			for (const { proto, readTextFile, watch } of originals) {
				proto.readTextFile = readTextFile;
				proto.watch = watch;
			}
		},
	};
}

let server: TestServer;
let machine: MachineId;
let globalDir: string;
let globalAgents: string;
let workRoot: string;
let ops: EnvOpsTracker;
const activeHarnesses: TestHarness[] = [];
const teardownSteps: (() => Promise<void>)[] = [];

/** Formats the exact section body Roam delivers for an instruction file. */
function tagged(path: string, text: string): string {
	return formatTagged({ path, text });
}

/** Starts a real `testHarness` session on `server` working at `folder` on `ThisDevice`. */
async function startSession(folder: string): Promise<TestHarness> {
	const location: Location = { machine, folder: ids.folder(folder) };
	const harness = await testHarness(server, { plugins: WORKER_PLUGINS, location }, context);
	activeHarnesses.push(harness);
	return harness;
}

/** Closes `harness` and removes it from the per-case cleanup list. */
async function closeSession(harness: TestHarness): Promise<void> {
	const index = activeHarnesses.indexOf(harness);
	if (index !== -1) {
		activeHarnesses.splice(index, 1);
	}
	await harness.close(context);
}

/** Submits one prompt turn on `harness` and returns the delivered prompt sections map. */
async function askSections(harness: TestHarness, label: string): Promise<ReadonlyMap<string, string>> {
	harness.respond([fauxAssistantMessage("ok")]);
	assert.equal((await harness.ask(label, context)).status, "done");
	return harness.sections();
}

/** Waits until `harness` delivers sections matching `done` (each probe submits a fresh request). */
function waitForSections(
	harness: TestHarness,
	done: (sections: ReadonlyMap<string, string>) => boolean,
): Promise<ReadonlyMap<string, string>> {
	let tries = 0;
	return eventually(() => askSections(harness, `probe-${++tries}`), done);
}

/** Returns delivered section keys belonging to `globalDir` or `workRoot`, preserving prompt order. */
function ownDeliveredKeys(sections: ReadonlyMap<string, string>): readonly string[] {
	return [...sections.keys()].filter((key) => isUnderOrEqual(key, globalDir) || isUnderOrEqual(key, workRoot));
}

/** Creates a fresh working directory inside `workRoot` and writes `AGENTS.md` when `text` is provided. */
async function makeWorkDir(rel: string, text?: string): Promise<{ readonly dir: string; readonly agents: string }> {
	const dir = join(workRoot, rel);
	await mkdir(dir, { recursive: true });
	const agents = join(dir, "AGENTS.md");
	if (text !== undefined) {
		await writeFile(agents, text);
	}
	return { dir, agents };
}

before(async () => {
	const homeBefore = process.env.HOME;
	const userProfileBefore = process.env.USERPROFILE;
	const homeRoot = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-shared-prompt-home-")));
	teardownSteps.push(() => rm(homeRoot, { recursive: true, force: true }));
	globalDir = join(homeRoot, ".config", "pi");
	globalAgents = join(globalDir, "AGENTS.md");
	await mkdir(globalDir, { recursive: true });
	await writeFile(globalAgents, "Global shared v1.");
	// Point `homedir()` at `homeRoot` before `testServer` starts so server-global `~` and `ThisDevice` share one isolated dir.
	process.env.HOME = homeRoot;
	process.env.USERPROFILE = homeRoot;
	teardownSteps.push(async () => {
		if (homeBefore === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = homeBefore;
		}
		if (userProfileBefore === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = userProfileBefore;
		}
	});
	// Install before `testServer` starts so startup server-global watches and reads are captured too.
	ops = installEnvOpsTracker();
	teardownSteps.push(async () => {
		ops.restore();
	});
	server = await testServer(
		{ plugins: [TEST_MODEL_PROVIDER], leaveOut, bases: "installed", recording: "recorded" },
		context,
	);
	teardownSteps.push(() => server.close(context));
	assert.deepEqual(server.errors, [], "testServer starts without server facet errors");
	workRoot = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-shared-prompt-work-")));
	teardownSteps.push(() => rm(workRoot, { recursive: true, force: true }));
	const one = await server.host.get(OneThing, { kind: ThisDevice.name }, context);
	machine = ids.thing(await until(one.thing, (thing) => thing !== "", within("This device", context)), Machine);
	one.release();
});

after(async () => {
	for (const step of teardownSteps.splice(0).reverse()) {
		await step();
	}
});

afterEach(async () => {
	ops.setGate(undefined);
	const toClose = activeHarnesses.splice(0);
	await Promise.all(toClose.map((harness) => harness.close(context)));
});

await describe("shared Roam project instruction reads across sessions", async () => {
	await it("shares initial reads and watches across sibling sessions at one location and stays live after one closes", async () => {
		const { dir: sharedDir, agents: sharedAgents } = await makeWorkDir("shared-1/app", "Shared project v1.");

		// Lazy shared sources must not eagerly read or watch server-global before any session opens.
		assert.equal(ops.watchCallsMatching(globalDir), 0, "no eager server-global watch at server boot");
		assert.equal(ops.readsOfFile(globalAgents), 0, "no eager server-global read at server boot");

		const s1 = await startSession(sharedDir);
		const first = await askSections(s1, "s1-initial");
		assert.equal(first.get("project_context"), "Project-specific instructions and guidelines:");
		assert.deepEqual(ownDeliveredKeys(first), [globalAgents, sharedAgents], "s1 exact positive delivered keys");
		assert.equal(first.get(globalAgents), tagged(globalAgents, "Global shared v1."));
		assert.equal(first.get(sharedAgents), tagged(sharedAgents, "Shared project v1."));

		const workReadsAfter1 = ops.readsOfFile(sharedAgents);
		const workDirReadsAfter1 = ops.readsUnderDir(sharedDir);
		const globalReadsAfter1 = ops.readsOfFile(globalAgents);
		const workWatchesAfter1 = ops.watchCallsMatching(sharedDir);
		const globalWatchesAfter1 = ops.watchCallsMatching(globalDir);
		assert.equal(workReadsAfter1, 1, "first session reads project AGENTS.md once");
		assert.equal(globalReadsAfter1, 1, "first session reads server-global AGENTS.md once");
		assert.equal(workWatchesAfter1, 1, "first session opens one watch covering the project location");
		assert.equal(globalWatchesAfter1, 1, "first session opens one watch covering server-global");

		// Two more sibling sessions join the exact same placed location.
		const [s2, s3] = await Promise.all([startSession(sharedDir), startSession(sharedDir)]);
		const [sec1, sec2, sec3] = await Promise.all([
			askSections(s1, "s1-after-join"),
			askSections(s2, "s2-initial"),
			askSections(s3, "s3-initial"),
		]);
		for (const [label, sec] of [
			["s1", sec1],
			["s2", sec2],
			["s3", sec3],
		] as const) {
			assert.equal(sec.get("project_context"), "Project-specific instructions and guidelines:", `${label} heading`);
			assert.deepEqual(ownDeliveredKeys(sec), [globalAgents, sharedAgents], `${label} exact delivered keys`);
			assert.equal(sec.get(globalAgents), tagged(globalAgents, "Global shared v1."), `${label} global content`);
			assert.equal(sec.get(sharedAgents), tagged(sharedAgents, "Shared project v1."), `${label} project content`);
		}

		assert.equal(
			ops.readsOfFile(sharedAgents) - workReadsAfter1,
			0,
			"additional sibling sessions trigger zero extra project file reads",
		);
		assert.equal(
			ops.readsUnderDir(sharedDir) - workDirReadsAfter1,
			0,
			"additional sibling sessions trigger zero extra project directory probes",
		);
		assert.equal(
			ops.readsOfFile(globalAgents) - globalReadsAfter1,
			0,
			"additional sibling sessions trigger zero extra server-global reads",
		);
		assert.equal(
			ops.watchCallsMatching(sharedDir) - workWatchesAfter1,
			0,
			"additional sibling sessions open zero extra project watches",
		);
		assert.equal(
			ops.watchCallsMatching(globalDir) - globalWatchesAfter1,
			0,
			"additional sibling sessions open zero extra server-global watches",
		);

		// Closing the first holder leaves remaining sibling sessions with live shared watches and updates.
		await closeSession(s1);
		assert.equal(ops.activeWatchesMatching(sharedDir), 1, "project watch stays active after one holder closes");
		assert.equal(ops.activeWatchesMatching(globalDir), 1, "server-global watch stays active after one holder closes");
		const readsBeforeEdit = ops.readsOfFile(sharedAgents);
		await writeFile(sharedAgents, "Shared project v2.");
		const [after2, after3] = await Promise.all([
			waitForSections(s2, (sec) => sec.get(sharedAgents) === tagged(sharedAgents, "Shared project v2.")),
			waitForSections(s3, (sec) => sec.get(sharedAgents) === tagged(sharedAgents, "Shared project v2.")),
		]);
		assert.deepEqual(ownDeliveredKeys(after2), [globalAgents, sharedAgents]);
		assert.deepEqual(ownDeliveredKeys(after3), [globalAgents, sharedAgents]);
		assert.equal(
			ops.readsOfFile(sharedAgents) - readsBeforeEdit,
			1,
			"remaining sibling sessions share one project refresh read after an edit",
		);

		// Closing the last holders releases both the project and server-global shared watches.
		await Promise.all([closeSession(s2), closeSession(s3)]);
		await eventually(
			async () => ops.activeWatchesMatching(sharedDir) === 0 && ops.activeWatchesMatching(globalDir) === 0,
			(released) => released,
		);
		assert.equal(ops.activeWatchesMatching(sharedDir), 0, "project watch stops after last holder closes");
		assert.equal(ops.activeWatchesMatching(globalDir), 0, "server-global watch stops after last holder closes");
		assert.deepEqual([server.errors, s1.errors, s2.errors, s3.errors], [[], [], [], []]);
	});

	await it("coalesces concurrent changes through a single-flight refresh across multiple sessions", async () => {
		const { dir: sharedDir, agents: sharedAgents } = await makeWorkDir("single-flight/app", "Flight v1.");
		const [s1, s2, s3] = await Promise.all([
			startSession(sharedDir),
			startSession(sharedDir),
			startSession(sharedDir),
		]);
		await Promise.all([
			waitForSections(s1, (sec) => sec.get(sharedAgents) === tagged(sharedAgents, "Flight v1.")),
			waitForSections(s2, (sec) => sec.get(sharedAgents) === tagged(sharedAgents, "Flight v1.")),
			waitForSections(s3, (sec) => sec.get(sharedAgents) === tagged(sharedAgents, "Flight v1.")),
		]);

		const readsBeforeWave = ops.readsOfFile(sharedAgents);
		ops.resetConcurrency(sharedAgents);
		const gate: ReadGate = {
			path: sharedAgents,
			hit: Promise.withResolvers<undefined>(),
			release: Promise.withResolvers<undefined>(),
			armed: true,
		};
		ops.setGate(gate);

		await writeFile(sharedAgents, "Flight v2.");
		await gate.hit.promise;
		assert.equal(ops.inFlightOf(sharedAgents), 1, "one refresh read in flight");
		assert.equal(ops.maxConcurrentOf(sharedAgents), 1, "no overlapping refresh reads while gated");

		// Two more writes arrive while the first refresh read is still paused in flight.
		await writeFile(sharedAgents, "Flight v3.");
		await writeFile(sharedAgents, "Flight v4.");
		assert.equal(ops.maxConcurrentOf(sharedAgents), 1, "concurrent writes never overlap the active refresh read");

		gate.armed = false;
		ops.setGate(undefined);
		gate.release.resolve(undefined);

		const delivered = await Promise.all([
			waitForSections(s1, (sec) => sec.get(sharedAgents) === tagged(sharedAgents, "Flight v4.")),
			waitForSections(s2, (sec) => sec.get(sharedAgents) === tagged(sharedAgents, "Flight v4.")),
			waitForSections(s3, (sec) => sec.get(sharedAgents) === tagged(sharedAgents, "Flight v4.")),
		]);
		for (const sec of delivered) {
			assert.deepEqual(ownDeliveredKeys(sec), [globalAgents, sharedAgents]);
			assert.equal(sec.get(sharedAgents), tagged(sharedAgents, "Flight v4."));
		}
		assert.equal(ops.maxConcurrentOf(sharedAgents), 1, "single-flight refresh maintained through trailing reload");
		const waveReads = ops.readsOfFile(sharedAgents) - readsBeforeWave;
		assert.ok(
			waveReads <= 2,
			`expected single-flight wave to read at most 2 times across 3 sessions (gated v2 + coalesced trailing v4), saw ${waveReads}`,
		);
		assert.deepEqual([server.errors, s1.errors, s2.errors, s3.errors], [[], [], [], []]);
	});

	await it("recovers cleanly from rapid create-then-remove churn in a parent folder across sessions", async () => {
		const parentDir = join(workRoot, "rapid-churn");
		const parentAgents = join(parentDir, "AGENTS.md");
		const { dir: childDir, agents: childAgents } = await makeWorkDir("rapid-churn/sub", "Child rules steady.");

		const [s1, s2] = await Promise.all([startSession(childDir), startSession(childDir)]);
		for (const harness of [s1, s2]) {
			const sec = await askSections(harness, "before-churn");
			assert.deepEqual(ownDeliveredKeys(sec), [globalAgents, childAgents]);
		}

		// Rapid create-then-remove twice without waiting between mutations.
		await writeFile(parentAgents, "Flash 1.");
		await rm(parentAgents);
		await writeFile(parentAgents, "Flash 2.");
		await rm(parentAgents);

		// Create parent file and assert both sessions receive the exact positive key set (replayed `<system-update>` preserves earlier keys first).
		await writeFile(parentAgents, "Parent visible.");
		const withParent = await Promise.all([
			waitForSections(s1, (sec) => sec.get(parentAgents) === tagged(parentAgents, "Parent visible.")),
			waitForSections(s2, (sec) => sec.get(parentAgents) === tagged(parentAgents, "Parent visible.")),
		]);
		for (const sec of withParent) {
			assert.deepEqual([...ownDeliveredKeys(sec)].sort(), [globalAgents, parentAgents, childAgents].sort());
		}

		// Remove, immediately recreate, and remove again: both sessions must drop the parent key cleanly.
		await rm(parentAgents);
		await writeFile(parentAgents, "Transient.");
		await rm(parentAgents);
		const afterRemove = await Promise.all([
			waitForSections(s1, (sec) => !sec.has(parentAgents)),
			waitForSections(s2, (sec) => !sec.has(parentAgents)),
		]);
		for (const sec of afterRemove) {
			assert.deepEqual(ownDeliveredKeys(sec), [globalAgents, childAgents]);
			assert.equal(sec.get(childAgents), tagged(childAgents, "Child rules steady."));
		}

		// Recreate once more to confirm watches recovered and still detect future additions.
		await writeFile(parentAgents, "Parent recovered.");
		const recovered = await Promise.all([
			waitForSections(s1, (sec) => sec.get(parentAgents) === tagged(parentAgents, "Parent recovered.")),
			waitForSections(s2, (sec) => sec.get(parentAgents) === tagged(parentAgents, "Parent recovered.")),
		]);
		for (const sec of recovered) {
			assert.deepEqual([...ownDeliveredKeys(sec)].sort(), [globalAgents, parentAgents, childAgents].sort());
			assert.equal(sec.get(childAgents), tagged(childAgents, "Child rules steady."));
		}
		assert.deepEqual([server.errors, s1.errors, s2.errors], [[], [], []]);
	});

	await it("isolates distinct locations and Work-denied sessions, and propagates global-only edits with zero project reads", async () => {
		const { dir: dirA, agents: agentsA } = await makeWorkDir("scope-a", "Project A v1.");
		const { dir: dirB, agents: agentsB } = await makeWorkDir("scope-b", "Project B v1.");
		await writeFile(globalAgents, "Global scope v1.");

		const [a1, a2, b1, denied] = await Promise.all([
			startSession(dirA),
			startSession(dirA),
			startSession(dirB),
			startSession(dirA),
		]);

		// Confirm all four sessions start authorized, sharing Project A across `a1`, `a2`, and `denied`.
		const [startA1, startA2, startB1, startDenied] = await Promise.all([
			askSections(a1, "a1-start"),
			askSections(a2, "a2-start"),
			askSections(b1, "b1-start"),
			askSections(denied, "denied-start"),
		]);
		assert.deepEqual(ownDeliveredKeys(startA1), [globalAgents, agentsA]);
		assert.deepEqual(ownDeliveredKeys(startA2), [globalAgents, agentsA]);
		assert.deepEqual(ownDeliveredKeys(startB1), [globalAgents, agentsB]);
		assert.deepEqual(ownDeliveredKeys(startDenied), [globalAgents, agentsA]);
		assert.equal(ops.readsOfFile(agentsA), 1, "three authorized A sessions share one initial read");
		assert.equal(ops.watchCallsMatching(dirA), 1, "three authorized A sessions share one project A watch");

		// Revoke Work on This device for `denied`'s agent party only; siblings `a1` and `a2` keep Work.
		const store = await thingsStore(server.host, context);
		await store.setRole(
			{
				workspace: store.pi,
				thing: machine,
				party: { kind: "agent", session: denied.session },
				role: "none",
				source: { kind: "manual" },
				by: BY,
			},
			context,
		);

		const initDenied = await waitForSections(
			denied,
			(sec) => sec.get(globalAgents) === tagged(globalAgents, "Global scope v1.") && !sec.has(agentsA),
		);
		assert.deepEqual(ownDeliveredKeys(initDenied), [globalAgents], "Work-denied session receives server-global only");

		// Unrelated location B edit updates B without reading project A or changing A's prompt.
		const dirAReadsBeforeB = ops.readsUnderDir(dirA);
		await writeFile(agentsB, "Project B v2.");
		await waitForSections(b1, (sec) => sec.get(agentsB) === tagged(agentsB, "Project B v2."));
		const checkA1 = await askSections(a1, "a1-after-b-edit");
		assert.deepEqual(ownDeliveredKeys(checkA1), [globalAgents, agentsA]);
		assert.equal(checkA1.get(agentsA), tagged(agentsA, "Project A v1."));
		assert.equal(ops.readsUnderDir(dirA) - dirAReadsBeforeB, 0, "unrelated sibling edit triggers zero reads in A");

		// Global-only edit updates every session (A, B, and Work-denied) once, with zero project reads.
		const dirAReadsBeforeGlobal = ops.readsUnderDir(dirA);
		const dirBReadsBeforeGlobal = ops.readsUnderDir(dirB);
		const globalReadsBeforeGlobal = ops.readsOfFile(globalAgents);
		await writeFile(globalAgents, "Global scope v2.");
		const afterGlobal = await Promise.all([
			waitForSections(a1, (sec) => sec.get(globalAgents) === tagged(globalAgents, "Global scope v2.")),
			waitForSections(a2, (sec) => sec.get(globalAgents) === tagged(globalAgents, "Global scope v2.")),
			waitForSections(b1, (sec) => sec.get(globalAgents) === tagged(globalAgents, "Global scope v2.")),
			waitForSections(denied, (sec) => sec.get(globalAgents) === tagged(globalAgents, "Global scope v2.")),
		]);
		assert.deepEqual(ownDeliveredKeys(afterGlobal[0]), [globalAgents, agentsA]);
		assert.deepEqual(ownDeliveredKeys(afterGlobal[1]), [globalAgents, agentsA]);
		assert.deepEqual(ownDeliveredKeys(afterGlobal[2]), [globalAgents, agentsB]);
		assert.deepEqual(ownDeliveredKeys(afterGlobal[3]), [globalAgents], "Work-denied session stays global-only");
		assert.equal(
			ops.readsOfFile(globalAgents) - globalReadsBeforeGlobal,
			1,
			"server-global edit read once for all four sessions",
		);
		assert.equal(
			ops.readsUnderDir(dirA) - dirAReadsBeforeGlobal,
			0,
			"server-global edit triggers zero reads in project A",
		);
		assert.equal(
			ops.readsUnderDir(dirB) - dirBReadsBeforeGlobal,
			0,
			"server-global edit triggers zero reads in project B",
		);

		// Project A edit updates authorized A siblings with one shared read, never reaches denied or B, and never reads global.
		const readsABeforeAEdit = ops.readsOfFile(agentsA);
		const dirBReadsBeforeAEdit = ops.readsUnderDir(dirB);
		const globalReadsBeforeAEdit = ops.readsUnderDir(globalDir);
		await writeFile(agentsA, "Project A v2.");
		await Promise.all([
			waitForSections(a1, (sec) => sec.get(agentsA) === tagged(agentsA, "Project A v2.")),
			waitForSections(a2, (sec) => sec.get(agentsA) === tagged(agentsA, "Project A v2.")),
		]);
		const deniedAfterAEdit = await askSections(denied, "denied-after-a-edit");
		const bAfterAEdit = await askSections(b1, "b-after-a-edit");
		assert.deepEqual(
			ownDeliveredKeys(deniedAfterAEdit),
			[globalAgents],
			"denied still has no project A instructions",
		);
		assert.deepEqual(ownDeliveredKeys(bAfterAEdit), [globalAgents, agentsB]);
		assert.equal(bAfterAEdit.get(agentsB), tagged(agentsB, "Project B v2."));
		assert.equal(
			ops.readsOfFile(agentsA) - readsABeforeAEdit,
			1,
			"project A edit read once across both authorized A sessions",
		);
		assert.equal(ops.readsUnderDir(dirB) - dirBReadsBeforeAEdit, 0, "project A edit triggers zero reads in B");
		assert.equal(
			ops.readsUnderDir(globalDir) - globalReadsBeforeAEdit,
			0,
			"project A edit triggers zero server-global reads",
		);

		// Regrant Work on This device for `denied`: active peers `a1` and `a2` kept the shared Project A source warm,
		// so `denied` regains the latest Project A instructions with zero additional reads or watches in `dirA`.
		const readsABeforeRegrant = ops.readsUnderDir(dirA);
		const watchesABeforeRegrant = ops.watchCallsMatching(dirA);
		await store.unsetRole(
			{ workspace: store.pi, thing: machine, party: { kind: "agent", session: denied.session } },
			context,
		);
		const regranted = await waitForSections(denied, (sec) => sec.get(agentsA) === tagged(agentsA, "Project A v2."));
		assert.deepEqual(
			[...ownDeliveredKeys(regranted)].sort(),
			[globalAgents, agentsA].sort(),
			"regranted session delivers server-global and latest project A instructions",
		);
		assert.equal(regranted.get(globalAgents), tagged(globalAgents, "Global scope v2."));
		assert.equal(
			ops.readsUnderDir(dirA) - readsABeforeRegrant,
			0,
			"regrant reuses warm shared Project A source with zero rereads",
		);
		assert.equal(
			ops.watchCallsMatching(dirA) - watchesABeforeRegrant,
			0,
			"regrant reuses warm shared Project A watch without opening another",
		);
		assert.deepEqual([server.errors, a1.errors, a2.errors, b1.errors, denied.errors], [[], [], [], [], []]);
	});
});
