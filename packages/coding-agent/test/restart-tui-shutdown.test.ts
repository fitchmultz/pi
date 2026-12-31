import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createRestartTui, hasTmux, requireReceipt, requireSessionFile, testTimeout } from "./restart-tui-fixture.ts";

describe("managed restart in a real TUI (also supports PI_TEST_CLI)", { skip: !hasTmux, timeout: testTimeout }, () => {
	it("rejects an extension wakeup during terminal stop and hands off the same session", async () => {
		const f = createRestartTui();
		f.start(f.extension("v1", { onTerminalStop: "wake" }), { tuiMode: "fullscreen" });
		await f.wait((r) => r.some((x) => x.event === "settled"));
		const first = requireReceipt(f.read(), (r) => r.event === "start", "start");
		f.keys("/restart", "Enter");
		await f.wait(
			(r) =>
				r.some((x) => x.event === "host-ready" && x.accepted === true && x.pid !== first.pid) ||
				existsSync(f.status),
		);

		const receipts = f.read();
		expect(receipts.find((r) => r.event === "wake-on-stop")).toMatchObject({ pid: first.pid });
		const exitCode = existsSync(f.status) ? readFileSync(f.status, "utf8").trim() : undefined;
		expect(exitCode, `${f.screen()}\n${readFileSync(f.log, "utf8")}`).toBeUndefined();
		expect(receipts.find((r) => r.event === "shutdown")).toMatchObject({ pid: first.pid, disposition: "handoff" });
		const replacement = receipts.find((r) => r.event === "start" && r.pid !== first.pid);
		expect(replacement).toMatchObject({
			sessionId: first.sessionId,
			sessionFile: first.sessionFile,
			owner: first.owner,
		});
		expect(readFileSync(requireSessionFile(first), "utf8")).not.toContain('"customType":"late-wake"');
	});

	it("releases extension work if a shutdown signal arrives during terminal stop for a restart", async () => {
		const f = createRestartTui();
		f.start(f.extension("v1", { onTerminalStop: "signal" }), { tuiMode: "fullscreen" });
		await f.wait((r) => r.some((x) => x.event === "settled"));
		const first = requireReceipt(f.read(), (r) => r.event === "start", "start");
		f.keys("/restart", "Enter");
		await f.wait((r) => r.some((x) => x.event === "shutdown"));
		expect(f.read().find((r) => r.event === "shutdown")).toMatchObject({ pid: first.pid, disposition: "release" });
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("0");
		expect(f.read().filter((r) => r.event === "start")).toHaveLength(1);
	});

	it("tells extensions whether a managed worker hands off, retires unready, or releases on exit", async () => {
		const f = createRestartTui();
		const startupTimeoutMs = 10_000;
		f.start(f.extension("v1", { holdDiscover: true, holdShutdown: true }), { startupTimeoutMs });
		await f.wait((r) => r.some((x) => x.event === "host-ready") && r.some((x) => x.event === "settled"));
		const first = requireReceipt(f.read(), (r) => r.event === "start", "start");
		expect(first.owner).toBe(first.ppid);
		expect(f.read().find((r) => r.event === "host-ready")?.accepted).toBe(true);

		writeFileSync(join(f.root, "hold-discover"), "");
		f.keys("/restart Must not run", "Enter");
		await f.wait((r) => r.some((x) => x.event === "discover-held"));
		const candidate = f.read().filter((r) => r.event === "start")[1];
		expect(candidate).toMatchObject({ owner: first.owner, sessionFile: first.sessionFile });
		expect(f.read().find((r) => r.event === "shutdown")).toMatchObject({ pid: first.pid, disposition: "handoff" });

		// Quitting a replacement that has not become ready is the user's exit, not a failed start,
		// even when its shutdown hooks are still running at the startup deadline.
		writeFileSync(join(f.root, "hold-shutdown"), "");
		f.keys("C-d");
		await f.wait((r) => r.some((x) => x.event === "shutdown-held" && x.pid === candidate.pid));
		// The launcher armed the deadline when it spawned the candidate, before the candidate's start receipt.
		const candidateAt = candidate.at;
		if (candidateAt === undefined) {
			throw new Error("Expected candidate start timestamp");
		}
		await new Promise<void>((r) => {
			setTimeout(r, Math.max(0, candidateAt + startupTimeoutMs + 500 - Date.now()));
		});
		rmSync(join(f.root, "hold-shutdown"));
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim(), `${f.screen()}\n${readFileSync(f.log, "utf8")}`).toBe("0");
		const receipts = f.read();
		expect(receipts.filter((r) => r.event === "start")).toHaveLength(2);
		expect(receipts.findLast((r) => r.event === "shutdown")).toMatchObject({
			pid: candidate.pid,
			disposition: "release",
		});
		expect(receipts.filter((r) => r.event === "host-ready" && r.pid === candidate.pid)).toEqual([
			expect.objectContaining({ accepted: false }),
		]);
		expect(receipts.filter((r) => r.event === "prompt").map((r) => r.text)).toEqual(["Seed prompt"]);
	});
});
