import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createTestResourceLoader } from "./utilities.ts";

const post = "POST /v1beta/interactions";
const get = "GET /v1beta/interactions/original";
const call = { type: "function_call", id: "first", name: "read", arguments: { path: "fixture.txt" } };

type InterruptedOutcome = "stored" | 404 | 500 | "cancelled" | "abort";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRawSubmission(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) {
		throw new Error("Expected JSON object submission body");
	}
	return value;
}

function hasFunctionResult(body: Record<string, unknown>): boolean {
	if (!Array.isArray(body.input)) {
		throw new Error("Expected submission body with input array");
	}
	return body.input.some((step) => isRecord(step) && step.type === "function_result");
}

function expectedSettledRequests(outcome: Exclude<InterruptedOutcome, "abort">): string[] {
	if (outcome === "stored") {
		return [post, get, post];
	}
	if (outcome === 500) {
		return [post, get, get, post, post];
	}
	return [post, get, post, post];
}

async function respondToGet(outcome: InterruptedOutcome, res: ServerResponse): Promise<void> {
	// The lookup itself uses up the 1 ms backoff. Assert the scheduled delay, not elapsed time.
	if (outcome !== "stored") {
		await delay(5);
	}
	if (typeof outcome === "number") {
		res.writeHead(outcome, { "content-type": "application/json", "retry-after": "0" });
		res.end(JSON.stringify({ error: { code: outcome === 404 ? "not_found" : "internal" } }));
		return;
	}
	res.writeHead(200, { "content-type": "application/json" });
	const result = outcome === "stored" ? { status: "requires_action", steps: [call] } : { status: "cancelled" };
	res.end(JSON.stringify({ id: "original", ...result }));
}

function respondToPost(body: Record<string, unknown>, first: boolean, res: ServerResponse): void {
	const done = hasFunctionResult(body);
	res.writeHead(200, { "content-type": "text/event-stream" });
	const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
	let id = "replacement";
	if (done) {
		id = "answer";
	} else if (first) {
		id = "original";
	}
	const step = done ? { type: "model_output" } : { ...call, id: first ? call.id : "second", arguments: {} };
	const delta = done
		? { type: "text", text: "Done" }
		: { type: "arguments_delta", arguments: JSON.stringify(call.arguments) };
	send({ event_type: "interaction.created", interaction: { id, status: "in_progress" } });
	send({ event_type: "step.start", index: 0, step });
	send({ event_type: "step.delta", index: 0, delta });
	send({ event_type: "step.stop", index: 0 });
	if (first) {
		return;
	}
	const status = done ? "completed" : "requires_action";
	send({ event_type: "interaction.completed", interaction: { id, status } });
	res.end();
}

async function runInterruptedGeminiTurn(outcome: InterruptedOutcome) {
	const requests: string[] = [];
	const submissions: Record<string, unknown>[] = [];
	let pending: ServerResponse | undefined;
	const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		requests.push(`${req.method ?? ""} ${req.url?.split("?")[0] ?? ""}`);
		if (req.method === "GET") {
			await respondToGet(outcome, res);
			return;
		}
		const body = parseRawSubmission(await json(req));
		submissions.push(body);
		const first = submissions.length === 1;
		if (first) {
			pending = res;
		}
		respondToPost(body, first, res);
	};
	const server = createServer((req, res) => {
		void handleRequest(req, res).catch((error: unknown) => {
			res.writeHead(500);
			res.end(error instanceof Error ? error.message : String(error));
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(() => {
		server.close();
		server.closeAllConnections();
	});

	const dir = mkdtempSync(join(tmpdir(), "pi-google-retry-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("Expected TCP server address");
	}
	const baseUrl = `http://127.0.0.1:${address.port}/v1beta`;
	writeFileSync(join(dir, "fixture.txt"), "fixture result");
	const providers = { google: { baseUrl, apiKey: "test-key" } };
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers }));
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		resourceLoader: createTestResourceLoader(),
		sessionManager: SessionManager.inMemory(dir, { agentDir: dir }),
		settingsManager: SettingsManager.inMemory({
			defaultProvider: "google",
			defaultModel: "gemini-4-neon",
			retry: { baseDelayMs: 1 },
		}),
		tools: ["read"],
	});
	onTestFinished(() => session.dispose());
	expect(session.model).toMatchObject({ api: "google-interactions", baseUrl });
	const retries: AgentSessionEvent[] = [];
	const executions: string[] = [];
	let aborted: Promise<void> | undefined;
	session.subscribe((event) => {
		// Lose the terminal frame only after Pi has received an executable call.
		if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_end" && pending) {
			if (outcome === "abort") {
				aborted = session.abort();
			} else {
				pending.destroy();
			}
			pending = undefined;
		}
		if (event.type === "auto_retry_start" || event.type === "auto_retry_end") {
			retries.push(event);
		}
		if (event.type === "tool_execution_start") {
			executions.push(event.toolCallId);
		}
	});
	await session.prompt("Read fixture.txt");
	if (outcome === "abort") {
		await aborted;
	}
	return { requests, submissions, retries, executions, session };
}

it("aborts an interrupted Gemini tool turn without retrying or executing", async () => {
	const { requests, submissions, retries, executions, session } = await runInterruptedGeminiTurn("abort");
	expect(submissions[0]).toMatchObject({ model: "gemini-4-neon", stream: true, store: true, background: false });
	expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
	expect(requests).toEqual([post]);
	expect(retries).toEqual([]);
	expect(executions).toEqual([]);
});

it("settles an interrupted Gemini tool turn from the stored interaction without retrying", async () => {
	const { requests, submissions, retries, executions, session } = await runInterruptedGeminiTurn("stored");
	expect(submissions[0]).toMatchObject({ model: "gemini-4-neon", stream: true, store: true, background: false });
	expect(requests).toEqual([post, get, post]);
	expect(retries).toEqual([]);
	expect(executions).toEqual([call.id]);
	expect(submissions.at(-1)).toMatchObject({
		previous_interaction_id: "original",
		input: [{ type: "function_result", call_id: call.id, result: [{ type: "text", text: "fixture result" }] }],
	});
	expect(session.getLastAssistantText()).toBe("Done");
});

it.each([404, 500, "cancelled"] as const)(
	"settles an interrupted Gemini tool turn by retrying without another prompt (%s)",
	async (outcome) => {
		const { requests, submissions, retries, executions, session } = await runInterruptedGeminiTurn(outcome);
		expect(submissions[0]).toMatchObject({ model: "gemini-4-neon", stream: true, store: true, background: false });
		expect(requests).toEqual(expectedSettledRequests(outcome));
		expect(retries).toMatchObject([
			{ type: "auto_retry_start", attempt: 1, delayMs: 0 },
			{ type: "auto_retry_end", success: true },
		]);
		expect(submissions[1].input).toEqual(submissions[0].input);
		expect(executions).toEqual(["second"]);
		expect(submissions.at(-1)).toMatchObject({
			previous_interaction_id: "replacement",
			input: [{ type: "function_result", call_id: "second", result: [{ type: "text", text: "fixture result" }] }],
		});
		expect(session.getLastAssistantText()).toBe("Done");
	},
);
