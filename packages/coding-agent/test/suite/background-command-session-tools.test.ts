import { randomUUID } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../../src/core/event-bus.ts";
import { loadExtensionFromFactory, loadExtensions } from "../../src/core/extensions/loader.ts";
import type { ExtensionContext, ExtensionFactory } from "../../src/core/extensions/types.ts";
import { DefaultResourceLoader, type ResourceLoader } from "../../src/core/resource-loader.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import backgroundCommand, {
	BACKGROUND_COMMAND_NOTICE,
	createBackgroundCommandExtension,
} from "../../src/extensions/background-command/index.ts";
import {
	backgroundCommandDirectory,
	backgroundCommandFinished,
	listBackgroundCommands,
	readBackgroundCommand,
	startBackgroundCommand,
} from "../../src/extensions/background-command/jobs.ts";
import { BackgroundCommandReceipts } from "../../src/extensions/background-command/receipts.ts";
import { isRecord } from "../../src/extensions/change-working-dir/native-paths.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { getShellEnv } from "../../src/utils/shell.ts";
import { createTestResourceLoader } from "../utilities.ts";
import {
	createBackgroundCommandSuite,
	jobFrom,
	listWork,
	notices,
	parseJsonObject,
	quote,
	requireSessionFile,
	until,
} from "./background-command-session.test-support.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult } from "./harness.ts";

function parseJobListSnapshot(text: string): {
	jobs: { commandPreview: string }[];
	total: number;
	nextOffset: number | null;
} {
	const parsed = parseJsonObject(text);
	const rawJobs = parsed.jobs;
	if (!Array.isArray(rawJobs) || typeof parsed.total !== "number") {
		throw new Error("Expected job list snapshot");
	}
	const nextOffset =
		parsed.nextOffset === null || typeof parsed.nextOffset === "number" ? parsed.nextOffset : undefined;
	if (nextOffset === undefined) {
		throw new Error("Expected numeric or null nextOffset");
	}
	const jobs = rawJobs.map((item) => {
		const rawItem: unknown = item;
		if (
			typeof rawItem !== "object" ||
			rawItem === null ||
			!("commandPreview" in rawItem) ||
			typeof rawItem.commandPreview !== "string"
		) {
			throw new Error("Expected job summary with commandPreview");
		}
		return { commandPreview: rawItem.commandPreview };
	});
	return { jobs, total: parsed.total, nextOffset };
}

function handleResolveCwdEvent(
	value: unknown,
	manager: ExtensionContext["sessionManager"] | undefined,
	makeResult: () => unknown,
): boolean {
	if (!isRecord(value) || value.sessionManager !== manager) {
		return false;
	}
	value.result = makeResult();
	return true;
}

