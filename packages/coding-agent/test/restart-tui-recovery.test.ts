import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	createRestartTui,
	hasTmux,
	parseJournal,
	requireReceipt,
	requireSessionFile,
	testTimeout,
} from "./restart-tui-fixture.ts";

describe("managed restart in a real TUI (also supports PI_TEST_CLI)", { skip: !hasTmux, timeout: testTimeout }, () => {
	it("rolls a replacement that misses its startup deadline back once, as a provisional retirement", async () => {
		const f = createRestartTui();
		f.start(f.extension("v1", { holdDiscover: true }), { startupTimeoutMs: 8_000 });
		await f.wait((r) => r.some((x) => x.event === "host-ready") && r.some((x) => x.event === "settled"));
		const first = requireReceipt(f.read(), (r) => r.event === "start", "start");

		writeFileSync(join(f.root, "hold-discover"), "");
		f.keys("/restart Continue after rollback", "Enter");
		await f.wait((r) => r.some((x) => x.event === "discover-held"));
		const candidate = f.read().filter((r) => r.event === "start")[1];
		await f.wait((r) => r.some((x) => x.event === "shutdown" && x.pid === candidate.pid));
		expect(f.read().find((r) => r.event === "shutdown" && r.pid === candidate.pid)?.disposition).toBe("provisional");
		rmSync(join(f.root, "hold-discover"));
		await f.wait((r) => r.some((x) => x.event === "prompt" && x.text?.startsWith("[Restart continuation]") === true));
		const rollback = f.read().filter((r) => r.event === "start")[2];
		expect(rollback).toMatchObject({ owner: first.owner, sessionFile: first.sessionFile });
		expect(f.read().filter((r) => r.event === "host-ready" && r.pid === rollback.pid)).toEqual([
			expect.objectContaining({ accepted: true }),
		]);

		f.keys("/quit", "Enter");
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("0");
		const receipts = f.read();
		expect(receipts.filter((r) => r.event === "start")).toHaveLength(3);
		const continuations = receipts.filter((r) => r.event === "prompt" && r.pid === rollback.pid);
		expect(continuations).toEqual([
			expect.objectContaining({ messageType: "user", text: "[Restart continuation]\nContinue after rollback" }),
		]);
		const entries = parseJournal(readFileSync(requireSessionFile(rollback), "utf8"));
		const failure = entries.find((entry) => entry.customType === "restart-failure");
		expect(failure?.content).toContain("made no startup progress within 8 seconds");
		expect(failure?.content).toContain("Last startup step: starting extensions and discovering resources.");
	});

	it("reports a failed restart capture with a resume command instead of crashing", async () => {
		const f = createRestartTui();
		f.start(f.extension("v1", { failSave: true }), { tuiMode: "fullscreen" });
		await f.wait((r) => r.some((x) => x.event === "settled"));
		f.keys("/restart Must not run", "Enter");
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("1");
		const screen = f.screen();
		expect(screen).toContain("Restart failed:");
		expect(screen).toContain("save hook failed");
		expect(screen).toContain("To resume this session:");
		expect(screen).not.toContain("Seed completed");
		expect(screen).not.toContain("    at ");
		expect(f.read().filter((r) => r.event === "start")).toHaveLength(1);
	});

	it.each([
		{ sessionId: "saved-session", sessionFile: "/saved/session" },
		{ sessionId: "saved-session", sessionFile: 7, workingSession: "/private/state.json" },
		{ sessionId: 7, sessionFile: "/saved/session", workingSession: "/private/state.json" },
		{ sessionId: "saved-session", sessionFile: "/saved/session", workingSession: "relative.json" },
	])("rejects incomplete or malformed handoff before session_start: %j", async (invalidHandoff) => {
		const f = createRestartTui();
		f.start(f.extension("v1"), { invalidHandoff });
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("1");
		expect(f.screen()).toContain("Invalid restart handoff");
		expect(f.read()).toHaveLength(0);
	});

	it("keeps a fresh Pi usable when its control socket cannot initialize", async () => {
		const f = createRestartTui();
		const tempRoot = join(f.root, "blocked-temp-root");
		writeFileSync(tempRoot, "");
		f.start(f.extension("v1"), { env: { TMPDIR: tempRoot } });
		await f.wait((r) => r.some((x) => x.event === "settled"));
		expect(f.read().find((r) => r.event === "prompt")?.endpoint).toBeUndefined();
		await expect.poll(() => f.screen(), { timeout: 5000 }).toContain("Restart control is unavailable");
		f.keys("/restart", "Enter");
		await expect.poll(() => f.screen()).toContain("Restart control is unavailable in this session");
		f.keys("/quit", "Enter");
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("0");
		expect(f.read().filter((r) => r.event === "start")).toHaveLength(1);
	});
});
