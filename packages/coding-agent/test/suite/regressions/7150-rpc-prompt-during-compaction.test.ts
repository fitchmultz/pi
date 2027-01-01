import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PromptDisposition } from "../../../src/core/agent-session.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

describe("issue #7150: RPC prompt during manual compaction", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("rejects an idle-only prompt but accepts and preserves a default RPC prompt", async () => {
		let markCompactionStarted = () => {};
		const compactionStarted = new Promise<void>((resolve) => {
			markCompactionStarted = resolve;
		});
		let releaseCompaction = () => {};
		const compactionReleased = new Promise<void>((resolve) => {
			releaseCompaction = resolve;
		});

		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						markCompactionStarted();
						await compactionReleased;
						return {
							compaction: {
								summary: "manual compacted",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);

		const timestamp = Date.now();
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "old user message" }],
			timestamp: timestamp - 1000,
		});
		harness.sessionManager.appendMessage(
			fauxAssistantMessage("old assistant response", { timestamp: timestamp - 500 }),
		);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		harness.setResponses([fauxAssistantMessage("probe response")]);

		const compactPromise = harness.session.compact();
		await compactionStarted;

		const rejected = "Idle-only probe";
		const accepted = "Queued RPC probe";
		const rejectedReceipt = vi.fn<(disposition: PromptDisposition) => void>();
		const acceptedReceipt = vi.fn<(disposition: PromptDisposition) => void>();
		const origin = { kind: "client" } as const;
		try {
			await expect(
				harness.session.prompt(rejected, {
					source: "rpc",
					origin,
					rejectWhenBusy: true,
					preflightResult: rejectedReceipt,
				}),
			).rejects.toThrow("compaction is in progress");
			expect(rejectedReceipt).not.toHaveBeenCalled();
			expect(harness.session.pendingMessageCount).toBe(0);

			await harness.session.prompt(accepted, {
				source: "rpc",
				origin,
				preflightResult: acceptedReceipt,
			});
			expect(acceptedReceipt.mock.calls).toEqual([["queued"]]);
			expect(harness.session.getSteeringMessages()).toEqual([accepted]);
			expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		} finally {
			releaseCompaction();
			await compactPromise;
			await harness.session.waitForSettled();
		}

		const persistedUserMessages = harness.sessionManager
			.getEntries()
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []));

		expect(acceptedReceipt.mock.calls).toEqual([["queued"]]);
		expect(persistedUserMessages.map(getMessageText)).toEqual(["old user message", accepted]);
		expect(persistedUserMessages.at(-1)?.origin).toEqual(origin);
		expect(harness.session.pendingMessageCount).toBe(0);
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(harness.session.getLastAssistantText()).toBe("probe response");
	});
});
