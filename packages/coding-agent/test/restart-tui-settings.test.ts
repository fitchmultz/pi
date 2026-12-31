import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	createRestartTui,
	extendedTestTimeout,
	hasTmux,
	isRecord,
	parseJsonObject,
	testTimeout,
	withSettledSnapshot,
} from "./restart-tui-fixture.ts";

describe("managed restart in a real TUI (also supports PI_TEST_CLI)", { skip: !hasTmux, timeout: testTimeout }, () => {
	// PIF-222: live managed restart reloads disk settings (including deleted httpIdleTimeoutMs) and survives broken JSON.
	it(
		"reloads disk settings on managed restart and falls back cleanly on invalid disk JSON",
		{ timeout: extendedTestTimeout },
		async () => {
			const f = createRestartTui();
			const server = http.createServer((_request, response) => {
				const timer = setTimeout(() => response.end("ok"), 2500);
				response.on("close", () => clearTimeout(timer));
			});
			await new Promise<void>((done) => {
				server.listen(0, "127.0.0.1", done);
			});
			const address = server.address();
			if (address === null || typeof address === "string") {
				throw new Error("Probe server did not bind");
			}
			const probeUrl = `http://127.0.0.1:${address.port}/delayed`;

			try {
				const socketPath = join(f.root, "working.sock");
				f.writeSettings({
					httpIdleTimeoutMs: 80,
					retry: { maxRetries: 2, baseDelayMs: 1000 },
				});

				f.start(f.extension("v1", { probeUrl }), {
					env: { PI_WORKING_SESSION_SOCKET: socketPath },
				});
				await f.wait(
					(rows) => rows.some((row) => row.event === "settled") && rows.some((row) => row.event === "probe"),
				);
				expect(f.read().find((row) => row.event === "probe")?.outcome).toBe("UND_ERR_HEADERS_TIMEOUT");

				// Delete httpIdleTimeoutMs and update retry + shellCommandPrefix on disk before managed restart.
				f.writeSettings({
					retry: { maxRetries: 7, baseDelayMs: 1000 },
					shellCommandPrefix: "reloaded-prefix",
				});

				await f.queueRestart({ message: "Check refreshed disk settings" });
				await f.wait(
					(rows) =>
						rows.filter((row) => row.event === "settled").length === 2 &&
						rows.filter((row) => row.event === "probe").length === 2,
				);
				const probesAfterRefresh = f.read().filter((row) => row.event === "probe");
				expect(probesAfterRefresh[1]?.outcome).toBe("ok");

				// Inspect the live replacement worker's working session to verify refreshed layers and effective settings.
				const acquirePath = join(f.root, "worker2.json");
				await withSettledSnapshot(socketPath, acquirePath, () => {
					const worker2State = parseJsonObject(readFileSync(acquirePath, "utf8"));
					if (
						!isRecord(worker2State.settings) ||
						!isRecord(worker2State.settingsLayers) ||
						!isRecord(worker2State.settingsLayers.global)
					) {
						throw new Error("Expected worker2 settings and settingsLayers.global");
					}
					expect(worker2State.settings.httpIdleTimeoutMs).toBeUndefined();
					expect(worker2State.settingsLayers.global.httpIdleTimeoutMs).toBeUndefined();
					expect(worker2State.settings.retry).toEqual({ maxRetries: 7, baseDelayMs: 1000 });
					expect(worker2State.settings.shellCommandPrefix).toBe("reloaded-prefix");
				});

				// Corrupt disk settings.json before a second restart; worker 3 must fall back cleanly and warn.
				writeFileSync(f.settingsPath, "{ invalid json");
				await f.queueRestart({ message: "Check invalid disk JSON fallback" });
				await f.wait(
					(rows) =>
						rows.filter((row) => row.event === "settled").length === 3 &&
						rows.filter((row) => row.event === "probe").length === 3,
				);
				const starts = f.read().filter((row) => row.event === "start");
				expect(starts).toHaveLength(3);
				expect(f.read().filter((row) => row.event === "probe")[2]?.outcome).toBe("ok");
				expect(f.screen()).toContain("Invalid settings file");

				f.keys("/quit", "Enter");
				await f.wait(() => existsSync(f.status));
				expect(readFileSync(f.status, "utf8").trim()).toBe("0");
			} finally {
				server.closeAllConnections();
				await new Promise<void>((done) => {
					server.close(() => done());
				});
			}
		},
	);
});
