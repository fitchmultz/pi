import { randomUUID } from "node:crypto";
import type * as fs from "node:fs";
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import permissionGate from "../../examples/extensions/permission-gate.ts";
import planMode from "../../examples/extensions/plan-mode/index.ts";
import ssh from "../../examples/extensions/ssh.ts";
import backgroundCommand from "../../src/extensions/background-command/index.ts";
import {
	backgroundCommandDirectory,
	findBackgroundCommandDirectory,
} from "../../src/extensions/background-command/jobs.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	return { ...actual, lstatSync: vi.fn(actual.lstatSync) };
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
		if (flag) h.session.resourceLoader.getExtensions().runtime.flagValues.set(flag[0], flag[1]);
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
		expect(definition?.parameters).toMatchObject({
			required: ["action"],
			properties: { action: { description: expect.stringMatching(/status.*omit id to list jobs/i) } },
		});
	});

	it.each<{ args: JsonObject; isError: boolean; expected: RegExp }>([
		{
			args: { action: "status", id: "null" },
			isError: false,
			expected: /"jobs": \[\]/,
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
});
