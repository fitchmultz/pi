import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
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

interface Submission {
	input: { type: string }[];
	previous_interaction_id?: string;
}

it.each(["stored", 404, 500, "cancelled", "abort"] as const)(
	"settles an interrupted Gemini tool turn without another prompt (%s)",
	async (outcome) => {
		const requests: string[] = [];
		const submissions: Submission[] = [];
		let pending: ServerResponse | undefined;
		const server = createServer(async (req, res) => {
			requests.push(`${req.method} ${req.url?.split("?")[0]}`);
			if (req.method === "GET") {
				// The lookup itself uses up the 1 ms backoff. Assert the scheduled delay, not elapsed time.
				if (outcome !== "stored") await delay(5);
				if (typeof outcome === "number") {
					res.writeHead(outcome, { "content-type": "application/json", "retry-after": "0" });
					res.end(JSON.stringify({ error: { code: outcome === 404 ? "not_found" : "internal" } }));
				} else {
					res.writeHead(200, { "content-type": "application/json" });
					const result =
						outcome === "stored" ? { status: "requires_action", steps: [call] } : { status: "cancelled" };
					res.end(JSON.stringify({ id: "original", ...result }));
				}
				return;
			}
			const body = (await json(req)) as Submission;
			submissions.push(body);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
			const first = submissions.length === 1;
			const done = body.input.some((step) => step.type === "function_result");
			const id = done ? "answer" : first ? "original" : "replacement";
			const step = done ? { type: "model_output" } : { ...call, id: first ? call.id : "second", arguments: {} };
			const delta = done
				? { type: "text", text: "Done" }
				: { type: "arguments_delta", arguments: JSON.stringify(call.arguments) };
			if (first) pending = res;
			send({ event_type: "interaction.created", interaction: { id, status: "in_progress" } });
			send({ event_type: "step.start", index: 0, step });
			send({ event_type: "step.delta", index: 0, delta });
			send({ event_type: "step.stop", index: 0 });
			if (first) return;
			const status = done ? "completed" : "requires_action";
			send({ event_type: "interaction.completed", interaction: { id, status } });
			res.end();
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		onTestFinished(() => {
			server.close();
			server.closeAllConnections();
		});

		const dir = mkdtempSync(join(tmpdir(), "pi-google-retry-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta`;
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
				if (outcome === "abort") aborted = session.abort();
				else pending.destroy();
				pending = undefined;
			}
			if (event.type === "auto_retry_start" || event.type === "auto_retry_end") retries.push(event);
			if (event.type === "tool_execution_start") executions.push(event.toolCallId);
		});
		await session.prompt("Read fixture.txt");
		expect(submissions[0]).toMatchObject({ model: "gemini-4-neon", stream: true, store: true, background: false });
		if (outcome === "abort") {
			await aborted;
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
			expect(requests).toEqual([post]);
			expect(retries).toEqual([]);
			expect(executions).toEqual([]);
			return;
		}

		if (outcome === "stored") {
			expect(retries).toEqual([]);
			expect(requests).toEqual([post, get, post]);
		} else {
			expect(retries).toMatchObject([
				{ type: "auto_retry_start", attempt: 1, delayMs: 0 },
				{ type: "auto_retry_end", success: true },
			]);
			expect(requests).toEqual(outcome === 500 ? [post, get, get, post, post] : [post, get, post, post]);
			expect(submissions[1].input).toEqual(submissions[0].input);
		}
		const callId = outcome === "stored" ? call.id : "second";
		expect(executions).toEqual([callId]);
		expect(submissions.at(-1)).toMatchObject({
			previous_interaction_id: outcome === "stored" ? "original" : "replacement",
			input: [{ type: "function_result", call_id: callId, result: [{ type: "text", text: "fixture result" }] }],
		});
		expect(session.getLastAssistantText()).toBe("Done");
	},
);