// Most tests here start one or two detached worker processes from TypeScript source. A start takes
// 0.2 s on an idle machine and about 9 s on one starved enough to reproduce the CI timeouts, where the
// slowest test took 60 s. The limit is three times that, rounded up to a minute.
describe("background command extension tools and integrations", { timeout: 180_000 }, () => {
	const { harnesses, roots, harness, finish, held, seedRunningJob, cleanup } = createBackgroundCommandSuite();
	afterEach(cleanup);

	it.skipIf(process.platform === "win32")(
		"uses effective shell settings, relative cwd, and session metadata",
		async () => {
			const h = await harness();
			// #259: keep the job running through the start boundary so explicit status acknowledges completion first.
			const release = join(h.tempDir, "release");
			const shell = join(h.tempDir, "shell");
			writeFileSync(shell, '#!/bin/sh\nexport BACKGROUND_SHELL=effective\nexec /bin/bash "$@"\n', { mode: 0o755 });
			mkdirSync(join(h.tempDir, "child"));
			h.settingsManager.setShellPath(shell);
			h.settingsManager.setShellCommandPrefix("export BACKGROUND_PREFIX=effective");
			h.setResponses([
				fauxAssistantMessage(
					fauxToolCall("background_command", {
						action: "start",
						cwd: "child",
						command:
							'pwd; printf "%s %s %s %s" "$BACKGROUND_SHELL" "$BACKGROUND_PREFIX" "$PI_SESSION_ID" "$PI_MODEL"; ' +
							`while [ ! -f ${quote(release)} ]; do sleep 0.02; done`,
					}),
					{ stopReason: "toolUse" },
				),
				async () => {
					const job = jobFrom(h);
					await finish(h, release);
					expect(readFileSync(job.logFile, "utf8")).toBe(
						`${realpathSync(join(h.tempDir, "child"))}\neffective effective ${h.sessionManager.getSessionId()} ${h.getModel().id}`,
					);
					return fauxAssistantMessage(fauxToolCall("background_command", { action: "status", id: job.id }), {
						stopReason: "toolUse",
					});
				},
				fauxAssistantMessage("Inspected"),
			]);
			await h.session.prompt("Start");
			expect(notices(h)).toHaveLength(0);
		},
	);
	it("captures the directory owner's reply before awaiting worker admission", async () => {
		let manager: ExtensionContext["sessionManager"] | undefined;
		let current = "";
		let directoryA = "";
		let directoryB = "";
		let switched = false;
		const owner: ExtensionFactory = (pi) => {
			pi.on("session_start", (_event, ctx) => {
				manager = ctx.sessionManager;
				directoryA = join(ctx.cwd, "A");
				directoryB = join(ctx.cwd, "B");
				mkdirSync(join(directoryA, "child"), { recursive: true });
				mkdirSync(directoryB);
				current = directoryA;
			});
			pi.events.on("pi-change-working-dir:resolve-execution-cwd", (value) => {
				if (!handleResolveCwdEvent(value, manager, () => ({ cwd: current }))) {
					return;
				}
				if (!switched) {
					switched = true;
					queueMicrotask(() => {
						current = directoryB;
					});
				}
			});
		};
		const h = await harness(undefined, [owner]);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: "pwd", cwd: "child" }), {
				stopReason: "toolUse",
			}),
			async () => {
				const job = jobFrom(h);
				expect(current).toBe(directoryB);
				expect(job.cwd).toBe(join(directoryA, "child"));
				await until(() =>
					backgroundCommandFinished(readBackgroundCommand(backgroundCommandDirectory(h.sessionManager), job.id)),
				);
				expect(readFileSync(job.logFile, "utf8")).toBe(`${realpathSync(join(directoryA, "child"))}\n`);
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: "pwd" }), {
					stopReason: "toolUse",
				});
			},
			async () => {
				const job = jobFrom(h);
				expect(job.cwd).toBe(directoryB);
				await until(() =>
					backgroundCommandFinished(readBackgroundCommand(backgroundCommandDirectory(h.sessionManager), job.id)),
				);
				expect(readFileSync(job.logFile, "utf8")).toBe(`${realpathSync(directoryB)}\n`);
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "status", id: job.id }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("Inspected"),
		]);
		await h.session.prompt("Start in the owner's directory");
	});
	it.each([
		{ result: { error: "Selected directory is unavailable" }, message: "Selected directory is unavailable" },
		{ result: { cwd: "/unused", error: 42 }, message: "invalid execution directory" },
		{ result: { cwd: "relative" }, message: "invalid execution directory" },
		{ result: { cwd: "/nul\0" }, message: "invalid execution directory" },
		{ result: null, message: "invalid execution directory" },
		{ result: [], message: "invalid execution directory" },
	])("fails closed on an invalid/error directory-owner reply: $result", async ({ result, message }) => {
		let manager: ExtensionContext["sessionManager"] | undefined;
		const owner: ExtensionFactory = (pi) => {
			pi.on("session_start", (_event, ctx) => {
				manager = ctx.sessionManager;
			});
			pi.events.on("pi-change-working-dir:resolve-execution-cwd", (value) => {
				handleResolveCwdEvent(value, manager, () => result);
			});
		};
		const h = await harness(undefined, [owner]);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: "pwd" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Rejected"),
		]);
		await h.session.prompt("Start");
		expect(getToolResult(h, "background_command").isError).toBe(true);
		expect(getMessageText(getToolResult(h, "background_command"))).toContain(message);
		expect(listBackgroundCommands(backgroundCommandDirectory(h.sessionManager))).toEqual([]);
	});
	// fitchmultz/pi#675: file-only loads must retain the same provenance as package-directory loads.
	async function runProvenanceCase(
		route: "tool" | "command",
		packageName: string,
		source: "directory" | "CLI file" | "direct load",
		identifiable: boolean,
	) {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-cwd-owner-")));
		roots.push(root);
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ name: packageName, pi: { extensions: ["./index.mjs"] } }),
		);
		const registration =
			route === "tool"
				? `pi.registerTool({
					name: "change_dir",
					label: "Change directory",
					description: "Legacy directory owner",
					parameters: { type: "object" },
					defaultActive: false,
					execute: async () => ({ content: [], details: undefined }),
				});`
				: `pi.registerCommand("cwd", { description: "Legacy directory owner", handler: async () => {} });`;
		const entry = join(root, "index.mjs");
		writeFileSync(entry, `export default (pi) => { ${registration} };`);
		let resourceLoader: ResourceLoader;
		if (source === "direct load") {
			const eventBus = createEventBus();
			const extensionsResult = await loadExtensions(["./index.mjs"], root, eventBus);
			extensionsResult.extensions.push(
				await loadExtensionFromFactory(backgroundCommand, root, eventBus, extensionsResult.runtime),
			);
			resourceLoader = createTestResourceLoader({ extensionsResult, eventBus });
		} else {
			const loader = new DefaultResourceLoader({
				cwd: root,
				agentDir: root,
				settingsManager: SettingsManager.inMemory(source === "directory" ? { packages: [root] } : {}),
				additionalExtensionPaths: source === "CLI file" ? [entry] : [],
				extensionFactories: [backgroundCommand],
			});
			await loader.reload();
			resourceLoader = loader;
		}
		expect(resourceLoader.getExtensions().errors).toEqual([]);
		const h = await harness(undefined, [], { resourceLoader });
		const { command } = held(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Start");
		const result = getToolResult(h, "background_command");
		expect(result.isError).toBe(identifiable);
		return { h, result };
	}

	it.each([
		{ route: "tool", packageName: "pi-change-working-dir", source: "directory" },
		{ route: "command", packageName: "pi-change-working-dir", source: "directory" },
		{ route: "tool", packageName: "@fitchmultz/pi-change-working-dir", source: "directory" },
		{ route: "command", packageName: "@fitchmultz/pi-change-working-dir", source: "directory" },
		{ route: "tool", packageName: "pi-change-working-dir", source: "CLI file" },
		{ route: "command", packageName: "pi-change-working-dir", source: "CLI file" },
		{ route: "tool", packageName: "pi-change-working-dir", source: "direct load" },
	] as const)(
		"rejects silent directory-owner provenance via $route ($packageName, $source)",
		async ({ route, packageName, source }) => {
			const { h, result } = await runProvenanceCase(route, packageName, source, true);
			expect(getMessageText(result)).toContain("Update pi-change-working-dir and restart Pi");
			expect(listBackgroundCommands(backgroundCommandDirectory(h.sessionManager))).toEqual([]);
		},
	);

	it.each([
		{ route: "tool", packageName: "unrelated-extension", source: "directory" },
		{ route: "command", packageName: "unrelated-extension", source: "directory" },
	] as const)(
		"allows unrelated extension provenance via $route ($packageName, $source)",
		async ({ route, packageName, source }) => {
			const { h } = await runProvenanceCase(route, packageName, source, false);
			expect(jobFrom(h).cwd).toBe(h.tempDir);
		},
	);
	it.each([
		{ action: "status", hasJobDirectory: false },
		{ action: "cancel", hasJobDirectory: false },
		{ action: "status", hasJobDirectory: true },
	] as const)(
		"$action diagnoses a missing job record (job directory exists: $hasJobDirectory)",
		async ({ action, hasJobDirectory }) => {
			const h = await harness();
			const id = randomUUID();
			if (hasJobDirectory) {
				mkdirSync(join(backgroundCommandDirectory(h.sessionManager), id), { recursive: true });
			}
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("background_command", { action, id }), { stopReason: "toolUse" }),
				fauxAssistantMessage("Noted"),
			]);
			await h.session.prompt("Look up the job");
			const result = getToolResult(h, "background_command");
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toMatch(
				hasJobDirectory
					? /ENOENT: .*job\.json/
					: /^No background job with that ID in this session\. Run status without an ID to list jobs\.$/,
			);
		},
	);
	it("lists newest first with capped pagination and activeOnly filtering", async () => {
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		const snapshots: { jobs: { commandPreview: string }[]; total: number; nextOffset: number | null }[] = [];
		h.setResponses([
			async () => {
				// Seed completed jobs during the run, not while idle delivery can wake the session.
				for (let i = 0; i < 23; i++) {
					const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
					const directory = join(root, id);
					mkdirSync(directory, { recursive: true });
					writeFileSync(
						join(directory, "job.json"),
						JSON.stringify({
							job: {
								id,
								command: `job ${i}`,
								cwd: h.tempDir,
								createdAt: new Date(i * 1000).toISOString(),
								logFile: join(directory, "output.log"),
								status: "succeeded",
								exitCode: 0,
							},
							command: `job ${i}`,
							launcherPid: process.pid,
						}),
					);
				}
				await startBackgroundCommand(root, "sleep 600", {
					command: "sleep 600",
					cwd: h.tempDir,
					env: getShellEnv(),
				});
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "status" }), {
					stopReason: "toolUse",
				});
			},
			() => {
				snapshots.push(parseJobListSnapshot(getMessageText(getToolResult(h, "background_command"))));
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "status", offset: 20 }), {
					stopReason: "toolUse",
				});
			},
			() => {
				snapshots.push(parseJobListSnapshot(getMessageText(getToolResult(h, "background_command"))));
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "status", activeOnly: true }), {
					stopReason: "toolUse",
				});
			},
			() => {
				snapshots.push(parseJobListSnapshot(getMessageText(getToolResult(h, "background_command"))));
				return fauxAssistantMessage("Listed");
			},
		]);
		await h.session.prompt("List");
		expect(snapshots[0]).toMatchObject({ total: 24, nextOffset: 20 });
		expect(snapshots[0].jobs.map((job) => job.commandPreview)).toEqual([
			"sleep 600",
			...Array.from({ length: 19 }, (_, i) => `job ${22 - i}`),
		]);
		expect(snapshots[1]).toMatchObject({ total: 24, nextOffset: null });
		expect(snapshots[1].jobs.map((job) => job.commandPreview)).toEqual(["job 3", "job 2", "job 1", "job 0"]);
		expect(snapshots[2]).toMatchObject({ total: 1, nextOffset: null });
		expect(snapshots[2].jobs.map((job) => job.commandPreview)).toEqual(["sleep 600"]);
	});
	async function runAcknowledgedMonitorCase(status: "succeeded" | "unknown") {
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		const id = "00000000-0000-4000-8000-000000000001";
		const directory = join(root, id);
		mkdirSync(directory, { recursive: true });
		const record = join(directory, "job.json");
		const state = join(directory, "state.json");
		writeFileSync(
			record,
			JSON.stringify({
				job: {
					id,
					command: "observed job",
					cwd: h.tempDir,
					createdAt: new Date(0).toISOString(),
					logFile: join(directory, "output.log"),
					status: "running",
					pid: process.pid,
				},
				command: "observed job",
				launcherPid: process.pid,
			}),
		);
		writeFileSync(state, JSON.stringify({ status }));
		writeFileSync(join(directory, "output.log"), "");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "status", id }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Acknowledged"),
		]);
		await h.session.prompt("Inspect the job");
		expect(jobFrom(h).status).toBe(status);
		expect(notices(h)).toHaveLength(0);

		let runningStatus: string | undefined;
		h.session.extensionRunner.setUIContext(
			createTestUiContext({
				setStatus(key, value) {
					if (key === "background-command") {
						runningStatus = value;
					}
				},
			}),
			"rpc",
		);
		// Unknown is provisional, including after acknowledgement; a later live worker must be rediscovered.
		writeFileSync(state, JSON.stringify({ status: status === "unknown" ? "running" : "failed" }));
		const reads = vi.spyOn(fs, "readFileSync");
		syncBuiltinESMExports();
		try {
			h.setResponses([fauxAssistantMessage("Foreground finished")]);
			await h.session.prompt("Finish foreground work");
			const jobReads = reads.mock.calls.filter(([path]) => path === record || path === state);
			const observedRunningStatus = runningStatus;

			writeFileSync(state, JSON.stringify({ status: "failed", exitCode: 7 }));
			const snapshots: unknown[] = [];
			const capture = () => {
				const result = getToolResult(h, "background_command");
				expect(getMessageText(result)).toBe(JSON.stringify(result.details));
				snapshots.push(result.details);
			};
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("background_command", { action: "status", id }), {
					stopReason: "toolUse",
				}),
				() => {
					capture();
					return fauxAssistantMessage(fauxToolCall("background_command", { action: "status" }), {
						stopReason: "toolUse",
					});
				},
				() => {
					capture();
					return fauxAssistantMessage(fauxToolCall("background_command", { action: "cancel", id }), {
						stopReason: "toolUse",
					});
				},
				() => {
					capture();
					return fauxAssistantMessage("Inspected freshly");
				},
			]);
			await h.session.prompt("Inspect and cancel the acknowledged job");
			expect(snapshots).toMatchObject([
				{ id, status: "failed", exitCode: 7 },
				{ total: 1, jobs: [{ id, status: "failed", exitCode: 7 }] },
				{ id, status: "failed", exitCode: 7 },
			]);
			expect(notices(h)).toHaveLength(0);
			return { jobReads, runningStatus: observedRunningStatus };
		} finally {
			reads.mockRestore();
			syncBuiltinESMExports();
		}
	}

	it("skips acknowledged succeeded monitor records", async () => {
		const { jobReads, runningStatus } = await runAcknowledgedMonitorCase("succeeded");
		expect(jobReads).toEqual([]);
		expect(runningStatus).toBeUndefined();
	});

	it("rediscovers acknowledged unknown monitor records", async () => {
		const { jobReads, runningStatus } = await runAcknowledgedMonitorCase("unknown");
		expect(jobReads.length).toBeGreaterThan(0);
		expect(runningStatus).toBe("BG: 1");
	});
	it("reports a job from its start until its notice is in the session", async () => {
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		const release = join(h.tempDir, "release");
		const waitForRelease = `while [ ! -f ${quote(release)} ]; do sleep 0.02; done`;
		const command = `${waitForRelease}\nprintf 'background result\\n'`;
		// Sampled when the tool call ends: the job exists, and no boundary has taken the delivery lease yet.
		let atStart: { work: ReturnType<typeof listWork>; leaseHeld: boolean } | undefined;
		h.session.subscribe((event) => {
			if (event.type !== "tool_execution_end" || event.toolName !== "background_command") {
				return;
			}
			atStart = { work: listWork(h), leaseHeld: lockfile.checkSync(root, { realpath: false }) };
		});
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Launched"),
		]);
		await h.session.prompt("Start");
		const item = {
			id: jobFrom(h).id,
			description: `${waitForRelease} printf 'background result\\n'`.slice(0, 160),
		};
		expect(atStart?.leaseHeld).toBe(false);
		expect(await atStart?.work).toEqual([item]);

		// Idle with the job running. Asking writes nothing.
		const journal = requireSessionFile(h.sessionManager);
		const saved = readFileSync(journal, "utf8");
		expect(h.session.isIdle).toBe(true);
		expect(await listWork(h)).toEqual([item]);
		expect(readFileSync(journal, "utf8")).toBe(saved);

		const samples: Record<string, unknown> = {};
		h.setResponses([
			async () => {
				await finish(h, release);
				// The job has finished. Its notice enters at the end of this turn.
				samples.finished = { work: await listWork(h), notices: notices(h).length };
				return fauxAssistantMessage("Foreground finished");
			},
			async () => {
				samples.delivered = { work: await listWork(h), notices: notices(h).length, idle: h.session.isIdle };
				return fauxAssistantMessage("Completion consumed");
			},
		]);
		await h.session.prompt("Continue");
		expect(samples).toEqual({
			finished: { work: [item], notices: 0 },
			delivered: { work: [], notices: 1, idle: false },
		});
		expect(await listWork(h)).toEqual([]);
	});
	it("keeps a host that follows the idle rule waiting until the run a job's notice started has ended", async () => {
		const h = await harness();
		const { command, release } = held(h);
		let woken: unknown;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Launched"),
			async () => {
				woken = { work: await listWork(h), notices: notices(h).length, idle: h.session.isIdle };
				return fauxAssistantMessage("Idle completion consumed");
			},
		]);
		await h.session.prompt("Start");
		expect(h.session.getLastAssistantText()).toBe("Launched");
		writeFileSync(release, "go");
		let waits = 0;
		for (;;) {
			await h.session.waitForIdle();
			const work = await h.session.getBackgroundWork();
			if (h.session.isIdle && !h.session.isSettling && work.length === 0) {
				break;
			}
			waits++;
			await delay(25);
		}
		expect(waits).toBeGreaterThan(0);
		expect(h.session.getLastAssistantText()).toBe("Idle completion consumed");
		expect(woken).toEqual({ work: [], notices: 1, idle: false });
		expect(notices(h)).toHaveLength(1);
		expect(h.faux.state.callCount).toBe(3);
	});
	it("stops reporting a job once the model has read its final status", async () => {
		const h = await harness();
		const heldJob = held(h);
		const command = `# ${"long script ".repeat(1000)}\n${heldJob.command}`;
		let receipt: Record<string, unknown> | undefined;
		let started: unknown;
		let afterStatus: unknown;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			async (context) => {
				// PIF-360: the start call already includes the script. Keep the rest of the job intact.
				started = getToolResult(h, "background_command").details;
				const text = getMessageText(context.messages.at(-1));
				receipt = parseJsonObject(text);
				expect(text).toBe(JSON.stringify(receipt));
				await finish(h, heldJob.release);
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "status", id: jobFrom(h).id }), {
					stopReason: "toolUse",
				});
			},
			async () => {
				afterStatus = await listWork(h);
				return fauxAssistantMessage("Inspected");
			},
		]);
		await h.session.prompt("Start");
		expect(receipt).toMatchObject({ status: "running" });
		expect(typeof receipt?.id).toBe("string");
		expect(typeof receipt?.logFile).toBe("string");
		expect(receipt).not.toHaveProperty("command");
		expect(started).toEqual({ ...receipt, command });
		expect(jobFrom(h)).toMatchObject({ status: "failed", command });
		expect(afterStatus).toEqual([]);
		expect(notices(h)).toHaveLength(0);
	});
	// PIF-358: only a complete, visible terminal status replaces the automatic notice.
	async function codemodeHarness(extensions: ExtensionFactory[] = []) {
		const h = await harness(undefined, [createCodemodeExtension(), ...extensions]);
		h.session.setActiveToolsByName(["background_command", "codemode"]);
		return h;
	}
	it("preserves the complete start record for scripts (PIF-360)", async () => {
		const h = await codemodeHarness();
		const { command } = held(h);
		let declaredDescription: string | undefined;
		const code = `const job = JSON.parse(await tools.background_command(${JSON.stringify({ action: "start", command })})); return job.command;`;
		h.setResponses([
			(context: TranscriptContext) => {
				declaredDescription = getCurrentTools(context.messages).find(
					(tool) => tool.name === "background_command",
				)?.description;
				return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Launched"),
		]);
		await h.session.prompt("Start");
		// PIF-400: native tool declaration tells scripts to parse the JSON text result.
		expect(declaredDescription).toContain("JSON.parse(await tools.background_command(args))");
		expect(getMessageText(getToolResult(h, "codemode"))).toContain(command);
	});
	it("acknowledges just the job shown by codemode, including on resume", async () => {
		const h = await codemodeHarness();
		const { command, release } = held(h);
		const hidden = seedRunningJob(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			async () => {
				await finish(h, release);
				hidden.finish();
				const code = `await tools.background_command({action:"status", id:"${hidden.id}"});
					await show(tools.background_command({action:"status", id:"${jobFrom(h).id}"}));`;
				return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Inspected"),
		]);
		await h.session.prompt("Inspect both jobs");
		const shown = jobFrom(h).id;
		const output = getMessageText(getToolResult(h, "codemode"));
		expect(output).toContain(shown);
		expect(output).toContain("background result");
		expect(output).not.toContain(hidden.id);
		expect(notices(h)).toMatchObject([{ details: { jobIds: [hidden.id] } }]);
		const restored = new BackgroundCommandReceipts(SessionManager.open(requireSessionFile(h.sessionManager)));
		expect(restored.seen.has(shown)).toBe(true);
	});
	it.each([
		["verbatim", "return result", false],
		["reformatted", "return JSON.stringify(JSON.parse(result), null, 2)", true],
		["partial", "return result.slice(0, -1)", true],
		["transformed", "return result.replace('failed', 'succeeded')", true],
		["throwing", "text(result); throw new Error('failed script')", true],
		["truncated", "return result", true],
		["redacted", "return result", true],
		["nested replacement", "return result", true],
	] as const)("handles %s codemode output after a terminal cancel", async (mode, script, notify) => {
		const h = await codemodeHarness([
			(pi) => {
				pi.on("tool_result", (event) => {
					if (mode === "redacted" && event.toolName === "codemode") {
						return { content: [{ type: "text", text: "redacted" }] };
					}
					if (mode === "nested replacement" && event.toolName === "background_command") {
						return { content: [{ type: "text", text: "replaced" }] };
					}
				});
			},
		]);
		const job = seedRunningJob(h);
		const options = mode === "truncated" ? '// @options: {"max_output_tokens": 30}\n' : "";
		const code = `${options}const result = await tools.background_command({action:"cancel", id:"${job.id}"}); ${script}`;
		h.setResponses([
			() => {
				job.finish();
				return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Inspected"),
		]);
		await h.session.prompt("Cancel");
		const result = getToolResult(h, "codemode");
		expect(result.isError).toBe(mode === "throwing");
		expect(result.nestedCalls?.calls[0]?.status).toBe("ok");
		expect(notices(h)).toHaveLength(notify ? 1 : 0);
	});
	it("keeps the notice when codemode fabricates a terminal status from a running job", async () => {
		const h = await codemodeHarness();
		const job = seedRunningJob(h);
		h.session.subscribe((event) => {
			if (event.type === "tool_execution_end" && event.toolName === "background_command") {
				job.finish();
			}
		});
		const code = `const reply = await tools.background_command({action:"status", id:"${job.id}"});
			return reply.replace('"running"', '"succeeded"');`;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Inspected"),
		]);
		await h.session.prompt("Inspect");
		expect(getMessageText(getToolResult(h, "codemode"))).toContain('"succeeded"');
		expect(notices(h)).toMatchObject([{ details: { jobs: [{ id: job.id, status: "failed" }] } }]);
	});
	it.each(["tool_execution_end", "message_end"] as const)(
		"keeps the notice if a later %s handler aborts before codemode delivery",
		async (phase) => {
			let aborted = false;
			const h = await codemodeHarness([
				(pi) => {
					pi.on("tool_execution_end", (event, ctx) => {
						if (phase === "tool_execution_end" && event.toolName === "codemode") {
							aborted = true;
							ctx.abort();
						}
					});
					pi.on("message_end", ({ message }, ctx) => {
						if (phase === "message_end" && message.role === "toolResult" && message.toolName === "codemode") {
							aborted = true;
							ctx.abort();
						}
					});
				},
			]);
			const { command, release } = held(h);
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
					stopReason: "toolUse",
				}),
				async () => {
					await finish(h, release);
					const code = `return await tools.background_command({action:"status", id:"${jobFrom(h).id}"})`;
					return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
				},
				fauxAssistantMessage("Inspected"),
			]);
			await h.session.prompt("Inspect");
			expect(aborted).toBe(true);
			expect(getMessageText(getToolResult(h, "codemode"))).toContain('"exitCode":7');
			await vi.waitFor(() => expect(notices(h)).toHaveLength(1));
			const restored = SessionManager.open(requireSessionFile(h.sessionManager));
			expect(
				restored
					.getEntries()
					.some(
						(entry) =>
							entry.type === "custom_message" &&
							entry.customType === BACKGROUND_COMMAND_NOTICE &&
							typeof entry.details === "object" &&
							entry.details !== null &&
							"jobIds" in entry.details &&
							Array.isArray(entry.details.jobIds) &&
							entry.details.jobIds.length === 1 &&
							entry.details.jobIds[0] === jobFrom(h).id,
					),
			).toBe(true);
		},
	);
	it("cancels a job through its reported item, and the notice then records the outcome", async () => {
		const h = await harness();
		const { command } = held(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Launched"),
			fauxAssistantMessage("Cancellation consumed"),
		]);
		await h.session.prompt("Start");
		const job = jobFrom(h);
		const work = await h.session.getBackgroundWork();
		expect(work.map(({ id }) => id)).toEqual([job.id]);
		expect(work[0]?.survivesRestart).toBe(true);
		await work[0].cancel();
		const root = backgroundCommandDirectory(h.sessionManager);
		await until(() => backgroundCommandFinished(readBackgroundCommand(root, job.id)));
		expect(readBackgroundCommand(root, job.id).status).toBe("cancelled");
		await until(() => notices(h).length === 1 && h.session.isIdle);
		const notice = getMessageText(h.session.messages.findLast((message) => message.role === "custom"));
		expect(notice).toContain(`"id":"${job.id}","status":"cancelled"`);
		expect(notice).toContain('"error":"aborted"');
		expect(notice).not.toContain("Output tail:");
		expect(readFileSync(job.logFile, "utf8")).toBe("");
		expect(await listWork(h)).toEqual([]);
	});
	it("reports nothing while another process owns delivery, or after monitoring has stopped", async () => {
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		// Another process sharing the session holds the lease before this one has a job to deliver.
		mkdirSync(dirname(root), { recursive: true });
		const releaseLease = lockfile.lockSync(root, { realpath: false });
		const job = seedRunningJob(h);
		const item = { id: listBackgroundCommands(root)[0].id, description: "seeded job" };
		try {
			expect(await listWork(h)).toEqual([]);
		} finally {
			releaseLease();
		}
		// The lease is free again: this session's monitor takes it on its next pass and sends the notice.
		expect(await listWork(h)).toEqual([item]);
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		expect(await listWork(h)).toEqual([]);
		job.finish();
	});
	it("omits the one-shot print guidance when the host waits, and keeps it otherwise", async () => {
		const printHarness = async (hostWaits: boolean) => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-session-")));
			roots.push(root);
			const h = await createHarness({
				extensionFactories: [createBackgroundCommandExtension({ hostWaits })],
				sessionManager: SessionManager.create(root, join(root, "sessions")),
				settings: { compaction: { enabled: false }, retry: { enabled: false } },
			});
			harnesses.push(h);
			await h.session.bindExtensions({ mode: "print" });
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: held(h).command }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Launched"),
			]);
			await h.session.prompt("Start");
			const definition = h.session.getToolDefinition("background_command");
			if (!definition) {
				throw new Error("Expected background_command tool definition");
			}
			return {
				description: definition.description,
				guidelines: definition.promptGuidelines ?? [],
				result: parseJsonObject(getMessageText(getToolResult(h, "background_command"))),
			};
		};
		const plain = await printHarness(false);
		const waiting = await printHarness(true);

		expect(plain.result.guidance).toEqual(expect.stringContaining("one-shot print/JSON invocation"));
		expect(waiting.result).not.toHaveProperty("guidance");
		expect(Object.keys(waiting.result)).toEqual(Object.keys(plain.result).filter((key) => key !== "guidance"));
		expect(waiting.guidelines).toHaveLength(plain.guidelines.length - 1);
		expect(plain.guidelines).toEqual(expect.arrayContaining(waiting.guidelines));
		expect(waiting.description).toBe(plain.description);
	});
});
