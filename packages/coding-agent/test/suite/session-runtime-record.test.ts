import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../src/core/agent-session-runtime.ts";
import { clearExtensionCache } from "../../src/core/extensions/loader.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { RUNTIME_RECORD_ENTRY, type RuntimeRecordData } from "../../src/core/runtime-record.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { type CustomEntry, type SessionEntry, SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { resolveWorkingSession } from "../../src/core/working-session.ts";
import type { ExtensionAPI } from "../../src/index.ts";
import { createHarness, getMessageText } from "./harness.ts";

/** Custom entry type the test extension appends in its `session_start` handler. */
const PROBE_ENTRY = "probe";

function sha256(content: string | Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

function runtimeRecords(entries: SessionEntry[]): CustomEntry<RuntimeRecordData>[] {
	return entries.filter(
		(entry): entry is CustomEntry<RuntimeRecordData> =>
			entry.type === "custom" && entry.customType === RUNTIME_RECORD_ENTRY,
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function requireDefined<T>(value: T | undefined, label: string): T {
	if (value === undefined) {
		throw new Error(`expected ${label}`);
	}
	return value;
}

type JournalEntryRecord = { type: string; [key: string]: unknown };

/** Runtime records and the probe entries of `session_start` handlers, in journal order, as `type:reason`. */
function startTrail(entries: ReadonlyArray<SessionEntry | JournalEntryRecord>): string[] {
	return entries.flatMap((entry) => {
		if (entry.type !== "custom") {
			return [];
		}
		if (entry.customType === RUNTIME_RECORD_ENTRY) {
			if (!isRecord(entry.data) || typeof entry.data.trigger !== "string") {
				throw new Error("expected runtime record trigger");
			}
			return [`record:${entry.data.trigger}`];
		}
		if (entry.customType === PROBE_ENTRY) {
			if (typeof entry.data !== "string") {
				throw new Error("expected probe entry string");
			}
			return [`probe:${entry.data}`];
		}
		return [];
	});
}

function readJournal(file: string): JournalEntryRecord[] {
	const entries: JournalEntryRecord[] = [];
	for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
		const parsed: unknown = JSON.parse(line);
		if (!isRecord(parsed) || typeof parsed.type !== "string") {
			throw new Error(`malformed journal record: ${line}`);
		}
		if (parsed.type === "session") {
			continue;
		}
		entries.push({ ...parsed, type: parsed.type });
	}
	return entries;
}

describe("pi.runtime session record", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
		clearExtensionCache();
	});

	/**
	 * A runtime with file-backed sessions and the real resource loader. Its extension appends a probe entry
	 * in `session_start` unless `probe` is `"off"`.
	 */
	async function createRuntimeForTest(probe: "on" | "off" = "on", onSessionStart?: (reason: string) => void) {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-runtime-record-")));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		const sessionDir = join(root, "sessions");
		mkdirSync(agentDir);
		mkdirSync(cwd);

		const faux = registerFauxProvider();
		faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd: runtimeCwd,
			sessionManager,
			sessionStartEvent,
		}) => {
			const services = await createAgentSessionServices({
				cwd: runtimeCwd,
				agentDir,
				resourceLoaderOptions: {
					extensionFactories: [
						(pi: ExtensionAPI) => {
							const model = faux.getModel();
							pi.registerProvider(model.provider, {
								baseUrl: model.baseUrl,
								apiKey: "faux-key",
								api: faux.api,
								models: faux.models.map(
									({ id, name, api, reasoning, input, cost, contextWindow, maxTokens }) => ({
										id,
										name,
										api,
										reasoning,
										input,
										cost,
										contextWindow,
										maxTokens,
									}),
								),
							});
							pi.on("session_start", (event) => onSessionStart?.(event.reason));
							if (probe === "on") {
								pi.on("session_start", (event) => pi.appendEntry(PROBE_ENTRY, event.reason));
							}
						},
					],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const start = async (runtimeCwd = cwd) => {
			const runtime = await createAgentSessionRuntime(createRuntime, {
				cwd: runtimeCwd,
				agentDir,
				sessionManager: SessionManager.create(runtimeCwd, sessionDir),
			});
			cleanups.push(() => runtime.dispose());
			return runtime;
		};
		cleanups.push(() => {
			faux.unregister();
			rmSync(root, { recursive: true, force: true });
		});
		return { start, faux, agentDir, cwd, sessionDir, root };
	}

	/** A git package with one extension, enabled in the user settings, and a loose extension in the agent directory. */
	function installSources(root: string, agentDir: string) {
		const packageDir = join(root, "fixture-package");
		mkdirSync(packageDir);
		writeFileSync(
			join(packageDir, "package.json"),
			JSON.stringify({ name: "fixture-package", version: "1.2.3", pi: { extensions: ["./extension.ts"] } }),
		);
		writeFileSync(join(packageDir, "extension.ts"), "export default function () {}\n");
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
				cwd: packageDir,
				encoding: "utf8",
			}).trim();
		git("init", "--quiet");
		git("add", ".");
		git("commit", "--quiet", "-m", "fixture");
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [packageDir] }));

		const looseExtension = join(agentDir, "extensions", "loose.ts");
		mkdirSync(join(agentDir, "extensions"));
		writeFileSync(looseExtension, "export default function () {}\n// loose\n");
		return { packageDir, looseExtension, git };
	}

	it("writes one record ahead of the handlers' entries at startup, new, resume, fork and reload", async () => {
		const { start } = await createRuntimeForTest();
		const runtime = await start();
		// Reload starts the session again only for a bound host, which any binding makes.
		const bind = () => runtime.session.bindExtensions({ shutdownHandler: () => undefined });

		await bind();
		await runtime.session.prompt("hello");
		const firstFile = requireDefined(runtime.session.sessionFile, "first session file");
		expect(readJournal(firstFile).map((entry) => (entry.type === "custom" ? entry.customType : entry.type))).toEqual(
			expect.arrayContaining([RUNTIME_RECORD_ENTRY, PROBE_ENTRY, "message"]),
		);
		expect(startTrail(readJournal(firstFile))).toEqual(["record:startup", "probe:startup"]);

		await runtime.newSession();
		await bind();
		expect(startTrail(runtime.session.sessionManager.getEntries())).toEqual(["record:new", "probe:new"]);

		await runtime.switchSession(firstFile);
		await bind();
		expect(startTrail(readJournal(firstFile))).toEqual([
			"record:startup",
			"probe:startup",
			"record:resume",
			"probe:resume",
		]);

		// A fork before the first message carries the entries ahead of it, including the source's record.
		await runtime.fork(runtime.session.getUserMessagesForForking()[0].entryId);
		await bind();
		expect(runtime.session.sessionFile).not.toBe(firstFile);
		expect(startTrail(runtime.session.sessionManager.getEntries())).toEqual([
			"record:startup",
			"probe:startup",
			"record:fork",
			"probe:fork",
		]);

		await runtime.session.reload();
		expect(startTrail(runtime.session.sessionManager.getEntries()).slice(-2)).toEqual([
			"record:reload",
			"probe:reload",
		]);
	});

	it("writes no record for a session without a journal", async () => {
		const starts: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (event) => {
						starts.push(event.reason);
					});
				},
			],
		});
		cleanups.push(() => harness.cleanup());

		await harness.session.bindExtensions({ shutdownHandler: () => undefined });
		await harness.session.reload();

		// Both starts happened, and neither left a record.
		expect(starts).toEqual(["startup", "reload"]);
		expect(runtimeRecords(harness.sessionManager.getEntries())).toEqual([]);
	});

	it("creates no file for a new session that ends without a message", async () => {
		const { start, sessionDir } = await createRuntimeForTest();
		const runtime = await start();

		await runtime.session.bindExtensions({});
		// The record exists, so only the journal's deferral keeps the session off disk.
		expect(startTrail(runtime.session.sessionManager.getEntries())).toEqual(["record:startup", "probe:startup"]);
		await runtime.dispose();

		expect(existsSync(sessionDir) ? readdirSync(sessionDir) : []).toEqual([]);
	});

	it("leaves a session's picker entry and position unchanged when it is resumed without activity", async () => {
		const { start, cwd, sessionDir } = await createRuntimeForTest();
		const saved = (name: string, timestamp: number) => {
			const manager = SessionManager.create(cwd, sessionDir);
			manager.appendMessage({ role: "user", content: [{ type: "text", text: `${name} question` }], timestamp });
			manager.appendMessage({ ...fauxAssistantMessage(`${name} answer`), timestamp: timestamp + 1 });
			manager.appendSessionInfo(name);
			return requireDefined(manager.getSessionFile(), "saved session file");
		};
		const older = saved("older", Date.now() - 120_000);
		const newer = saved("newer", Date.now() - 60_000);
		const picker = async () =>
			(await SessionManager.list(cwd, sessionDir)).map(({ path, modified, messageCount, firstMessage, name }) => ({
				path,
				modified: modified.getTime(),
				messageCount,
				firstMessage,
				name,
			}));
		const before = await picker();
		expect(before.map((info) => info.path)).toEqual([newer, older]);

		const runtime = await start();
		await runtime.session.bindExtensions({});
		await runtime.switchSession(older);
		await runtime.session.bindExtensions({});
		await runtime.dispose();

		// The resume did write its record at once.
		expect(startTrail(readJournal(older))).toEqual(["record:resume", "probe:resume"]);
		expect(await picker()).toEqual(before);
	});

	it("holds a restored working session's record until its first run", async () => {
		const { start } = await createRuntimeForTest("off");
		const runtime = await start();
		await runtime.session.bindExtensions({});
		await runtime.session.prompt("before the save");
		const hold = await runtime.session.acquireWorkingSession();
		await hold.release();
		const file = requireDefined(hold.state.sessionFile, "working session file");
		const saved = readFileSync(file, "utf8");
		const entryCount = readJournal(file).length;

		const { session } = await createAgentSession({
			workingSession: hold.state,
			modelRuntime: runtime.services.modelRuntime,
			resourceLoader: runtime.services.resourceLoader,
		});
		cleanups.push(() => session.dispose());
		await session.bindExtensions({});

		// A managed restart that rolls back, or a restore that is tried again, must find the journal it saved.
		expect(readFileSync(file, "utf8")).toBe(saved);
		expect(() => resolveWorkingSession(hold.state)).not.toThrow();

		await session.prompt("after the restore");
		const added = readJournal(file).slice(entryCount);
		expect(added.map((entry) => (entry.type === "custom" ? entry.data : entry.type))).toEqual([
			expect.objectContaining({ trigger: "startup", process: { pid: process.pid, mode: "print" } }),
			"message",
			"message",
		]);
	});

	it("records trigger restart on a managed restart handoff while emitting session_start startup and holding until first run", async () => {
		const observedStartReasons: string[] = [];
		const { start } = await createRuntimeForTest("off", (reason) => observedStartReasons.push(reason));
		const runtime = await start();
		await runtime.session.bindExtensions({});
		await runtime.session.prompt("before restart");
		const hold = await runtime.session.acquireWorkingSession();
		await hold.release();
		const file = requireDefined(hold.state.sessionFile, "working session file");
		const saved = readFileSync(file, "utf8");
		const entryCount = readJournal(file).length;
		observedStartReasons.length = 0;

		const { session } = await createAgentSession({
			workingSession: hold.state,
			runtimeTrigger: "restart",
			modelRuntime: runtime.services.modelRuntime,
			resourceLoader: runtime.services.resourceLoader,
		});
		cleanups.push(() => session.dispose());
		await session.bindExtensions({
			mode: "tui",
			managedHost: { owner: { pid: 5150 }, ready: Promise.resolve(true) },
		});

		expect(observedStartReasons).toEqual(["startup"]);
		expect(readFileSync(file, "utf8")).toBe(saved);
		expect(() => resolveWorkingSession(hold.state)).not.toThrow();

		await session.prompt("after restart");
		const added = readJournal(file).slice(entryCount);
		expect(added.map((entry) => (entry.type === "custom" ? entry.data : entry.type))).toEqual([
			expect.objectContaining({
				trigger: "restart",
				process: { pid: process.pid, mode: "tui", launcherPid: 5150 },
			}),
			"message",
			"message",
		]);
	});

	it("never sends a record to the provider", async () => {
		const { start, faux, agentDir } = await createRuntimeForTest();
		const contextFile = "Unique context file text.\n";
		writeFileSync(join(agentDir, "AGENTS.md"), contextFile);
		const requests: string[] = [];
		const answer = (text: string) => (context: unknown) => {
			requests.push(JSON.stringify(context));
			return fauxAssistantMessage(text);
		};
		faux.setResponses([answer("one"), answer("two")]);
		const runtime = await start();

		await runtime.session.bindExtensions({});
		await runtime.session.prompt("first");
		await runtime.switchSession(requireDefined(runtime.session.sessionFile, "session file"));
		await runtime.session.bindExtensions({});
		await runtime.session.prompt("second");

		const records = runtimeRecords(runtime.session.sessionManager.getEntries());
		expect(records.map((record) => record.data?.trigger)).toEqual(["startup", "resume"]);
		expect(records[0].data?.contextFiles).toEqual([
			{ path: join(agentDir, "AGENTS.md"), bytes: contextFile.length, sha256: sha256(contextFile) },
		]);
		expect(requests).toHaveLength(2);
		for (const request of requests) {
			// The context file's text is in the prompt; its hash exists only in the record.
			expect(request).toContain("Unique context file text.");
			expect(request).not.toContain(sha256(contextFile));
			expect(request).not.toContain(RUNTIME_RECORD_ENTRY);
			expect(request).not.toContain("contextFiles");
		}
		// The record between the two turns adds nothing: the second request extends the first by one turn.
		const messages: unknown[][] = requests.map((request) => {
			const parsed: unknown = JSON.parse(request);
			if (!isRecord(parsed) || !Array.isArray(parsed.messages)) {
				throw new Error("expected request messages array");
			}
			const list: unknown[] = parsed.messages;
			return list;
		});
		expect(messages[1].slice(0, messages[0].length)).toEqual(messages[0]);
		expect(messages[1]).toHaveLength(messages[0].length + 2);
	});

	it("describes the process, the loaded package, the loose extension and the context files", async () => {
		const { start, agentDir, cwd, root } = await createRuntimeForTest();
		const { packageDir, looseExtension, git } = installSources(root, agentDir);

		// A non-ASCII character makes the byte length differ from the character count.
		const userContext = "User context: café\n";
		const projectContext = "Project context\n";
		writeFileSync(join(agentDir, "AGENTS.md"), userContext);
		writeFileSync(join(cwd, "AGENTS.md"), projectContext);

		const runtime = await start();
		await runtime.session.bindExtensions({
			mode: "rpc",
			managedHost: { owner: { pid: 4242 }, ready: Promise.resolve(true) },
		});

		const [record, ...others] = runtimeRecords(runtime.session.sessionManager.getEntries());
		expect(others).toEqual([]);
		const data = requireDefined(record.data, "runtime record data");
		expect(data.version).toBe(1);
		expect(data.trigger).toBe("startup");
		expect(data.process).toEqual({ pid: process.pid, mode: "rpc", launcherPid: 4242 });
		expect(data.build.package.name).toBe("@earendil-works/pi-coding-agent");
		expect(data.build.runtime.node).toBe(process.versions.node);
		expect(data.packages).toEqual([
			{ source: packageDir, scope: "user", path: packageDir, version: "1.2.3", commit: git("rev-parse", "HEAD") },
		]);
		expect(data.extensions).toEqual([
			{
				path: looseExtension,
				source: "auto",
				scope: "user",
				sha256: sha256(readFileSync(looseExtension)),
			},
			{ path: "<inline:1>", source: "inline", scope: "temporary" },
		]);
		expect(data.contextFiles).toEqual([
			{ path: join(agentDir, "AGENTS.md"), bytes: Buffer.byteLength(userContext), sha256: sha256(userContext) },
			{ path: join(cwd, "AGENTS.md"), bytes: Buffer.byteLength(projectContext), sha256: sha256(projectContext) },
		]);
		expect(existsSync(requireDefined(runtime.session.sessionFile, "session file"))).toBe(false);
	});

	it("recognizes package metadata from SDK loaders that supply only baseDir (PIF-450)", async () => {
		const { start, agentDir, root } = await createRuntimeForTest();
		const { packageDir, git } = installSources(root, agentDir);
		const runtime = await start();
		const path = join(packageDir, "extension.ts");
		const extension = requireDefined(
			runtime.services.resourceLoader.getExtensions().extensions.find((ext) => ext.path === path),
			"fixture package extension",
		);
		extension.sourceInfo = { path, source: packageDir, scope: "user", origin: "package", baseDir: packageDir };
		await runtime.session.bindExtensions({});

		const [record] = runtimeRecords(runtime.session.sessionManager.getEntries());
		expect(record.data?.packages).toEqual([
			{ source: packageDir, scope: "user", path: packageDir, version: "1.2.3", commit: git("rev-parse", "HEAD") },
		]);
		expect(record.data?.extensions.map((entry) => entry.path)).not.toContain(path);
	});

	it("records a file listed in packages as an extension with its imported hash (PIF-450)", async () => {
		const { start, agentDir } = await createRuntimeForTest();
		const source = "./standalone.ts";
		const path = join(agentDir, source);
		const code = "export default function () {}";
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [source] }));
		writeFileSync(path, code);
		const runtime = await start();
		writeFileSync(path, `${code}\n// edited after import`);
		await runtime.session.bindExtensions({});

		const [record] = runtimeRecords(runtime.session.sessionManager.getEntries());
		expect(record.data?.packages).toEqual([]);
		expect(record.data?.extensions).toContainEqual({ path, source, scope: "user", sha256: sha256(code) });
	});

	it("reports loaded sources that changed on disk, and records what was loaded, until a reload imports them again", async () => {
		const { start, agentDir, root } = await createRuntimeForTest();
		const { packageDir, looseExtension, git } = installSources(root, agentDir);
		const runtime = await start();
		// Reload starts the session again only for a bound host, which any binding makes.
		const bind = () => runtime.session.bindExtensions({ shutdownHandler: () => undefined });
		await bind();
		const loaded = {
			package: { version: "1.2.3", commit: git("rev-parse", "HEAD") },
			extension: { sha256: sha256(readFileSync(looseExtension)) },
		};
		const gitTrace = join(root, "stale-check-git.trace");
		vi.stubEnv("GIT_TRACE2_EVENT", gitTrace);
		try {
			expect(await runtime.session.getStaleSources()).toEqual([]);
			expect(existsSync(gitTrace)).toBe(false); // The import populated the same cache the stale check reads.
		} finally {
			vi.unstubAllEnvs();
		}

		writeFileSync(
			join(packageDir, "package.json"),
			JSON.stringify({ name: "fixture-package", version: "1.2.4", pi: { extensions: ["./extension.ts"] } }),
		);
		git("commit", "--quiet", "-am", "update");
		writeFileSync(looseExtension, "export default function () {}\n// edited\n");
		const current = {
			package: { version: "1.2.4", commit: git("rev-parse", "HEAD") },
			extension: { sha256: sha256(readFileSync(looseExtension)) },
		};
		const staleSources = async () =>
			(await runtime.session.getStaleSources()).sort((a, b) => a.kind.localeCompare(b.kind));
		const expectStaleSources = async () => {
			const actual = await staleSources();
			expect(actual).toHaveLength(2);
			expect(actual[0]).toEqual({
				kind: "extension",
				path: looseExtension,
				source: "auto",
				scope: "user",
				loaded: loaded.extension,
				current: current.extension,
			});
			const pkg = actual[1];
			expect(pkg.loaded.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(pkg.current.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(pkg).toEqual({
				kind: "package",
				path: packageDir,
				source: packageDir,
				scope: "user",
				loaded: { ...loaded.package, sha256: pkg.loaded.sha256 },
				current: { ...current.package, sha256: pkg.current.sha256 },
			});
		};
		const recorded = () => {
			const data = requireDefined(
				requireDefined(runtimeRecords(runtime.session.sessionManager.getEntries()).at(-1), "runtime record").data,
				"runtime record data",
			);
			return { package: data.packages[0], extension: data.extensions[0] };
		};
		await expectStaleSources();

		// A new session in the same process runs the code that is already imported.
		await runtime.newSession();
		await bind();
		await expectStaleSources();
		expect(recorded()).toEqual({
			package: { source: packageDir, scope: "user", path: packageDir, ...loaded.package },
			extension: { path: looseExtension, source: "auto", scope: "user", ...loaded.extension },
		});

		await runtime.session.reload();
		expect(await staleSources()).toEqual([]);
		expect(recorded()).toEqual({
			package: { source: packageDir, scope: "user", path: packageDir, ...current.package },
			extension: { path: looseExtension, source: "auto", scope: "user", ...current.extension },
		});
	});

	it.each(["opening another cwd", "reloading a same-cwd session", "reloading a shared loader"] as const)(
		"tracks the code each live session runs after %s",
		async (change) => {
			const { start, agentDir, cwd, root, sessionDir } = await createRuntimeForTest("off");
			const dir = join(agentDir, "extensions");
			const path = join(dir, "probe.ts");
			mkdirSync(dir);
			const writeVersion = (version: string) => {
				const code = `
export default function (pi) {
	pi.registerTool({
		name: "source_probe",
		label: "Source probe",
		description: "Return the current code version",
		parameters: { type: "object", properties: {} },
		async execute() {
			return { content: [{ type: "text", text: ${JSON.stringify(version)} }], details: {} };
		},
	});
}
`;
				writeFileSync(path, code);
				return sha256(code);
			};
			const v1 = writeVersion("v1");
			const { session: a, services } = await start();
			const openPeer = async () => {
				switch (change) {
					case "opening another cwd": {
						const otherCwd = join(root, "other-project");
						mkdirSync(otherCwd);
						return (await start(otherCwd)).session;
					}
					case "reloading a same-cwd session": {
						const { session } = await start();
						await session.reload();
						return session;
					}
					case "reloading a shared loader": {
						await services.resourceLoader.reload();
						const { session } = await createAgentSession({
							cwd,
							agentDir,
							modelRuntime: services.modelRuntime,
							resourceLoader: services.resourceLoader,
							sessionManager: SessionManager.create(cwd, sessionDir),
						});
						cleanups.push(() => session.dispose());
						return session;
					}
				}
			};
			const v2 = writeVersion("v2");
			const stale = (loaded: string, current: string) => [
				{ path, loaded: { sha256: loaded }, current: { sha256: current } },
			];
			expect(await a.getStaleSources()).toMatchObject(stale(v1, v2));

			const b = await openPeer();
			await a.bindExtensions({});
			await b.bindExtensions({});
			const runProbe = async (session: typeof a, version: string, hash: string) => {
				const tool = requireDefined(
					session.agent.state.tools.find((candidate) => candidate.name === "source_probe"),
					"active source probe",
				);
				expect(getMessageText(await tool.execute("source-probe", {}))).toBe(version);
				const record = requireDefined(runtimeRecords(session.sessionManager.getEntries()).at(-1), "runtime record");
				expect(record.data?.extensions).toContainEqual({ path, source: "auto", scope: "user", sha256: hash });
			};
			await runProbe(a, "v1", v1);
			await runProbe(b, "v2", v2);
			expect(await a.getStaleSources()).toMatchObject(stale(v1, v2));
			expect(await b.getStaleSources()).toEqual([]);

			const v3 = writeVersion("v3");
			expect(await a.getStaleSources()).toMatchObject(stale(v1, v3));
			expect(await b.getStaleSources()).toMatchObject(stale(v2, v3));
			await b.dispose();
			expect(await b.getStaleSources()).toEqual([]);
			expect(await a.getStaleSources()).toMatchObject(stale(v1, v3));

			// A caller can reuse a loader's existing results after its previous session retires.
			const { session: successor } = await createAgentSession({
				cwd: b.cwd,
				agentDir,
				modelRuntime: services.modelRuntime,
				resourceLoader: b.resourceLoader,
				sessionManager: SessionManager.create(b.cwd, sessionDir),
			});
			cleanups.push(() => successor.dispose());
			await successor.bindExtensions({});
			await runProbe(successor, "v2", v2);
			expect(await successor.getStaleSources()).toMatchObject(stale(v2, v3));
			await a.reload();
			await runProbe(a, "v3", v3);
			expect(await a.getStaleSources()).toEqual([]);
		},
	);

	async function createImportOwnershipFixture({ userEntry = false, noExtensions = false } = {}) {
		const { cwd, agentDir, sessionDir, faux } = await createRuntimeForTest("off");
		const projectDir = join(cwd, ".pi");
		const packageDir = join(cwd, "fixture-package");
		const entry = join(packageDir, "extension.ts");
		const helper = join(packageDir, "version.ts");
		const loadLog = join(cwd, "load-log");
		mkdirSync(projectDir);
		mkdirSync(packageDir);
		writeFileSync(join(projectDir, "settings.json"), JSON.stringify({ packages: [packageDir] }));
		if (userEntry) {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [entry] }));
		}
		const writeVersion = (version: string, changeEntry: boolean) => {
			writeFileSync(helper, `export const version = ${JSON.stringify(version)};`);
			writeFileSync(
				join(packageDir, "package.json"),
				JSON.stringify({
					name: "fixture-package",
					version,
					dependencies: { "@earendil-works/pi-coding-agent": "*" },
					pi: { extensions: ["extension.ts"] },
				}),
			);
			const code = `
import { appendFileSync } from "node:fs";
import { version } from "./version.ts";
const log = ${JSON.stringify(loadLog)};
appendFileSync(log, "module:" + version + "\\n");
export default function (pi) {
	appendFileSync(log, "factory:" + version + "\\n");
	pi.registerTool({
		name: "source_probe",
		label: "Source probe",
		description: "Return the current code version",
		parameters: { type: "object", properties: {} },
		async execute() {
			return { content: [{ type: "text", text: version }], details: {} };
		},
	});
}
// ${changeEntry ? version : "1.0.0"}
`;
			writeFileSync(entry, code);
			return sha256(code);
		};
		const v1Hash = writeVersion("1.0.0", false);
		const open = async (trusted: boolean, explicit: boolean, trust?: () => boolean) => {
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: trusted });
			const resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				additionalExtensionPaths: explicit ? [entry] : [],
				noExtensions,
			});
			await resourceLoader.reload(trust ? { resolveProjectTrust: async () => trust() } : undefined);
			expect(resourceLoader.getExtensions().errors).toEqual([]);
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader,
				sessionManager: SessionManager.create(cwd, sessionDir),
				model: faux.getModel(),
			});
			cleanups.push(() => session.dispose());
			await session.bindExtensions({});
			return session;
		};
		const inspect = async (session: Awaited<ReturnType<typeof open>>, version: string) => {
			const tool = requireDefined(
				session.agent.state.tools.find(({ name }) => name === "source_probe"),
				"probe",
			);
			expect(getMessageText(await tool.execute("source-probe", {}))).toBe(version);
			return requireDefined(runtimeRecords(session.sessionManager.getEntries()).at(-1)?.data, "runtime record");
		};
		const loose = (source: string, scope: string, hash: string) => [{ path: entry, source, scope, sha256: hash }];
		const packageRecord = (version: string) => [{ path: packageDir, source: packageDir, scope: "project", version }];

		return { entry, packageDir, loadLog, v1Hash, open, inspect, loose, packageRecord, writeVersion };
	}

	it("keeps the preloaded loose extension when trust admits the same path as a package", async () => {
		const { entry, loadLog, v1Hash, open, inspect, loose, writeVersion } = await createImportOwnershipFixture({
			userEntry: true,
		});
		let v2Hash = "";
		const session = await open(false, false, () => {
			v2Hash = writeVersion("2.0.0", true);
			return true;
		});
		expect(await inspect(session, "1.0.0")).toMatchObject({
			extensions: loose("local", "user", v1Hash),
			packages: [],
		});
		expect(await session.getStaleSources()).toMatchObject([
			{ kind: "extension", path: entry, loaded: { sha256: v1Hash }, current: { sha256: v2Hash } },
		]);
		expect(readFileSync(loadLog, "utf8")).toBe("module:1.0.0\nfactory:1.0.0\n");
	});

	it("treats an explicitly selected file as loose with no extensions enabled from settings", async () => {
		const { packageDir, loadLog, v1Hash, open, inspect, loose, writeVersion } = await createImportOwnershipFixture({
			noExtensions: true,
		});
		const session = await open(true, true);
		expect(session.resourceLoader.getExtensions().warnings).toMatchObject([
			{ path: join(packageDir, "package.json") },
		]);
		writeVersion("2.0.0", false);
		expect(await inspect(session, "1.0.0")).toMatchObject({
			extensions: loose("cli", "temporary", v1Hash),
			packages: [],
		});
		expect(await session.getStaleSources()).toEqual([]);
		expect(readFileSync(loadLog, "utf8")).toBe("module:1.0.0\nfactory:1.0.0\n");
	});

	it.each(["package to explicit", "explicit to package"] as const)(
		"tracks import ownership from %s",
		async (scenario) => {
			const { loadLog, v1Hash, open, inspect, loose, packageRecord, writeVersion } =
				await createImportOwnershipFixture();
			const fromPackage = scenario === "package to explicit";
			const a = await open(fromPackage, !fromPackage);
			expect(await inspect(a, "1.0.0")).toMatchObject(
				fromPackage ? { packages: packageRecord("1.0.0") } : { extensions: loose("cli", "temporary", v1Hash) },
			);
			const v2Hash = writeVersion("2.0.0", fromPackage);
			const b = await open(true, fromPackage);
			const record = fromPackage
				? { extensions: loose("cli", "temporary", v2Hash), packages: [] }
				: { extensions: [], packages: packageRecord("2.0.0") };
			expect(await inspect(b, "2.0.0")).toMatchObject(record);
			expect(await b.getStaleSources()).toEqual([]);
			expect(await a.getStaleSources()).toHaveLength(fromPackage ? 1 : 0);

			const v3Hash = writeVersion("3.0.0", true);
			const sameOwner = await open(true, fromPackage);
			expect(await inspect(sameOwner, "2.0.0")).toMatchObject(record);
			expect(await sameOwner.getStaleSources()).toMatchObject([
				fromPackage
					? { kind: "extension", loaded: { sha256: v2Hash }, current: { sha256: v3Hash } }
					: { kind: "package", loaded: { version: "2.0.0" }, current: { version: "3.0.0" } },
			]);
			expect(readFileSync(loadLog, "utf8")).toBe(
				"module:1.0.0\nfactory:1.0.0\nmodule:2.0.0\nfactory:2.0.0\nfactory:2.0.0\n",
			);
		},
	);

	it("compares a repaired extension with the code that was imported, not with the import that failed", async () => {
		const { start, agentDir } = await createRuntimeForTest();
		const extension = join(agentDir, "extensions", "repaired.ts");
		mkdirSync(join(agentDir, "extensions"));
		writeFileSync(extension, "export default function () {\n");
		const runtime = await start();
		const bind = () => runtime.session.bindExtensions({ shutdownHandler: () => undefined });
		await bind();
		const recordedPaths = () => {
			const lastRecord = requireDefined(
				runtimeRecords(runtime.session.sessionManager.getEntries()).at(-1),
				"runtime record",
			);
			const recordData = requireDefined(lastRecord.data, "runtime record data");
			return recordData.extensions.map(({ path, sha256: hash }) => ({ path, sha256: hash }));
		};
		expect(recordedPaths()).toEqual([{ path: "<inline:1>" }]);

		// A new session in the same process imports the file again, because no code of it was kept.
		writeFileSync(extension, "export default function () {}\n// repaired\n");
		await runtime.newSession();
		await bind();
		expect(recordedPaths()).toEqual([
			{ path: extension, sha256: sha256(readFileSync(extension)) },
			{ path: "<inline:1>" },
		]);
		expect(await runtime.session.getStaleSources()).toEqual([]);
	});
});
