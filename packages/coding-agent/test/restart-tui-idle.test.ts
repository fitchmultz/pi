import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RestartRequest } from "../src/cli/restart-protocol.ts";
import {
	createRestartTui,
	hasTmux,
	parseJournal,
	type RestartTuiFixture,
	requireReceipt,
	requireSessionFile,
	testTimeout,
} from "./restart-tui-fixture.ts";

describe("managed restart in a real TUI (also supports PI_TEST_CLI)", { skip: !hasTmux, timeout: testTimeout }, () => {
	it("PIF-455: a socket restart restores an unsent draft", async () => {
		const f = createRestartTui();
		await startIdle(f);
		const draft = "draft must survive";
		f.keys(draft);
		await f.expectDraft(draft);
		await f.queueRestart();
		await f.wait((rows) => rows.filter((row) => row.event === "host-ready" && row.accepted === true).length === 2);
		await f.expectDraft(draft);
		expect(f.read().filter((row) => row.event === "prompt")).toHaveLength(1);
	});

	it("PIF-455: restores the unsent draft through the native slash command API", async () => {
		const f = createRestartTui();
		await startIdle(f);
		const first = requireReceipt(f.read(), (row) => row.event === "start", "start");
		f.keys("/request-restart", "Enter");
		await f.wait((rows) =>
			rows.some((row) => row.event === "host-ready" && row.accepted === true && row.pid !== first.pid),
		);
		const rows = f.read();
		expect(rows.find((row) => row.event === "request")).toMatchObject({
			command: { kind: "queued" },
			text: "local draft",
		});
		expect(rows.findLast((row) => row.event === "host-ready")?.text).toBe("local draft");
		await f.expectDraft("local draft");
		expect(rows.findLast((row) => row.event === "start")?.sessionId).toBe(first.sessionId);
		expect(rows.filter((row) => row.event === "prompt")).toHaveLength(1);
	});

	it("keeps the idle worker alive until an admitted native command completes, then restarts once", async () => {
		const f = createRestartTui();
		await startIdle(f);
		const original = requireReceipt(f.read(), (r) => r.event === "start", "start");
		f.keys("/admitted-work", "Enter");
		await f.wait((r) => r.some((x) => x.event === "admitted"));
		expect(f.read().find((r) => r.event === "admitted")?.idle).toBe(true);
		await f.queueRestart({ message: "Continue after admitted work" });
		try {
			await new Promise<void>((r) => {
				setTimeout(r, 300);
			});
			expect(
				f.read().filter((r) => r.event === "shutdown"),
				f.screen(),
			).toHaveLength(0);
			expect(existsSync(f.status)).toBe(false);
			process.kill(original.pid, 0);
		} finally {
			writeFileSync(join(f.root, "release-command"), "");
		}
		await f.wait((r) => r.filter((x) => x.event === "settled").length === 2);
		const receipts = f.read();
		const starts = receipts.filter((r) => r.event === "start");
		expect(starts).toHaveLength(2);
		expect(starts[1]).toMatchObject({ sessionId: original.sessionId, sessionFile: original.sessionFile });
		expect(starts[1].pid).not.toBe(original.pid);
		expect(receipts.filter((r) => r.event === "shutdown")).toHaveLength(1);
		expect(receipts.findIndex((r) => r.event === "admitted-complete")).toBeLessThan(
			receipts.findIndex((r) => r.event === "shutdown"),
		);
		expect(receipts.filter((r) => r.event === "prompt").map((r) => r.text)).toEqual([
			"Seed prompt",
			"[Restart continuation]\nShell handoff (not user input):\nContinue after admitted work",
		]);
		expect(receipts.filter((r) => r.event === "work")).toHaveLength(2);
		const entries = parseJournal(readFileSync(requireSessionFile(original), "utf8"));
		expect(entries.filter((entry) => entry.customType === "admitted-work")).toEqual([
			expect.objectContaining({ data: { completed: true } }),
		]);
		expect(f.screen()).not.toContain("Restart failed:");
	});

	it("waits for running work and cancels a queued restart on interrupt", async () => {
		const f = createRestartTui();
		expect(await queueWhileWorkRuns(f, { message: "Must not run" })).toEqual({ starts: 1, shutdowns: 0 });
		f.keys("Escape");
		await f.wait((rows) => rows.some((row) => row.event === "settled"));
		await expect.poll(() => f.screen()).toContain("Restart cancelled");
		expect(f.read().filter((row) => row.event === "start")).toHaveLength(1);
		expect(f.read().filter((row) => row.event === "prompt")).toHaveLength(1);
	});

	it("waits for running work and preserves a draft when a queued restart runs", async () => {
		const f = createRestartTui();
		expect(await queueWhileWorkRuns(f, {})).toEqual({ starts: 1, shutdowns: 0 });
		f.keys("preserve this draft");
		writeFileSync(join(f.root, "release-work"), "");
		await f.wait((rows) => rows.filter((row) => row.event === "host-ready" && row.accepted === true).length === 2);
		await f.expectDraft("preserve this draft");
	});

	it("waits for settled handlers and their deferred user messages before restarting", async () => {
		const f = createRestartTui();
		f.start(f.extension("v1", { settledFollowup: true }));
		await f.wait((r) => r.some((x) => x.event === "settled"));
		f.keys("Trigger settled followup", "Enter");
		await f.wait((r) => r.some((x) => x.event === "settling"));
		await f.queueRestart({ message: "Continue after followup" });
		try {
			await new Promise<void>((r) => {
				setTimeout(r, 300);
			});
			expect(f.read().filter((r) => r.event === "shutdown")).toHaveLength(0);
		} finally {
			writeFileSync(join(f.root, "release-settled"), "");
		}
		await f.wait((r) => r.some((x) => x.event === "deferred-start"));
		try {
			await new Promise<void>((r) => {
				setTimeout(r, 300);
			});
			expect(f.read().filter((r) => r.event === "shutdown")).toHaveLength(0);
		} finally {
			writeFileSync(join(f.root, "release-deferred"), "");
		}
		await f.wait((r) => r.filter((x) => x.event === "settled").length === 4);
		const receipts = f.read();
		expect(receipts.filter((r) => r.event === "prompt").map((r) => r.text)).toEqual([
			"Seed prompt",
			"Trigger settled followup",
			"Deferred settled followup",
			"[Restart continuation]\nShell handoff (not user input):\nContinue after followup",
		]);
		const originalPid = requireReceipt(receipts, (r) => r.event === "start", "start").pid;
		expect(receipts.findIndex((r) => r.event === "shutdown")).toBeGreaterThan(
			receipts.findLastIndex((r) => r.event === "settled" && r.pid === originalPid),
		);
	});
});

async function queueWhileWorkRuns(f: RestartTuiFixture, request: RestartRequest) {
	f.start(f.extension("v1", { holdWork: true }));
	await f.wait((rows) => rows.some((row) => row.event === "work"));
	await f.queueRestart(request);
	await new Promise<void>((done) => {
		setTimeout(done, 200);
	});
	const rows = f.read();
	return {
		starts: rows.filter((row) => row.event === "start").length,
		shutdowns: rows.filter((row) => row.event === "shutdown").length,
	};
}

async function startIdle(f: RestartTuiFixture) {
	f.start(f.extension("v1"));
	await f.wait((rows) => rows.some((row) => row.event === "settled"));
}
