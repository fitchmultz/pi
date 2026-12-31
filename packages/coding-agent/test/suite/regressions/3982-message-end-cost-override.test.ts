import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness } from "../harness.ts";

describe("regression #3982: message_end cost override", () => {
	it("emits and persists finalized assistant usage cost replaced by an extension", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-cost-override-"));
		onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
		const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
		const harness = await createHarness({
			sessionManager,
			extensionFactories: [
				(pi) => {
					pi.on("message_end", (event) => {
						if (event.message.role !== "assistant") return;

						return {
							message: {
								...event.message,
								usage: {
									...event.message.usage,
									cost: {
										...event.message.usage.cost,
										total: 0.123,
									},
								},
							},
						};
					});
				},
			],
		});
		onTestFinished(harness.cleanup);
		harness.setResponses([fauxAssistantMessage("hello")]);

		await harness.session.prompt("hi");

		const persisted = SessionManager.open(sessionManager.getSessionFile()!).buildSessionContext().messages;
		const emitted = harness.eventsOfType("message_end").map((event) => event.message);
		for (const messages of [harness.session.messages, emitted, persisted]) {
			expect(messages.find((message) => message.role === "assistant")).toMatchObject({
				usage: { cost: { total: 0.123 } },
			});
		}
	});
});
