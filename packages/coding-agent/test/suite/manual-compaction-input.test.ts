import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { ExtensionAPI, ExtensionContext } from "../../src/core/extensions/index.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { writeWorkingSession } from "../../src/core/working-session.ts";
import { createHarness, getMessageText, getUserTexts, type Harness } from "./harness.ts";
import { createTestInteractiveView } from "./ui-harness.ts";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";

async function savePausedInputSnapshot(
	session: AgentSession,
	file: string,
	entries: "journal" | "inline",
	legacy: boolean,
) {
	const hold = await session.acquireWorkingSession({ requireIdle: true, entries });
	try {
		expect(hold.sleepReady).toBe(true);
		expect(Boolean(hold.state.journal)).toBe(entries === "journal");
		hold.assertHeld();
		if (legacy) {
			// Older snapshots stored the same paused inputs without the sender field.
			for (const input of hold.state.compactionInputs ?? []) {
				if (input.kind === "user") {
					delete input.options.origin;
				} else {
					delete input.payload.message.origin;
				}
			}
		}
		writeWorkingSession(file, hold.state);
		hold.assertHeld();
	} finally {
		await hold.release();
	}
}

describe("manual compaction input", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("keeps compaction_end steering in order in the first request and follow-ups separate (PIF-494)", async () => {
		const harness = await createManualCompactionHarness();
		let firstRequestTail: string[] = [];
		harness.appendResponses([
			(context) => {
				firstRequestTail = context.messages
					.filter((message) => message.role === "user")
					.slice(-2)
					.map(getMessageText);
				return fauxAssistantMessage("held response");
			},
			fauxAssistantMessage("first follow-up response"),
			fauxAssistantMessage("second follow-up response"),
		]);
		const submissions: Promise<unknown>[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_start") {
				submissions.push(harness.session.prompt("held", { streamingBehavior: "followUp" }));
			} else if (event.type === "compaction_end") {
				submissions.push(harness.session.prompt("implicit steer"));
				submissions.push(harness.session.prompt("explicit follow-up", { streamingBehavior: "followUp" }));
				submissions.push(harness.session.followUp("queued follow-up"));
			}
		});
		await harness.session.compact();
		await Promise.all(submissions);
		await harness.session.waitForSettled();

		expect(firstRequestTail).toEqual(["held", "implicit steer"]);
		expect(getUserTexts(harness).slice(-4)).toEqual([
			"held",
			"implicit steer",
			"explicit follow-up",
			"queued follow-up",
		]);
	});

	it("keeps restored editor compaction input in order without assuming a human sender (PIF-494)", async () => {
		const compacting = Promise.withResolvers<undefined>();
		const releaseCompaction = Promise.withResolvers<undefined>();
		const harness = await createManualCompactionHarness(undefined, async () => {
			compacting.resolve(undefined);
			await releaseCompaction.promise;
		});
		const hold = await harness.session.acquireWorkingSession();
		await hold.release();
		harness.session.restoreWorkingSession({
			...hold.state,
			mode: {
				kind: "tui",
				data: {
					tuiMode: "regular",
					pendingUserInputs: [],
					compactionQueuedMessages: [
						{ text: "first restored", mode: "steer" },
						{ text: "second restored", mode: "steer", origin: { kind: "human" } },
					],
					draft: "",
					compactView: false,
					toolOutputExpanded: false,
				},
			},
		});
		const tui = await createTestInteractiveView(harness);
		await tui.rebind();
		harness.appendResponses([
			fauxAssistantMessage("first"),
			fauxAssistantMessage("second"),
			fauxAssistantMessage("third"),
		]);
		const compact = harness.session.compact();
		await compacting.promise;
		await tui.submit("new editor prompt");
		releaseCompaction.resolve(undefined);
		await compact;
		await harness.session.waitForSettled();

		expect(getUserTexts(harness).slice(-3)).toEqual(["first restored", "second restored", "new editor prompt"]);
		expect(
			harness.session.messages
				.filter((message) => message.role === "user")
				.slice(-3)
				.map(({ origin }) => origin),
		).toEqual([{ kind: "unknown" }, { kind: "human" }, { kind: "human" }]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("rechecks manual compaction after an input hook, without running the hook again", async () => {
		const preparing = Promise.withResolvers<undefined>();
		const releaseInput = Promise.withResolvers<undefined>();
		const compacting = Promise.withResolvers<undefined>();
		const releaseCompaction = Promise.withResolvers<undefined>();
		const observedCompaction: boolean[] = [];
		let inputCalls = 0;
		const input = async () => {
			inputCalls++;
			preparing.resolve(undefined);
			await releaseInput.promise;
			return { action: "transform" as const, text: "prepared prompt", attachments: [] };
		};
		const harness = await createManualCompactionHarness(
			(pi) => {
				pi.on("input", (event) => (event.text === "pending prompt" ? input() : undefined));
			},
			async () => {
				compacting.resolve(undefined);
				await releaseCompaction.promise;
			},
		);
		harness.appendResponses([
			() => {
				observedCompaction.push(harness.session.isManuallyCompacting);
				return fauxAssistantMessage("answer");
			},
		]);
		const pending = harness.session.prompt("pending prompt", {
			streamingBehavior: "followUp",
			attachments: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }],
		});
		await preparing.promise;
		const compact = harness.session.compact();
		await compacting.promise;
		releaseInput.resolve(undefined);
		await pending;
		expect(harness.session.getQueuedUserPrompts().followUp).toEqual([
			{ text: "prepared prompt", images: [], origin: { kind: "human" } },
		]);
		releaseCompaction.resolve(undefined);
		await compact;
		await harness.session.waitForSettled();

		expect(observedCompaction).toEqual([false]);
		expect(inputCalls).toBe(1);
		expect(getUserTexts(harness).at(-1)).toBe("prepared prompt");
	});

	it("rejects an idle-only prompt when manual compaction starts during input preparation", async () => {
		const inInput = Promise.withResolvers<undefined>();
		const inCompaction = Promise.withResolvers<undefined>();
		const releaseInput = Promise.withResolvers<undefined>();
		const releaseCompaction = Promise.withResolvers<undefined>();
		const harness = await createManualCompactionHarness(
			(pi) => {
				pi.on("input", async (event) => {
					if (event.text === "unaccepted prompt") {
						inInput.resolve(undefined);
						await releaseInput.promise;
					}
				});
			},
			async () => {
				inCompaction.resolve(undefined);
				await releaseCompaction.promise;
			},
		);
		const { session } = harness;
		const prompt = session
			.prompt("unaccepted prompt", { rejectWhenBusy: true })
			.catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
		await inInput.promise;
		const compaction = session.compact();
		await inCompaction.promise;
		try {
			releaseInput.resolve(undefined);
			expect(await prompt).toContain("Cannot submit a prompt while compaction is in progress");
			expect(session.hasPendingMessages).toBe(false);
		} finally {
			releaseCompaction.resolve(undefined);
			await compaction;
			await session.waitForSettled();
		}
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("stops a recovery run without waiting for held input or repeating its hook", async () => {
		const inInput = Promise.withResolvers<undefined>();
		const releaseInput = Promise.withResolvers<undefined>();
		const inCompaction = Promise.withResolvers<undefined>();
		const releaseCompaction = Promise.withResolvers<undefined>();
		const retryAdmitted = Promise.withResolvers<undefined>();
		let inputCalls = 0;
		const harness = await createManualCompactionHarness(
			(pi) => {
				pi.on("input", async (event) => {
					if (event.text === "slow held input") {
						inputCalls++;
						inInput.resolve(undefined);
						await releaseInput.promise;
						return { action: "transform", text: "prepared slow input" };
					}
				});
			},
			async () => {
				inCompaction.resolve(undefined);
				await releaseCompaction.promise;
			},
		);
		const { session } = harness;
		const compact = session.compact().catch((error: unknown) => error);
		await inCompaction.promise;
		await session.prompt("slow held input", { streamingBehavior: "followUp" });
		const stopCompaction = session.abort();
		releaseCompaction.resolve(undefined);
		await stopCompaction;
		expect(await compact).toMatchObject({ message: "Compaction cancelled" });

		harness.setResponses([fauxAssistantMessage("explicit answer"), fauxAssistantMessage("held answer")]);
		const firstRecovery = session.prompt("stop this recovery");
		await inInput.promise;
		try {
			await session.abort();
			await firstRecovery;
			expect(session.getFollowUpMessages()).toEqual(["slow held input"]);
			expect(harness.faux.state.callCount).toBe(2);
			const retry = session.prompt("recover now", { preflightResult: () => retryAdmitted.resolve(undefined) });
			await retryAdmitted.promise;
			releaseInput.resolve(undefined);
			await retry;
			await session.waitForSettled();

			expect(getUserTexts(harness).slice(-2)).toEqual(["recover now", "prepared slow input"]);
			expect(inputCalls).toBe(1);
			expect(session.hasPendingMessages).toBe(false);
		} finally {
			releaseInput.resolve(undefined);
		}
	});

	it("returns the head prompt and its attachment on Alt+Up during manual queue preflight", async () => {
		const inInput = Promise.withResolvers<undefined>();
		const releaseInput = Promise.withResolvers<undefined>();
		const harness = await createManualCompactionHarness((pi) => {
			pi.on("input", async (event) => {
				if (event.text !== "editable caption") {
					return;
				}
				inInput.resolve(undefined);
				await releaseInput.promise;
			});
		});
		const tui = await createTestInteractiveView(harness);
		const image = { type: "image" as const, mimeType: "image/png", data: TINY_PNG_BASE64 };
		harness.appendResponses([fauxAssistantMessage("unexpected response")]);
		const accepted: Promise<void>[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_start") {
				accepted.push(
					harness.session.prompt("editable caption", { streamingBehavior: "steer", attachments: [image] }),
				);
			}
		});

		await harness.session.compact();
		await Promise.all(accepted);
		await inInput.promise;
		const editable = harness.session.getQueuedUserPrompts();
		tui.view.defaultEditor.handleInput("\x1b[1;3A");
		releaseInput.resolve(undefined);
		await harness.session.waitForSettled();

		expect(editable.steering).toEqual([{ text: "editable caption", images: [image], origin: { kind: "human" } }]);
		expect(tui.view.defaultEditor.getText()).toBe("[image #1]\neditable caption");
		expect(getUserTexts(harness)).not.toContain("editable caption");
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.session.hasPendingMessages).toBe(false);
	});

	it("keeps the unsent manual queue editable if its provider credential is removed before dispatch", async () => {
		const harness = await createManualCompactionHarness();
		const image = { type: "image" as const, mimeType: "image/png", data: TINY_PNG_BASE64 };
		const accepted: Promise<void>[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_start") {
				accepted.push(
					harness.session.prompt("unsent caption", { streamingBehavior: "steer", attachments: [image] }),
				);
				accepted.push(harness.session.prompt("unsent follow-up", { streamingBehavior: "followUp" }));
			}
		});
		const provider = harness.getModel().provider;
		await harness.authStorage.delete(provider);
		harness.session.modelRuntime.unregisterProvider(provider);
		await harness.session.modelRuntime.refresh({ allowNetwork: false });
		await harness.session.compact();
		await Promise.all(accepted);
		await harness.session.waitForSettled();

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.session.getQueuedUserPrompts()).toEqual({
			steering: [{ text: "unsent caption", images: [image], origin: { kind: "human" } }],
			followUp: [{ text: "unsent follow-up", origin: { kind: "human" } }],
		});
		expect(harness.session.clearQueue("user")).toEqual({
			steering: ["unsent caption"],
			followUp: ["unsent follow-up"],
		});
		expect(harness.session.hasPendingMessages).toBe(false);
	});

	it.each([
		["mixed", "journal"],
		["custom only", "inline"],
		["failed preflight", "journal"],
		["legacy mixed", "journal"],
		["legacy failed preflight", "journal"],
	] as const)("recovers paused %s input after saving a sleep snapshot (%s)", async (cause, entries) => {
		const dir = mkdtempSync(join(realpathSync(tmpdir()), "pi-compaction-capture-"));
		const enteredCompaction = Promise.withResolvers<undefined>();
		const releaseCompaction = Promise.withResolvers<undefined>();
		const image = { type: "image" as const, mimeType: "image/png", data: TINY_PNG_BASE64 };
		const report = {
			customType: "report",
			content: "held report",
			display: true,
			details: { taskId: 7 },
			followUpKey: "report-7",
			origin: { kind: "agent", name: "reviewer" } as const,
		};
		const captionOrigin = { kind: "automation", name: "scheduler" } as const;
		const inputRoutes: unknown[] = [];
		const source = cause === "legacy mixed" ? "extension" : "rpc";
		const captionRoute = [source, "steer", captionOrigin];
		const hasUser = cause !== "custom only";
		const failed = cause.endsWith("failed preflight");
		const legacy = cause.startsWith("legacy ");
		const restoredCaptionOrigin = legacy ? { kind: source === "rpc" ? "client" : "extension" } : captionOrigin;
		try {
			const harness = await createManualCompactionHarness(
				(pi) => {
					pi.on("input", (event) => {
						if (event.text === "held caption") {
							inputRoutes.push([event.source, event.streamingBehavior, event.origin]);
							return { action: "transform", text: "prepared caption", attachments: [image] };
						}
					});
				},
				async () => {
					enteredCompaction.resolve(undefined);
					await releaseCompaction.promise;
				},
				SessionManager.create(dir, dir, { agentDir: dir }),
			);
			const { session } = harness;
			const provider = harness.getModel().provider;
			const configuration = session.modelRuntime.getRegisteredProviderConfig(provider);
			assert(configuration, "Missing faux provider configuration");
			const compact = session.compact().then(
				() => "completed",
				(error: unknown) => String(error),
			);
			await enteredCompaction.promise;
			if (hasUser) {
				await session.prompt("held caption", {
					source,
					origin: captionOrigin,
					attachments: failed ? undefined : [image],
				});
				await session.followUp("held follow-up");
			}
			await session.sendCustomMessage(report, { triggerTurn: true, deliverAs: "followUp" });
			if (failed) {
				await harness.authStorage.delete(provider);
				session.modelRuntime.unregisterProvider(provider);
				await session.modelRuntime.refresh({ allowNetwork: false });
			}
			const stop = failed ? undefined : session.abort();
			releaseCompaction.resolve(undefined);
			expect(await compact).toMatch(failed ? /completed/ : /cancelled/i);
			await stop;
			await session.waitForSettled();
			const pendingPrompts = session.getQueuedUserPrompts();
			expect(pendingPrompts.steering).toEqual(
				hasUser
					? [{ text: failed ? "prepared caption" : "held caption", images: [image], origin: captionOrigin }]
					: [],
			);
			expect(session.hasPendingMessages).toBe(true);
			expect(inputRoutes).toEqual(failed ? [captionRoute] : []);

			const file = join(dir, "sleep.json");
			await savePausedInputSnapshot(session, file, entries, legacy);
			const { modelRuntime, resourceLoader } = session;
			await session.dispose();
			if (failed) {
				modelRuntime.registerProvider(provider, configuration);
				await modelRuntime.refresh({ allowNetwork: false });
			}
			const { session: restored } = await createAgentSession({ workingSession: file, modelRuntime, resourceLoader });
			try {
				await restored.bindExtensions({});
				expect(restored.hasPendingMessages).toBe(true);
				const expectedPrompts = legacy
					? {
							steering: pendingPrompts.steering.map((prompt) => ({ ...prompt, origin: restoredCaptionOrigin })),
							followUp: pendingPrompts.followUp.map((prompt) => ({ ...prompt, origin: { kind: "unknown" } })),
						}
					: pendingPrompts;
				expect(restored.getQueuedUserPrompts()).toEqual(expectedPrompts);
				expect(harness.faux.state.callCount).toBe(2);
				harness.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("response")));
				await restored.sendCustomMessage(
					{ customType: "background", content: "unrelated wake", display: true },
					{ triggerTurn: true },
				);
				expect(restored.getQueuedUserPrompts()).toEqual(expectedPrompts);
				expect(restored.messages.some((message) => getMessageText(message) === "held report")).toBe(false);
				await restored.prompt("explicit prompt");
				await restored.waitForSettled();

				const expected = hasUser
					? ["unrelated wake", "explicit prompt", "prepared caption", "held follow-up", "held report"]
					: ["unrelated wake", "explicit prompt", "held report"];
				expect(restored.messages.map(getMessageText).filter((value) => expected.includes(value))).toEqual(expected);
				expect(restored.messages.find((message) => getMessageText(message) === "held report")).toMatchObject({
					...report,
					origin: legacy ? { kind: "unknown" } : report.origin,
				});
				const captions = restored.messages
					.filter((message) => message.role === "user")
					.filter((message) => getMessageText(message) === "prepared caption")
					.map(({ content, origin }) => ({ content, origin }));
				expect(captions).toEqual(
					hasUser
						? [{ content: [{ type: "text", text: "prepared caption" }, image], origin: restoredCaptionOrigin }]
						: [],
				);
				expect(inputRoutes).toEqual(
					hasUser ? [failed ? captionRoute : [source, "steer", restoredCaptionOrigin]] : [],
				);
				expect(restored.hasPendingMessages).toBe(false);
			} finally {
				await restored.dispose();
			}
		} finally {
			releaseCompaction.resolve(undefined);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("lets a manual compaction failure listener submit a prompt when no input is held", async () => {
		let responseDuringFailure: string | undefined;
		const harness = await createManualCompactionHarness((pi) => {
			pi.on("session_before_compact", () => ({ cancel: true }));
			pi.on("session_compact_failed", async () => {
				await harness.session.prompt("prompt from failure listener");
				responseDuringFailure = harness.session.getLastAssistantText();
			});
		});
		harness.appendResponses([fauxAssistantMessage("failure listener reply")]);

		await expect(harness.session.compact()).rejects.toThrow("Compaction cancelled");
		expect(responseDuringFailure).toBe("failure listener reply");
		expect(getUserTexts(harness).slice(-1)).toEqual(["prompt from failure listener"]);
	});

	it("drains held input in order while a manual compaction failure listener waits for idle", async () => {
		const releaseListener = Promise.withResolvers<undefined>();
		let inputAtIdle: string[] | undefined;
		const harness = await createManualCompactionHarness((pi) => {
			pi.on("session_before_compact", () => ({ cancel: true }));
			pi.on("session_compact_failed", async () => {
				inputAtIdle = await Promise.race([
					harness.session.waitForIdle().then(() => getUserTexts(harness).slice(2)),
					releaseListener.promise,
				]);
			});
		});
		harness.appendResponses([fauxAssistantMessage("held reply"), fauxAssistantMessage("follow-up reply")]);
		const submissions: Promise<void>[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_start") {
				submissions.push(harness.session.prompt("held", { streamingBehavior: "followUp" }));
			} else if (event.type === "compaction_end") {
				submissions.push(harness.session.prompt("from compaction_end"));
			}
		});

		const compact = harness.session.compact().catch((error: unknown) => error);
		try {
			await expect.poll(() => inputAtIdle).toEqual(["held", "from compaction_end"]);
		} finally {
			releaseListener.resolve(undefined);
			expect(await compact).toMatchObject({ message: "Compaction cancelled" });
			await Promise.all(submissions);
			await harness.session.waitForSettled();
		}
		expect(getUserTexts(harness).slice(2)).toEqual(["held", "from compaction_end"]);
		expect(harness.session.hasPendingMessages).toBe(false);
	});

	it.each(["stop", "complete"] as const)(
		"keeps editor input with manual compaction during settlement (%s)",
		async (action) => {
			const settling = Promise.withResolvers<undefined>();
			const releaseSettlement = Promise.withResolvers<undefined>();
			const compacting = Promise.withResolvers<undefined>();
			const releaseCompaction = Promise.withResolvers<undefined>();
			const harness = await createManualCompactionHarness(
				(pi) => {
					pi.on("agent_settled", async () => {
						if (harness.session.getLastAssistantText() !== "settling answer") {
							return;
						}
						settling.resolve(undefined);
						await releaseSettlement.promise;
						await harness.session.waitForIdle();
					});
				},
				async () => {
					compacting.resolve(undefined);
					await releaseCompaction.promise;
				},
			);
			const tui = await createTestInteractiveView(harness);
			const requests: string[][] = [];
			const capture = (context: TranscriptContext) => {
				requests.push(context.messages.map(getMessageText));
				return fauxAssistantMessage("continued");
			};
			harness.appendResponses([fauxAssistantMessage("settling answer"), capture, capture]);
			const run = harness.session.prompt("prior run");
			await settling.promise;
			const compact = harness.session.compact().catch(() => undefined);
			await compacting.promise;
			await harness.session.sendCustomMessage(
				{ customType: "report", content: "earlier report", display: true },
				{
					triggerTurn: true,
				},
			);
			await tui.submit("later editor prompt");
			const queued = harness.session.getQueuedUserPrompts();
			const stop = action === "stop" ? harness.session.abort() : undefined;
			releaseCompaction.resolve(undefined);
			await compact;
			releaseSettlement.resolve(undefined);
			await stop;
			await run;
			await harness.session.waitForSettled();

			expect(queued.steering.map(({ text }) => text)).toEqual(["later editor prompt"]);
			expect(requests[0]?.includes("[extension] earlier report [/extension]") ?? false).toBe(action === "complete");
			expect(
				harness.session.messages
					.map(getMessageText)
					.filter((text) => ["earlier report", "later editor prompt"].includes(text)),
			).toEqual(action === "complete" ? ["earlier report", "later editor prompt"] : []);
			expect(harness.session.clearQueue("user")).toEqual({
				steering: action === "stop" ? ["later editor prompt"] : [],
				followUp: [],
			});
		},
	);

	it.each(["recover", "discard"] as const)(
		"restores the draft without losing a held report on TUI Stop (%s)",
		async (action) => {
			const compacting = Promise.withResolvers<undefined>();
			const releaseCompaction = Promise.withResolvers<undefined>();
			let extensionContext: ExtensionContext | undefined;
			const harness = await createManualCompactionHarness(
				(pi) => {
					pi.on("session_before_compact", (_, ctx) => {
						extensionContext = ctx;
					});
				},
				async () => {
					compacting.resolve(undefined);
					await releaseCompaction.promise;
				},
			);
			const tui = await createTestInteractiveView(harness);
			const requests: string[][] = [];
			const capture = (context: TranscriptContext) => {
				requests.push(context.messages.map(getMessageText));
				return fauxAssistantMessage("answer");
			};
			harness.appendResponses([capture, capture]);
			const compact = harness.session.compact().catch(() => undefined);
			await compacting.promise;
			await tui.submit("return to editor");
			await harness.session.sendCustomMessage(
				{ customType: "report", content: "held report", display: true },
				{
					triggerTurn: true,
				},
			);
			extensionContext?.abort();
			releaseCompaction.resolve(undefined);
			await compact;
			await harness.session.waitForSettled();
			const pendingAfterStop = harness.session.hasPendingMessages;
			expect(requests).toEqual([]);
			expect(tui.view.defaultEditor.getText()).toBe("return to editor");
			expect(getUserTexts(harness)).not.toContain("return to editor");

			await harness.session.sendCustomMessage(
				{ customType: "report", content: "new background report", display: true },
				{
					triggerTurn: true,
				},
			);
			const attributedReport = "[extension] held report [/extension]";
			expect(requests[0]).not.toContain(attributedReport);
			if (action === "discard") {
				harness.session.clearQueue();
			}
			await harness.session.prompt("explicit next prompt");
			await harness.session.waitForSettled();
			expect(requests[1]?.filter((text) => text === attributedReport)).toHaveLength(action === "recover" ? 1 : 0);
			expect(harness.session.hasPendingMessages).toBe(false);
			expect(pendingAfterStop).toBe(true);
		},
	);

	it("does not start a held prompt deferred through settlement after Stop", async () => {
		const preparing = Promise.withResolvers<undefined>();
		const releaseCompaction = Promise.withResolvers<undefined>();
		const releaseInput = Promise.withResolvers<undefined>();
		const settling = Promise.withResolvers<undefined>();
		const releaseSettle = Promise.withResolvers<undefined>();
		const handled = Promise.withResolvers<undefined>();
		const harness = await createManualCompactionHarness(
			(pi) => {
				pi.on("input", async (event) => {
					if (event.text !== "handled") {
						return;
					}
					await releaseInput.promise;
					return { action: "handled" };
				});
				pi.on("agent_settled", async () => {
					if (harness.session.getLastAssistantText() === "first queued answer") {
						settling.resolve(undefined);
						await releaseSettle.promise;
					}
				});
			},
			async () => {
				preparing.resolve(undefined);
				await releaseCompaction.promise;
			},
		);
		harness.appendResponses([
			fauxAssistantMessage("first queued answer"),
			fauxAssistantMessage("unexpected after Stop"),
		]);
		const compact = harness.session.compact();
		await preparing.promise;
		for (const text of ["first held", "handled", "last held"]) {
			await harness.session.prompt(text, { streamingBehavior: "followUp" });
		}
		harness.session.subscribe((event) => {
			if (event.type === "queue_update" && event.followUp.join() === "last held") {
				handled.resolve(undefined);
			}
		});
		releaseCompaction.resolve(undefined);
		await compact;
		await settling.promise;
		releaseInput.resolve(undefined);
		await handled.promise;
		const stop = harness.session.abort();
		releaseSettle.resolve(undefined);
		await stop;
		await harness.session.waitForSettled();

		expect(harness.faux.state.callCount).toBe(3);
		expect(getUserTexts(harness)).not.toContain("last held");
		expect(harness.session.clearQueue("user")).toEqual({ steering: [], followUp: ["last held"] });
	});

	it("delivers the next editor prompt when its input hook outlasts the first run after manual compaction", async () => {
		const compacting = Promise.withResolvers<undefined>();
		const releaseCompaction = Promise.withResolvers<undefined>();
		const inSecondInput = Promise.withResolvers<undefined>();
		const releaseInput = Promise.withResolvers<undefined>();
		const settled = Promise.withResolvers<undefined>();
		const harness = await createManualCompactionHarness(
			(pi) => {
				pi.on("input", async (event) => {
					if (event.text === "queued second") {
						inSecondInput.resolve(undefined);
						await releaseInput.promise;
					}
				});
			},
			async () => {
				compacting.resolve(undefined);
				await releaseCompaction.promise;
			},
		);
		const tui = await createTestInteractiveView(harness);
		harness.appendResponses([
			fauxAssistantMessage("first queued answer"),
			fauxAssistantMessage("second queued answer"),
		]);
		harness.session.subscribe((event) => {
			if (event.type === "agent_settled") {
				settled.resolve(undefined);
			}
		});
		const compaction = harness.session.compact();
		await compacting.promise;
		await tui.submit("queued first");
		await tui.submit("queued second");
		releaseCompaction.resolve(undefined);
		await compaction;

		await inSecondInput.promise;
		await settled.promise;
		releaseInput.resolve(undefined);
		await harness.session.waitForSettled();

		expect(getUserTexts(harness).slice(-2)).toEqual(["queued first", "queued second"]);
		expect(harness.session.pendingMessageCount).toBe(0);
		expect(harness.session.getLastAssistantText()).toBe("second queued answer");
	});

	it("delivers a triggering custom report and held input only after manual compaction commits", async () => {
		const compacting = Promise.withResolvers<undefined>();
		const releaseCompaction = Promise.withResolvers<undefined>();
		const harness = await createManualCompactionHarness(
			(pi) => {
				pi.registerCommand("report", {
					description: "Report work",
					handler: async () => {
						pi.sendMessage(
							{ customType: "trigger", content: "background trigger", display: true },
							{ triggerTurn: true, deliverAs: "followUp" },
						);
					},
				});
			},
			async () => {
				compacting.resolve(undefined);
				await releaseCompaction.promise;
			},
		);
		harness.appendResponses([fauxAssistantMessage("queued user reply"), fauxAssistantMessage("report reply")]);
		const order: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "agent_start" || event.type === "compaction_end") {
				order.push(event.type);
			}
		});

		const compact = harness.session.compact();
		await compacting.promise;
		await harness.session.sendUserMessage("queued during compaction", { deliverAs: "steer" });
		await harness.session.prompt("/report");
		expect(harness.session.getSteeringMessages()).toEqual(["queued during compaction"]);

		releaseCompaction.resolve(undefined);
		await compact;
		await harness.session.waitForSettled();

		expect(order).toEqual(["compaction_end", "agent_start"]);
		expect(
			harness.sessionManager
				.getBranch()
				.flatMap((entry) => {
					if (entry.type === "compaction") {
						return ["summary"];
					}
					if (entry.type === "message" && entry.message.role === "user") {
						return [getMessageText(entry.message)];
					}
					return entry.type === "custom_message" ? [entry.content] : [];
				})
				.slice(-3),
		).toEqual(["summary", "queued during compaction", "background trigger"]);
		expect(harness.session.getLastAssistantText()).toBe("report reply");
	});

	it.each(["escape", "stop"] as const)("keeps manual compaction report delivery distinct for %s", async (action) => {
		const compacting = Promise.withResolvers<undefined>();
		const releaseCompaction = Promise.withResolvers<undefined>();
		const reportSent = Promise.withResolvers<undefined>();
		const finish = Promise.withResolvers<undefined>();
		const harness = await createManualCompactionHarness((pi) => {
			pi.on("session_before_compact", async () => {
				compacting.resolve(undefined);
				await releaseCompaction.promise;
				pi.sendMessage(
					{ customType: "trigger", content: "report during cancellation", display: true },
					{ triggerTurn: true },
				);
				reportSent.resolve(undefined);
				await finish.promise;
				return { cancel: true };
			});
		});
		harness.appendResponses([fauxAssistantMessage("report")]);
		const compact = harness.session.compact().catch((error: unknown) => error);
		await compacting.promise;
		await harness.session.prompt("editable", { streamingBehavior: "steer" });
		if (action === "escape") {
			harness.session.abortCompaction();
		}
		const stopping = action === "stop" ? harness.session.abort() : undefined;
		releaseCompaction.resolve(undefined);
		await reportSent.promise;
		const editable = harness.session.clearQueue("user");
		finish.resolve(undefined);
		expect(await compact).toMatchObject({ message: "Compaction cancelled" });
		await stopping;
		await harness.session.waitForSettled();

		expect(editable).toEqual({ steering: ["editable"], followUp: [] });
		expect(getUserTexts(harness)).not.toContain("editable");
		expect(harness.faux.state.callCount).toBe(action === "escape" ? 3 : 2);
		expect(harness.session.hasPendingMessages).toBe(action === "stop");
	});

	async function createManualCompactionHarness(
		configure?: (pi: ExtensionAPI) => void,
		beforeCompact?: () => Promise<void>,
		sessionManager?: SessionManager,
	): Promise<Harness> {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			sessionManager,
			extensionFactories: [
				(pi) => {
					configure?.(pi);
					pi.on("session_before_compact", async (event) => {
						await beforeCompact?.();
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
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		return harness;
	}
});
