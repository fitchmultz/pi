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
			...(durationMs !== undefined ? { durationMs } : {}),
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

await test("reports multiple working directories and nested child runs unless excluded", (t) => {
	const f = fixture("profile");
	t.after(f.cleanup);
	f.write("--work-one--/main.jsonl", { id: "main", cwd: "/work/one", timestamp: recent }, [assistant("main")]);
	f.write("--work-two--/main.jsonl", { id: "other", cwd: "/work/two", timestamp: recent }, [assistant("other")]);
	f.write("agent-runs/main/child/nested/session.jsonl", { id: "child", cwd: "/work/one", timestamp: recent }, [
		assistant("child", { model: "child-model" }),
	]);
	f.write("subagent-runs/legacy/child/session.jsonl", { id: "legacy", cwd: "/work/one", timestamp: recent }, [
		assistant("legacy", { model: "child-model" }),
	]);
	f.write(
		"--work-one--/main/81eb1e0d-8b0d-403d-891e-78f296a870c1/run-0/session.jsonl",
		{ id: "legacy-local", cwd: "/work/one", timestamp: recent },
		[assistant("legacy-local", { model: "child-model" })],
	);

	assert.partialDeepStrictEqual(JSON.parse(f.run("--no-subagents", "--json")), { total: { requests: 2 } });
	assert.partialDeepStrictEqual(JSON.parse(f.run("--json")), {
		days: [{ day: today, total: { requests: 5 } }],
		total: { requests: 5, timedRequests: 0, endToEndOutputTokensPerSecond: null },
		providers: [{ provider: "anthropic", models: [{ model: "child-model" }, { model: "example" }] }],
	});
	assert.partialDeepStrictEqual(JSON.parse(f.run("--dir", "/work/one", "--json")), { total: { requests: 4 } });
	assert.partialDeepStrictEqual(JSON.parse(f.run("-d", "/work/two", "--json")), { total: { requests: 1 } });
	assert.match(f.run("--by-model"), /anthropic\/child-model/);
});

await test("filters resumed journals by modification time and individual entries by date", (t) => {
	const f = fixture();
	t.after(f.cleanup);
	const yesterday = new Date(Date.parse(recent) - 86_400_000).toISOString();
	f.write("--work-one--/2020-01-01T00-00-00-000Z_resumed.jsonl", { id: "resumed", cwd: "/work/one", timestamp: old }, [
		assistant("old", { timestamp: old }),
		assistant("yesterday", { timestamp: yesterday }),
		assistant("today"),
	]);
	const stale = f.write(
		"--work-one--/2020-01-01T00-00-00-000Z_stale.jsonl",
		{ id: "stale", cwd: "/work/one", timestamp: recent },
		[assistant("stale")],
	);
	utimesSync(stale, new Date(old), new Date(old));

	assert.match(f.run("-d", "/work/one", "-n", "2"), /GRAND TOTAL:.*\$2\.0000/);
	assert.partialDeepStrictEqual(JSON.parse(f.run("--days", "2", "--json")), {
		days: [
			{ day: yesterday.slice(0, 10), total: { requests: 1 } },
			{ day: today, total: { requests: 1 } },
		],
		total: { requests: 2 },
	});
});

await test("counts standalone usage once and uses only timed requests for response rate", (t) => {
	const f = fixture();
	t.after(f.cleanup);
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
	const parentSession = f.write(
		`--work-one--/${today}T00-00-00-000Z_main.jsonl`,
		{ id: "main", cwd: "/work/one", timestamp: recent },
		[turn, warm],
	);
	assert.match(f.run("-d", "/work/one", "-n", "2"), /GRAND TOTAL:.*\$2\.0000/);

	f.write("agent-runs/main/child/session.jsonl", { id: "child", cwd: "/work/one", timestamp: recent, parentSession }, [
		turn,
		warm,
		assistant("untimed"),
	]);
	assert.partialDeepStrictEqual(JSON.parse(f.run("--json")), {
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

await test("counts tool and summary usage without treating tool runtime as response duration", (t) => {
	const f = fixture();
	t.after(f.cleanup);
	f.write("--work-one--/main.jsonl", { id: "main", cwd: "/work/one", timestamp: recent }, [
		assistant("assistant", { durationMs: 1_000 }),
		{
			type: "message",
			id: "tool",
			parentId: "assistant",
			timestamp: recent,
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "codemode",
				content: [],
				isError: false,
				timestamp: Date.parse(recent),
				durationMs: 3_000,
				usage,
			},
		},
		{
			type: "compaction",
			id: "compact",
			parentId: "tool",
			timestamp: recent,
			summary: "Earlier context",
			firstKeptEntryId: "tool",
			tokensBefore: 300,
			usage,
			providerSummary: { provider: "anthropic", model: "example", api: "anthropic-messages", seconds: 2, usage },
		},
		{
			type: "branch_summary",
			id: "branch",
			parentId: "compact",
			timestamp: recent,
			fromId: "tool",
			summary: "Other branch",
			usage,
		},
	]);

	assert.partialDeepStrictEqual(JSON.parse(f.run("--json")), {
		total: {
			requests: 4,
			tokens: { input: 40, output: 80, cacheRead: 240, cacheWrite: 120 },
			cost: { total: 4 },
			timedRequests: 1,
			endToEndOutputTokensPerSecond: 20,
		},
		providers: [
			{ provider: "anthropic", requests: 1 },
			{ provider: "Tools/summaries", requests: 3, timedRequests: 0, cost: { total: 3 } },
		],
	});
});

await test("scopes copied fork usage to the original working directory", (t) => {
	const f = fixture();
	t.after(f.cleanup);
	const inherited = assistant("parent", { model: "parent-model" });
	const parentSession = f.write("--work-one--/parent.jsonl", { id: "parent", cwd: "/work/one", timestamp: recent }, [
		inherited,
	]);
	f.write(
		"agent-runs/parent/child/session.jsonl",
		{ id: "child", cwd: "/work/two", timestamp: recent, parentSession },
		[inherited, assistant("child", { model: "child-model" })],
	);

	assert.partialDeepStrictEqual(JSON.parse(f.run("--json")), { total: { requests: 2, cost: { total: 2 } } });
	const scopedCases: readonly (readonly [string, string])[] = [
		["/work/one", "parent-model"],
		["/work/two", "child-model"],
	];
	for (const [cwd, model] of scopedCases) {
		assert.partialDeepStrictEqual(JSON.parse(f.run("--dir", cwd, "--json")), {
			total: { requests: 1, cost: { total: 1 } },
			providers: [{ models: [{ model }] }],
		});
	}
});
