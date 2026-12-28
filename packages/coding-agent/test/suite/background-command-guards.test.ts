import { randomUUID } from "node:crypto";
import type * as fs from "node:fs";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import permissionGate from "../../examples/extensions/permission-gate.ts";
import planMode from "../../examples/extensions/plan-mode/index.ts";
import ssh from "../../examples/extensions/ssh.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import backgroundCommand from "../../src/extensions/background-command/index.ts";
import {
	backgroundCommandDirectory,
	findBackgroundCommandDirectory,
	listBackgroundCommands,
	readBackgroundCommand,
} from "../../src/extensions/background-command/jobs.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	return { ...actual, lstatSync: vi.fn<typeof actual.lstatSync>(actual.lstatSync) };
});

describe("background shell permission guards", () => {
	let h: Harness | undefined;
	beforeAll(() => initTheme("dark", false));
	afterEach(async () => {
		await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		h?.cleanup();
	});
	it.each([
		{ name: "permission", factory: permissionGate, flag: undefined },
		{ name: "plan", factory: planMode, flag: ["plan", true] as const },
		{ name: "ssh", factory: ssh, flag: ["ssh", "unused-host:/tmp"] as const },
	])("$name blocks background starts without disabling status", async ({ factory, flag }) => {
		h = await createHarness({ extensionFactories: [backgroundCommand, factory] });
		if (flag) {
			h.session.resourceLoader.getExtensions().runtime.flagValues.set(flag[0], flag[1]);
		}
		await h.session.bindExtensions({ mode: "print" });
		h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "background_command"]);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: "sudo true" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Blocked"),
		]);
		await h.session.prompt("Try a guarded command");
		expect(getToolResult(h, "background_command").isError).toBe(true);
		expect(getMessageText(getToolResult(h, "background_command"))).toMatch(/blocked|disabled|does not support/i);
		expect(findBackgroundCommandDirectory(h.sessionManager)).toBeUndefined();
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "status" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Inspected"),
		]);
		await h.session.prompt("Inspect jobs");
		expect(getToolResult(h, "background_command").isError).toBe(false);
		expect(JSON.parse(getMessageText(getToolResult(h, "background_command")))).toEqual({
			jobs: [],
			total: 0,
			nextOffset: null,
		});
		expect(findBackgroundCommandDirectory(h.sessionManager)).toBeUndefined();
	});

	it("retains in-memory jobs when directory birth time tracks metadata changes on Termux", async () => {
		h = await createHarness({ extensionFactories: [backgroundCommand] });
		const owner = h.sessionManager;
		const root = backgroundCommandDirectory(owner);
		try {
			mkdirSync(join(root, randomUUID()));
			const changed = lstatSync(root, { bigint: true });
			// Simulate a later clock tick even on filesystems with coarse timestamps.
			changed.ctimeNs += 1n;
			changed.birthtimeNs = changed.ctimeNs;
			vi.mocked(lstatSync).mockReturnValueOnce(changed);
			expect(findBackgroundCommandDirectory(owner)).toBe(root);
			expect(backgroundCommandDirectory(owner)).toBe(root);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"keeps the job directory through a temporary marker lookup failure",
		async () => {
			h = await createHarness({ extensionFactories: [backgroundCommand] });
			const owner = h.sessionManager;
			const root = backgroundCommandDirectory(owner);
			try {
				chmodSync(root, 0o600);
				expect(() => findBackgroundCommandDirectory(owner)).toThrow(/EACCES/);
				chmodSync(root, 0o700);
				expect(findBackgroundCommandDirectory(owner)).toBe(root);
			} finally {
				chmodSync(root, 0o700);
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("rejects a replacement even if the filesystem reuses the directory identity", async () => {
		h = await createHarness({ extensionFactories: [backgroundCommand] });
		const owner = h.sessionManager;
		const root = backgroundCommandDirectory(owner);
		const original = lstatSync(root, { bigint: true });
		rmSync(root, { recursive: true });
		mkdirSync(root, { mode: 0o700 });
		try {
			vi.mocked(lstatSync).mockReturnValueOnce(original);
			expect(findBackgroundCommandDirectory(owner)).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not resume or reuse a replaced in-memory job directory", async () => {
		h = await createHarness({ extensionFactories: [backgroundCommand] });
		const owner = h.sessionManager;
		const root = backgroundCommandDirectory(owner);
		const moved = `${root}-old`;
		renameSync(root, moved);
		try {
			mkdirSync(join(root, randomUUID()), { recursive: true, mode: 0o700 });
			await h.session.bindExtensions({ mode: "print" });
			expect(await h.session.getBackgroundWork()).toEqual([]);
			expect(findBackgroundCommandDirectory(owner)).toBeUndefined();
			const fresh = backgroundCommandDirectory(owner);
			try {
				expect(fresh).not.toBe(root);
				expect(findBackgroundCommandDirectory(owner)).toBe(fresh);
			} finally {
				rmSync(fresh, { recursive: true, force: true });
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(moved, { recursive: true, force: true });
		}
	});

	it("PIF-388: explains status without id on the non-strict action schema and lists jobs", async () => {
		h = await createHarness({ extensionFactories: [backgroundCommand] });
		await h.session.bindExtensions({ mode: "print" });
		const definition = h.session.getToolDefinition("background_command");
		expect(definition).toBeDefined();
		expect(definition?.constrainedSampling).toBeUndefined();
		h.session.setActiveToolsByName(["background_command"]);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "status" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("List jobs");
		expect(getToolResult(h, "background_command").details).toEqual({ jobs: [], total: 0, nextOffset: null });
		const parameters: unknown = definition?.parameters;
		expect(parameters).toMatchObject({ required: ["action"] });
		const actionDescription =
			typeof parameters === "object" &&
			parameters !== null &&
			"properties" in parameters &&
			typeof parameters.properties === "object" &&
			parameters.properties !== null &&
			"action" in parameters.properties &&
			typeof parameters.properties.action === "object" &&
			parameters.properties.action !== null &&
			"description" in parameters.properties.action
				? parameters.properties.action.description
				: undefined;
		expect(actionDescription).toMatch(/status.*omit id to list jobs/i);
	});

	it.each<{ args: JsonObject; isError: boolean; expected: RegExp }>([
		{
			args: { action: "status", id: "null" },
			isError: false,
			expected: /"jobs":\[\]/,
		},
		{
			args: { action: "cancel", id: "null" },
			isError: true,
			expected: /Validation failed.*background_command/,
		},
		{
			args: { action: "start", command: "echo started", cwd: "null" },
			isError: true,
			expected: /literal directory name.*omit cwd.*JSON null/,
		},
		{
			args: { action: "start", command: "echo started", timeout: 0 },
			isError: true,
			expected: /Invalid timeout/,
		},
	])("handles $args without allocating job storage", async ({ args, isError, expected }) => {
		h = await createHarness({ extensionFactories: [backgroundCommand] });
		await h.session.bindExtensions({ mode: "print" });
		h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "background_command"]);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", args), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Try the background command");
		const result = getToolResult(h, "background_command");
		expect(result.isError).toBe(isError);
		expect(getMessageText(result)).toMatch(expected);
		expect(findBackgroundCommandDirectory(h.sessionManager)).toBeUndefined();
	});

	it.skipIf(process.platform === "win32")(
		"canonicalizes symlinked job roots for logFile verification while rejecting out-of-root paths",
		() => {
			const temp = mkdtempSync(join(tmpdir(), "pi-bg-symlink-"));
			const realRoot = join(temp, "real");
			const linkRoot = join(temp, "link");
			mkdirSync(realRoot, { mode: 0o700 });
			const canonicalRealRoot = realpathSync(realRoot);
			symlinkSync(canonicalRealRoot, linkRoot, "dir");
			const writeJob = (root: string, id: string, logFile: string, createLog: boolean): void => {
				const dir = join(root, id);
				mkdirSync(join(dir, "control"), { recursive: true, mode: 0o700 });
				writeFileSync(
					join(dir, "job.json"),
					JSON.stringify({
						job: {
							id,
							command: "echo ok",
							cwd: canonicalRealRoot,
							createdAt: "2026-12-27T00:00:00.000Z",
							logFile,
							status: "succeeded",
							exitCode: 0,
							finishedAt: "2026-12-27T00:00:01.000Z",
						},
						command: "echo ok",
						launcherPid: process.pid,
					}),
					{ mode: 0o600 },
				);
				if (createLog) {
					writeFileSync(join(dir, "output.log"), "ok\n", { mode: 0o600 });
				}
			};
			try {
				const createdViaLink = randomUUID();
				const createdViaReal = randomUUID();
				const pendingLogViaLink = randomUUID();
				const forgedOutside = randomUUID();
				const symlinkLeaf = randomUUID();
				const externalLog = join(temp, "external.log");
				writeFileSync(externalLog, "secret\n", { mode: 0o600 });
				writeJob(linkRoot, createdViaLink, join(linkRoot, createdViaLink, "output.log"), true);
				writeJob(canonicalRealRoot, createdViaReal, join(canonicalRealRoot, createdViaReal, "output.log"), true);
				writeJob(linkRoot, pendingLogViaLink, join(linkRoot, pendingLogViaLink, "output.log"), false);
				writeJob(canonicalRealRoot, forgedOutside, join(temp, "outside-output.log"), true);
				writeJob(canonicalRealRoot, symlinkLeaf, externalLog, false);
				symlinkSync(externalLog, join(canonicalRealRoot, symlinkLeaf, "output.log"));

				expect(readBackgroundCommand(canonicalRealRoot, createdViaLink).id).toBe(createdViaLink);
				expect(readBackgroundCommand(linkRoot, createdViaReal).id).toBe(createdViaReal);
				expect(readBackgroundCommand(canonicalRealRoot, pendingLogViaLink).id).toBe(pendingLogViaLink);
				expect(listBackgroundCommands(canonicalRealRoot).find((job) => job.id === createdViaLink)?.status).toBe(
					"succeeded",
				);
				expect(listBackgroundCommands(linkRoot).find((job) => job.id === createdViaReal)?.status).toBe("succeeded");

				expect(() => readBackgroundCommand(canonicalRealRoot, forgedOutside)).toThrow(
					"Invalid background job record",
				);
				expect(() => readBackgroundCommand(linkRoot, forgedOutside)).toThrow("Invalid background job record");
				expect(() => readBackgroundCommand(canonicalRealRoot, symlinkLeaf)).toThrow(
					"Invalid background job record",
				);
				expect(() => readBackgroundCommand(linkRoot, symlinkLeaf)).toThrow("Invalid background job record");
				const forgedListed = listBackgroundCommands(canonicalRealRoot).find((job) => job.id === forgedOutside);
				expect(forgedListed?.status).toBe("unknown");
				expect(forgedListed?.error).toContain("Invalid background job record");
				const symlinkLeafListed = listBackgroundCommands(canonicalRealRoot).find((job) => job.id === symlinkLeaf);
				expect(symlinkLeafListed?.status).toBe("unknown");
				expect(symlinkLeafListed?.error).toContain("Invalid background job record");
			} finally {
				rmSync(temp, { recursive: true, force: true });
			}
		},
	);
});
