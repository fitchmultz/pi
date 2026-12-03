import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Usage } from "../packages/ai/src/types.ts";
import type { SessionEntry, SessionHeader, UsageEntry } from "../packages/coding-agent/src/core/session-manager.ts";

const script = fileURLToPath(new URL("./cost.ts", import.meta.url));
const today = new Date().toISOString().slice(0, 10);
const recent = `${today}T00:00:00.000Z`;
const old = "2020-01-01T00:00:00.000Z";
const usage: Usage = {
	input: 10,
	output: 20,
	cacheRead: 60,
	cacheWrite: 30,
	totalTokens: 120,
	cost: { input: 0.125, output: 0.25, cacheRead: 0.25, cacheWrite: 0.375, total: 1 },
};

function assistant(
	id: string,
	options: { timestamp?: string; model?: string; durationMs?: number } = {},
): SessionEntry {
	const { timestamp = recent, model = "example", durationMs } = options;
	return {
		type: "message",
		id,
		parentId: null,
		timestamp,
		message: {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model,
			usage,
			stopReason: "stop",
			timestamp: Date.parse(timestamp),
			durationMs,
		} satisfies AssistantMessage,
	};
}

function fixture(profile = ".pi/agent") {
	const home = mkdtempSync(join(tmpdir(), "pi-cost-"));
	const root = join(home, profile);
	return {
		cleanup: () => rmSync(home, { recursive: true, force: true }),
		write(relativePath: string, header: Omit<SessionHeader, "type" | "version">, entries: SessionEntry[]) {
			const path = join(root, "sessions", relativePath);
			mkdirSync(dirname(path), { recursive: true });
			const lines = [{ ...header, type: "session", version: 3 }, ...entries].map((entry) => JSON.stringify(entry));
			writeFileSync(path, `${lines.join("\n")}\n`);
			return path;
		},
		run(...args: string[]) {
			return execFileSync(process.execPath, [script, ...args], {
				encoding: "utf8",
				env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: root, TZ: "UTC" },
			});
		},
	};
}

test("reports multiple working directories and nested child runs unless excluded", (t) => {
	const { write, run, cleanup } = fixture("profile");
	t.after(cleanup);
	write("--work-one--/main.jsonl", { id: "main", cwd: "/work/one", timestamp: recent }, [assistant("main")]);
	write("--work-two--/main.jsonl", { id: "other", cwd: "/work/two", timestamp: recent }, [assistant("other")]);
	write("agent-runs/main/child/nested/session.jsonl", { id: "child", cwd: "/work/one", timestamp: recent }, [
		assistant("child", { model: "child-model" }),
	]);

	assert.partialDeepStrictEqual(JSON.parse(run("--json")), {
		days: [{ day: today, total: { requests: 3 } }],
		total: { requests: 3, timedRequests: 0, endToEndOutputTokensPerSecond: null },
		providers: [{ provider: "anthropic", models: [{ model: "child-model" }, { model: "example" }] }],
	});
	assert.partialDeepStrictEqual(JSON.parse(run("--no-subagents", "--json")), { total: { requests: 2 } });
	assert.partialDeepStrictEqual(JSON.parse(run("--dir", "/work/one", "--json")), { total: { requests: 2 } });
	assert.partialDeepStrictEqual(JSON.parse(run("-d", "/work/two", "--json")), { total: { requests: 1 } });
	assert.match(run("--by-model"), /anthropic\/child-model/);
});

test("filters resumed journals by modification time and individual entries by date", (t) => {
	const { write, run, cleanup } = fixture();
	t.after(cleanup);
	const yesterday = new Date(Date.parse(recent) - 86_400_000).toISOString();
	write("--work-one--/2020-01-01T00-00-00-000Z_resumed.jsonl", { id: "resumed", cwd: "/work/one", timestamp: old }, [
		assistant("old", { timestamp: old }),
		assistant("yesterday", { timestamp: yesterday }),
		assistant("today"),
	]);
	const stale = write(
		"--work-one--/2020-01-01T00-00-00-000Z_stale.jsonl",
		{ id: "stale", cwd: "/work/one", timestamp: recent },
		[assistant("stale")],
	);
	utimesSync(stale, new Date(old), new Date(old));

	assert.match(run("-d", "/work/one", "-n", "2"), /GRAND TOTAL:.*\$2\.0000/);
	assert.partialDeepStrictEqual(JSON.parse(run("--days", "2", "--json")), {
		days: [
			{ day: yesterday.slice(0, 10), total: { requests: 1 } },
			{ day: today, total: { requests: 1 } },
		],
		total: { requests: 2 },
	});
});

test("counts standalone usage once and uses only timed requests for response rate", (t) => {
	const { write, run, cleanup } = fixture();
	t.after(cleanup);
	const turn = assistant("assistant", { durationMs: 1_000 });
	const warm: UsageEntry = {
		type: "usage",
		kind: "cache_warm",
		id: "warm",
		parentId: "assistant",
		timestamp: recent,
		provider: "anthropic",
		model: "example",
		usage,
		durationMs: 3_000,
	};
	const parentSession = write(
		`--work-one--/${today}T00-00-00-000Z_main.jsonl`,
		{ id: "main", cwd: "/work/one", timestamp: recent },
		[turn, warm],
	);
	assert.match(run("-d", "/work/one", "-n", "2"), /GRAND TOTAL:.*\$2\.0000/);

	write("agent-runs/main/child/session.jsonl", { id: "child", cwd: "/work/one", timestamp: recent, parentSession }, [
		turn,
		warm,
		assistant("untimed"),
	]);
	assert.partialDeepStrictEqual(JSON.parse(run("--json")), {
		total: {
			requests: 3,
			tokens: { input: 30, output: 60, cacheRead: 180, cacheWrite: 90 },
			cacheHitPercent: 60,
			cost: { input: 0.375, output: 0.75, cacheRead: 0.75, cacheWrite: 1.125, total: 3 },
			timedRequests: 2,
			endToEndOutputTokensPerSecond: 10,
		},
	});
});
