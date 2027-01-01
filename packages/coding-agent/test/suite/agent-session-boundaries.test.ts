import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadExtensions } from "../../src/core/extensions/loader.ts";
import type { BoundaryContextPreview } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("AgentSession actionable boundaries", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it.each(["pending", "context"] as const)("settles %s readers without copying archived history", async (reader) => {
		const boundaries: string[] = [];
		const previews: Array<{
			pending: string[];
			messages?: string[];
			entries?: string[];
			llm?: string;
			canContinue?: boolean;
		}> = [];
		const projectionCounts: number[] = [];
		const manager = SessionManager.inMemory();
		for (let i = 0; i < 1_000; i++) {
			manager.appendMessage({ role: "user", content: "archived input", timestamp: i });
		}
		manager.appendCompaction("archived summary", null, 10_000);
		const projections = vi.spyOn(manager, "buildSessionProjection");
		const readPreview = (context: BoundaryContextPreview) => {
			const before = projections.mock.calls.length;
			const pending = context.pendingMessages.map(getMessageText);
			previews.push(
				reader === "pending"
					? { pending }
					: {
							pending,
							messages: context.contextMessages
								.filter((message) => message.role !== "system")
								.map(getMessageText),
							entries: context.contextEntries
								.flatMap((entry) => entry.messages)
								.filter((message) => message.role !== "system")
								.map(getMessageText),
							llm: JSON.stringify(context.llmMessages),
							canContinue: context.canContinue,
						},
			);
			projectionCounts.push(projections.mock.calls.length - before);
		};
		const harness = await createHarness({
			sessionManager: manager,
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (event) => {
						boundaries.push(event.type);
						if (reader === "pending") {
							pi.sendMessage(
								{ customType: "queued", content: "queued context", display: false },
								{ triggerTurn: false },
							);
						}
						readPreview(event.context);
						return { entries: event.entries };
					});
					pi.on("agent_before_settle", (event) => {
						boundaries.push(event.type);
						readPreview(event.context);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.refreshContext();
		harness.setResponses([fauxAssistantMessage("done")]);
		const previewManagers = vi.spyOn(SessionManager, "inMemory");
		try {
			await harness.session.prompt("start");
			expect(boundaries).toEqual(["turn_end", "agent_before_settle"]);
			expect(previewManagers).not.toHaveBeenCalled();
			expect(projectionCounts).toEqual(reader === "pending" ? [0, 0] : [1, 1]);
			expect(previews).toEqual(
				Array.from({ length: 2 }, (_, index) =>
					reader === "pending"
						? { pending: index === 0 ? ["queued context"] : [] }
						: {
								pending: [],
								messages: ["", "start", "done"],
								entries: ["", "start", "done"],
								llm: expect.stringContaining("archived summary"),
								canContinue: false,
							},
				),
			);
			expect(harness.session.messages.filter((message) => message.role !== "system").map(getMessageText)).toEqual([
				"",
				"start",
				"done",
				...(reader === "pending" ? ["queued context"] : []),
			]);
			expect(harness.faux.state.callCount).toBe(1);
			expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		} finally {
			previewManagers.mockRestore();
			projections.mockRestore();
		}
	});

	it.each(["turn_end", "agent_before_settle"] as const)(
		"refreshes direct native changes despite empty drafts at %s",
		async (boundary) => {
			for (const mutation of [
				"append",
				"edit",
				"branch",
				"reset",
				"reload",
				"messages",
				"pop",
				"splice",
				"nested",
			] as const) {
				const manager = SessionManager.inMemory();
				manager.appendCustomMessageEntry("canonical", "canonical context", false);
				let initialPreview: string[] = [];
				let subsequentPreview: string[] = [];
				let pendingPreview: string[] = [];
				let canContinue = false;
				const harness = await createHarness({
					sessionManager: manager,
					settings: { compaction: { enabled: false } },
					extensionFactories: [
						(pi) => {
							const mutate = (event: { context: BoundaryContextPreview }) => {
								initialPreview = event.context.contextMessages
									.filter((message) => message.role !== "system")
									.map(getMessageText);
								const user = manager
									.getBranch()
									.find((entry) => entry.type === "message" && entry.message.role === "user");
								if (!user) throw new Error("missing user entry");
								switch (mutation) {
									case "append":
										manager.appendCustomMessageEntry("native", "native append", false);
										pi.sendMessage(
											{ customType: "queued", content: "queued context", display: false },
											{ triggerTurn: false },
										);
										break;
									case "edit":
										manager.appendContextEdit(user.id, { content: "native edit" });
										break;
									case "branch":
										manager.branch(user.id);
										break;
									case "reset":
										manager.resetLeaf();
										break;
									case "reload": {
										const path = join(harness.tempDir, "same-ids.jsonl");
										const entries = manager
											.getEntries()
											.map((entry) =>
												entry.id === user.id && entry.type === "message"
													? { ...entry, message: { ...entry.message, content: "reloaded input" } }
													: entry,
											);
										writeFileSync(
											path,
											[manager.getHeader(), ...entries].map((entry) => JSON.stringify(entry)).join("\n"),
										);
										manager.setSessionFile(path);
										break;
									}
									case "messages":
										harness.session.agent.state.messages = [];
										break;
									case "pop":
										harness.session.agent.state.messages.pop();
										break;
									case "splice":
										harness.session.agent.state.messages.splice(0);
										break;
									case "nested": {
										const message = harness.session.messages.find((message) => message.role === "custom");
										if (!message) throw new Error("missing projected custom message");
										message.content = "noncanonical context";
										break;
									}
								}
							};
							const observe = (event: { context: BoundaryContextPreview }) => {
								subsequentPreview = event.context.contextMessages
									.filter((message) => message.role !== "system")
									.map(getMessageText);
								pendingPreview = event.context.pendingMessages.map(getMessageText);
								canContinue = event.context.canContinue;
							};
							if (boundary === "turn_end") {
								pi.on(boundary, mutate);
								pi.on(boundary, observe);
							} else {
								pi.on(boundary, mutate);
								pi.on(boundary, observe);
							}
						},
					],
				});
				harnesses.push(harness);
				harness.session.refreshContext();
				harness.setResponses([fauxAssistantMessage("done")]);

				await harness.session.prompt("start");

				expect(initialPreview, mutation).toEqual(["canonical context", "start", "done"]);
				const expectedUsers =
					mutation === "edit"
						? ["native edit"]
						: mutation === "reload"
							? ["reloaded input"]
							: mutation === "reset"
								? []
								: ["start"];
				const expectedAssistants = mutation === "branch" || mutation === "reset" ? [] : ["done"];
				expect(subsequentPreview, mutation).toEqual([
					...(mutation === "reset" ? [] : ["canonical context"]),
					...expectedUsers,
					...expectedAssistants,
					...(mutation === "append" ? ["native append"] : []),
				]);
				expect(pendingPreview, mutation).toEqual(mutation === "append" ? ["queued context"] : []);
				expect(canContinue, mutation).toBe(mutation === "append" || mutation === "branch");
				const userTexts = harness.session.messages.filter((message) => message.role === "user").map(getMessageText);
				expect(userTexts, mutation).toEqual(expectedUsers);
				expect(
					harness.session.messages.filter((message) => message.role === "assistant").map(getMessageText),
					mutation,
				).toEqual(expectedAssistants);
				expect(
					harness.session.messages.filter((message) => message.role === "custom").map(getMessageText),
					mutation,
				).toEqual(
					mutation === "reset"
						? []
						: mutation === "append"
							? ["canonical context", "native append", "queued context"]
							: ["canonical context"],
				);
				expect(harness.eventsOfType("agent_settled"), mutation).toHaveLength(1);
			}
		},
	);

	it("commits a retain-none turn_end compaction and explicitly continues once", async () => {
		let handled = false;
		const observedIds: string[] = [];
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (event) => {
						observedIds.push(event.messageEntryId);
						if (handled) return;
						handled = true;
						return {
							entries: [
								{
									type: "compaction",
									summary: "exact handoff",
									firstKeptEntryId: null,
									details: { source: "test" },
								},
							],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("discarded response"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("continued from handoff");
			},
		]);

		await harness.session.prompt("discarded prompt");

		const compaction = harness.sessionManager.getEntries().find((entry) => entry.type === "compaction");
		expect(compaction).toMatchObject({ type: "compaction", summary: "exact handoff" });
		if (compaction?.type !== "compaction") throw new Error("expected compaction");
		expect(compaction.firstKeptEntryId).toBe(compaction.id);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("exact handoff");
		expect(requests[0]).not.toContain("discarded prompt");
		expect(requests[0]).not.toContain("discarded response");
		expect(observedIds).toHaveLength(2);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
	});

	it.each(["steering", "follow-up", "both"] as const)(
		"preserves %s queue scheduling around a turn_end handoff",
		async (queueKind) => {
			let handled = false;
			const requests: string[] = [];
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("turn_end", () => {
							if (handled) return;
							handled = true;
							if (queueKind === "steering" || queueKind === "both") {
								pi.sendUserMessage("queued steering", { deliverAs: "steer" });
							}
							if (queueKind === "follow-up" || queueKind === "both") {
								pi.sendUserMessage("queued follow-up", { deliverAs: "followUp" });
							}
							return {
								entries: [{ type: "compaction", summary: "exact handoff", firstKeptEntryId: null }],
								continue: true,
							};
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("first"),
				(context) => {
					requests.push(JSON.stringify(context.messages));
					return fauxAssistantMessage("second");
				},
				(context) => {
					requests.push(JSON.stringify(context.messages));
					return fauxAssistantMessage("third");
				},
			]);

			await harness.session.prompt("start");

			expect(requests[0]).toContain("exact handoff");
			if (queueKind === "steering") {
				expect(harness.faux.state.callCount).toBe(2);
				expect(requests[0]).toContain("queued steering");
				expect(requests[0]).not.toContain("queued follow-up");
			} else if (queueKind === "follow-up") {
				expect(harness.faux.state.callCount).toBe(2);
				expect(requests[0]).toContain("queued follow-up");
			} else {
				expect(harness.faux.state.callCount).toBe(3);
				expect(requests[0]).toContain("queued steering");
				expect(requests[0]).not.toContain("queued follow-up");
				expect(requests[1]).toContain("queued follow-up");
			}
		},
	);

	it("keeps a boundary replacement verbatim through threshold compaction", async () => {
		let handled = false;
		const requests: string[] = [];
		const instruction = "EXACT-REPLACEMENT-INSTRUCTION ".repeat(100);
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (event, ctx) => {
						if (handled) return;
						handled = true;
						const user = [...ctx.sessionManager.getBranch()]
							.reverse()
							.find((entry) => entry.type === "message" && entry.message.role === "user");
						if (!user) throw new Error("missing user entry");
						return {
							entries: [
								{ type: "context_edit", targetId: user.id, replacement: { content: instruction } },
								{ type: "context_edit", targetId: event.messageEntryId, replacement: null },
								{ type: "custom", customType: "bookkeeping", data: { source: "test" } },
							],
							continue: true,
						};
					});
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "older history summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.sessionManager.appendMessage({ role: "user", content: "older input", timestamp: Date.now() - 2 });
		harness.sessionManager.appendMessage(fauxAssistantMessage("older answer", { timestamp: Date.now() - 1 }));
		harness.session.refreshContext();
		harness.setResponses([
			fauxAssistantMessage("answered original input"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("answered replacement");
			},
		]);

		await harness.session.prompt("original input");

		expect(harness.eventsOfType("compaction_start").length).toBeGreaterThan(0);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("EXACT-REPLACEMENT-INSTRUCTION");
	});

	it("keeps boundary input verbatim through threshold compaction when metadata follows it", async () => {
		let handled = false;
		const requests: string[] = [];
		const instruction = "EXACT-UNSENT-INSTRUCTION ".repeat(100);
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", () => {
						if (handled) return;
						handled = true;
						return {
							entries: [
								{
									type: "custom_message",
									customType: "next-work",
									content: instruction,
									display: false,
								},
								{ type: "custom", customType: "bookkeeping", data: { source: "test" } },
							],
							continue: true,
						};
					});
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "older history summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("second");
			},
		]);

		await harness.session.prompt("old input ".repeat(500));

		expect(harness.eventsOfType("compaction_start").length).toBeGreaterThan(0);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("EXACT-UNSENT-INSTRUCTION");
	});

	it("refreshes canonical context before publishing boundary entry notifications", async () => {
		let handled = false;
		const snapshots: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", () => {
						if (handled) return;
						handled = true;
						return {
							entries: [
								{ type: "custom", customType: "metadata", data: true },
								{
									type: "custom_message",
									customType: "visible-context",
									content: "committed context",
									display: true,
								},
							],
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.subscribe((event) => {
			if (event.type === "entry_appended") snapshots.push(JSON.stringify(harness.session.messages));
		});
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("start");

		expect(snapshots).toHaveLength(2);
		expect(snapshots.every((snapshot) => snapshot.includes("committed context"))).toBe(true);
	});

	it("continues from an agent_before_settle custom message before final settlement", async () => {
		let requested = false;
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", () => {
						if (requested) return;
						requested = true;
						return {
							entries: [
								{
									type: "custom_message",
									customType: "test-continuation",
									content: "continue now",
									display: false,
								},
							],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("second");
			},
		]);

		await harness.session.prompt("start");

		expect(requests[0]).toContain("continue now");
		expect(harness.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom_message", customType: "test-continuation", display: false }),
		);
		expect(harness.eventsOfType("agent_start")).toHaveLength(2);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
	});

	it("does not accept malformed sender metadata from a JavaScript boundary draft (PIF-494)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-boundary-origin-"));
		try {
			const path = join(dir, "reporter.mjs");
			writeFileSync(
				path,
				`export default function (pi) {
					let sent = false;
					pi.on("agent_before_settle", () => {
						if (sent) return;
						sent = true;
						return {
							entries: [{
								type: "custom_message", customType: "report", display: false,
								content: "report body", origin: { kind: "human", name: 1 }
							}],
							continue: true
						};
					});
				}`,
			);
			const extensionsResult = await loadExtensions([path], dir);
			expect(extensionsResult.errors).toEqual([]);
			const harness = await createHarness({ resourceLoader: createTestResourceLoader({ extensionsResult }) });
			harnesses.push(harness);
			const requests: string[] = [];
			harness.setResponses([
				fauxAssistantMessage("first"),
				(context) => {
					requests.push(...context.messages.filter((message) => message.role === "user").map(getMessageText));
					return fauxAssistantMessage("second");
				},
			]);
			await harness.session.prompt("start");
			expect(requests).toEqual(["start", "[unknown] report body [/unknown]"]);
			expect(harness.sessionManager.getEntries().find((entry) => entry.type === "custom_message")).toMatchObject({
				content: "report body",
				origin: { kind: "unknown" },
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("persists custom context queued by agent_end before pre-settlement continuation", async () => {
		let firstRun = true;
		let continued = false;
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_end", () => {
						if (!firstRun) return;
						firstRun = false;
						pi.sendMessage(
							{ customType: "agent-end-context", content: "queued after agent end", display: false },
							{ triggerTurn: false },
						);
					});
					pi.on("agent_before_settle", (event) => {
						if (continued) return;
						continued = true;
						expect(JSON.stringify(event.context.pendingMessages)).toContain("queued after agent end");
						expect(JSON.stringify(event.context.contextMessages)).not.toContain("queued after agent end");
						return { continue: true };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("second");
			},
		]);

		await harness.session.prompt("start");

		expect(requests[0]).toContain("queued after agent end");
		expect(harness.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom_message", customType: "agent-end-context" }),
		);
	});

	it("keeps a pre-settlement follow-up deferred until the explicit continuation would stop", async () => {
		let handled = false;
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", () => {
						if (handled) return;
						handled = true;
						pi.sendUserMessage("queued follow-up", { deliverAs: "followUp" });
						return {
							entries: [
								{
									type: "custom_message",
									customType: "boundary",
									content: "boundary context",
									display: false,
								},
							],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("second");
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("follow-up response");
			},
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(3);
		expect(requests[0]).toContain("boundary context");
		expect(requests[0]).not.toContain("queued follow-up");
		expect(requests[1]).toContain("queued follow-up");
	});

	it("defers runs started by agent_settled handlers until every settled handler completes", async () => {
		let triggered = false;
		const lifecycle: string[] = [];
		const pending: boolean[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_start", () => {
						lifecycle.push("start");
					});
					pi.on("agent_settled", (_event, ctx) => {
						lifecycle.push(`settled-first:${ctx.isIdle()}`);
						if (triggered) return;
						triggered = true;
						pi.sendMessage(
							{ customType: "settled-trigger", content: "start later", display: false },
							{ triggerTurn: true },
						);
						pi.sendUserMessage("last sibling");
					});
					pi.on("agent_settled", (_event, ctx) => {
						lifecycle.push(`settled-second:${ctx.isIdle()}`);
						pending.push(ctx.hasPendingMessages());
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			fauxAssistantMessage("second"),
			fauxAssistantMessage("third"),
		]);

		await harness.session.prompt("start");

		// PEA-245: the unstarted sibling stays pending even after the first deferred run starts.
		expect(pending).toEqual([true, true, false]);
		expect(lifecycle).toEqual([
			"start",
			"settled-first:true",
			"settled-second:true",
			"start",
			"settled-first:true",
			"settled-second:true",
			"start",
			"settled-first:true",
			"settled-second:true",
		]);
	});

	it("allows another recovery after a deferred recovery is itself aborted (PEA-245)", async () => {
		const settling: boolean[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_start", () => {
						settling.push(harness.session.isSettling);
					});
					pi.on("agent_before_settle", (_event, ctx) => {
						if (settling.length <= 2) ctx.abort();
					});
					pi.on("agent_settled", (event, ctx) => {
						if (!event.aborted || ctx.hasPendingMessages()) return;
						pi.sendMessage({ customType: "recover", content: "resume", display: false }, { triggerTurn: true });
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			fauxAssistantMessage("second"),
			fauxAssistantMessage("recovered"),
		]);

		await harness.session.prompt("start");

		expect(settling).toEqual([false, true, true]);
		expect(harness.session.isSettling).toBe(false);
		expect(harness.session.getLastAssistantText()).toBe("recovered");
	});

	it.each([
		{ followUpMode: "one-at-a-time", filtered: false },
		{ followUpMode: "all", filtered: false },
		{ followUpMode: "one-at-a-time", filtered: true },
	] as const)(
		"acknowledges only a submitted report behind other $followUpMode messages, filtered=$filtered (PIF-360)",
		async ({ followUpMode, filtered }) => {
			const results: boolean[] = [];
			let acknowledge: (() => boolean) | undefined;
			let receipt = "";
			const harness = await createHarness({
				tools: [
					{
						name: "inspect",
						label: "Inspect",
						description: "Read a finished job",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "already shown" }], details: {} }),
					},
				],
				extensionFactories: [
					(pi) => {
						pi.on("agent_start", () => {
							const notice = {
								customType: "finished",
								content: "already shown",
								display: true,
								followUpKey: "job",
							};
							pi.sendMessage({ ...notice, followUpKey: "first", content: "first" }, { deliverAs: "followUp" });
							pi.sendMessage(notice, { deliverAs: "followUp" });
							pi.sendMessage({ ...notice, customType: "other", content: "second" }, { deliverAs: "followUp" });
							pi.sendUserMessage("third", { deliverAs: "followUp" });
							pi.sendMessage({ ...notice, content: "steering" }, { deliverAs: "steer" });
						});
						pi.on("turn_end", (event) => {
							if (event.turnIndex > 1) return;
							receipt = event.toolResultEntryIds[0] ?? receipt;
							acknowledge = () => event.acknowledgeFollowUp?.("finished", "job", receipt) ?? false;
							results.push(acknowledge());
							if (event.turnIndex === 1) results.push(acknowledge());
						});
						if (filtered) {
							pi.on("context", (event) => {
								for (const item of event.messages) {
									if (item.role === "toolResult") item.content = [{ type: "text", text: "redacted" }];
								}
							});
						}
					},
				],
			});
			harnesses.push(harness);
			harness.session.agent.followUpMode = followUpMode;
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("inspect", {}), { stopReason: "toolUse" }),
				...Array.from({ length: 6 }, () => fauxAssistantMessage("ok")),
			]);
			await harness.session.prompt("start");
			expect(results).toEqual([false, !filtered, false]);
			expect(harness.faux.state.callCount).toBe(followUpMode === "all" ? 3 : filtered ? 6 : 5);
			expect(
				harness.session.messages.filter((m) => m.role === "user" || m.role === "custom").map(getMessageText),
			).toEqual(["start", "steering", "first", ...(filtered ? ["already shown"] : []), "second", "third"]);
			harness.session.agent.followUp({
				role: "custom",
				customType: "finished",
				content: "later",
				display: true,
				followUpKey: "job",
				timestamp: 1,
			});
			expect(acknowledge?.()).toBe(false);
			expect(harness.session.agent.hasQueuedMessages()).toBe(true);
		},
	);

	it.each(["restore", "mutate", "reuse", "replace", "abort"] as const)(
		"never acknowledges a tool result without immutable request evidence: %s (PIF-360)",
		async (scenario) => {
			const results: boolean[] = [];
			let receipt = "";
			let calls = 0;
			const harness = await createHarness({
				tools: [
					{
						name: "inspect",
						label: "Inspect",
						description: "Read a finished job",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "report" }], details: { index: ++calls } }),
					},
				],
				extensionFactories: [
					(pi) => {
						let restore: (() => void) | undefined;
						pi.on("agent_start", () => {
							pi.sendMessage(
								{ customType: "finished", content: "notice", display: true, followUpKey: "job" },
								{ deliverAs: "followUp" },
							);
						});
						pi.on("turn_end", (event) => {
							if (event.turnIndex > (scenario === "reuse" ? 2 : 1)) return;
							receipt = event.toolResultEntryIds[0] ?? receipt;
							results.push(event.acknowledgeFollowUp?.("finished", "job", receipt) ?? false);
							if (scenario === "mutate" && event.toolResults[0]) {
								event.toolResults[0].content = [{ type: "text", text: "removed" }];
							}
						});
						pi.on("context", (event) => {
							const latest = event.messages.findLast((m) => m.role === "toolResult");
							if (latest?.role !== "toolResult") return;
							if (scenario === "reuse" && calls === 2) return { messages: event.messages.slice(0, -2) };
							if (scenario === "replace")
								return { messages: event.messages.map((m) => (m === latest ? { ...m } : m)) };
							if (scenario === "restore") {
								const full = latest.content;
								latest.content = [{ type: "text", text: "removed" }];
								restore = () => {
									latest.content = full;
								};
							}
						});
						pi.on("message_start", () => restore?.());
						pi.on("message_end", ({ message }) => {
							if (scenario === "abort" && message.role === "assistant" && message.stopReason === "aborted") {
								return { message: { ...message, stopReason: "stop" } };
							}
						});
					},
				],
			});
			harnesses.push(harness);
			const call = () =>
				fauxAssistantMessage(fauxToolCall("inspect", {}, { id: "reused" }), { stopReason: "toolUse" });
			harness.setResponses([
				call(),
				...(scenario === "reuse" ? [call()] : []),
				fauxAssistantMessage("processed", { stopReason: scenario === "abort" ? "aborted" : "stop" }),
				fauxAssistantMessage("after notice"),
			]);
			await harness.session.prompt("start");
			expect(results).toEqual(scenario === "reuse" ? [false, false, false] : [false, false]);
			expect(harness.session.messages.filter((m) => m.role === "custom").map(getMessageText)).toEqual(["notice"]);
		},
	);

	it("does not let an invalid explicit continuation suppress natural tool continuation", async () => {
		const tool: AgentTool = {
			name: "noop",
			label: "Noop",
			description: "Noop",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "done" }], details: {} }),
		};
		const harness = await createHarness({
			tools: [tool],
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (event, ctx) => {
						const user = [...ctx.sessionManager.getBranch()]
							.reverse()
							.find((entry) => entry.type === "message" && entry.message.role === "user");
						if (!user) throw new Error("missing user entry");
						return {
							entries: [user.id, event.messageEntryId, ...event.toolResultEntryIds].map((targetId) => ({
								type: "context_edit" as const,
								targetId,
								replacement: null,
							})),
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("must not run"),
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(2);
	});

	it("dispatches actionable turn_end for synthetic run failures", async () => {
		let turnEnds = 0;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (event) => {
						turnEnds++;
						expect(event.outcome).toBe("error");
						return { entries: [{ type: "custom", customType: "failure-boundary", data: true }] };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.agent.prepareRequest = () => {
			throw new Error("request preparation failed");
		};

		await harness.session.prompt("start");

		expect(turnEnds).toBe(1);
		expect(harness.faux.state.callCount).toBe(0);
		expect(harness.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom", customType: "failure-boundary" }),
		);
	});

	it("does not compact from usage belonging to a boundary-omitted assistant", async () => {
		let handled = false;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 10_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 300 } },
			extensionFactories: [
				(pi) => {
					pi.on("message_end", (event) => {
						if (event.message.role !== "assistant") return;
						return {
							message: {
								...event.message,
								usage: { ...event.message.usage, input: 9_800, output: 1, totalTokens: 9_801 },
							},
						};
					});
					pi.on("turn_end", (event) => {
						if (handled) return;
						handled = true;
						return {
							entries: [{ type: "context_edit", targetId: event.messageEntryId, replacement: null }],
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("short response")]);

		await harness.session.prompt("small prompt");

		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		expect(harness.session.getContextUsage()?.tokens).toBeLessThan(3_000);
	});

	it("does not trigger successful-response overflow from usage captured before a boundary edit", async () => {
		let handled = false;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 5_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("message_end", (event) => {
						if (event.message.role !== "assistant") return;
						return {
							message: {
								...event.message,
								usage: { ...event.message.usage, input: 5_100, output: 1, totalTokens: 5_101 },
							},
						};
					});
					pi.on("turn_end", (_event, ctx) => {
						if (handled) return;
						handled = true;
						const user = [...ctx.sessionManager.getBranch()]
							.reverse()
							.find((entry) => entry.type === "message" && entry.message.role === "user");
						if (!user) throw new Error("missing user entry");
						return { entries: [{ type: "context_edit", targetId: user.id, replacement: null }] };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("large input that is later omitted");

		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		expect(harness.session.getContextUsage()?.tokens).toBeLessThan(3_000);
	});

	it("does not trigger threshold compaction from post-edit usage captured before a later compaction", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 10_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 } },
		});
		harnesses.push(harness);
		const userId = harness.sessionManager.appendMessage({
			role: "user",
			content: "small input",
			timestamp: Date.now() - 3,
		});
		harness.sessionManager.appendContextEdit(userId, { content: "edited input" });
		const response = fauxAssistantMessage("answer", { timestamp: Date.now() - 2 });
		response.usage = { ...response.usage, input: 50_000, output: 1, totalTokens: 50_001 };
		harness.sessionManager.appendMessage(response);
		harness.sessionManager.appendCompaction("small summary", userId, 50_001);
		harness.session.refreshContext();
		const runAutoCompaction = vi.spyOn(
			harness.session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			},
			"_runAutoCompaction",
		);
		const checkCompaction = (
			harness.session as unknown as {
				_checkCompaction: (message: ReturnType<typeof fauxAssistantMessage>) => Promise<boolean>;
			}
		)._checkCompaction.bind(harness.session);
		const error = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "invalid_api_key",
			timestamp: Date.now() + 1_000,
		});

		await checkCompaction(error);

		expect(runAutoCompaction).not.toHaveBeenCalled();
	});

	it("does not treat retained pre-compaction assistant usage as post-compaction usage", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const retained = fauxAssistantMessage("retained");
		retained.usage = { ...retained.usage, input: 10_000, totalTokens: 10_001 };
		const retainedId = harness.sessionManager.appendMessage(retained);
		harness.sessionManager.appendCompaction("summary", retainedId, 10_001);
		harness.session.refreshContext();

		expect(harness.session.getContextUsage()?.tokens).toBeNull();
	});

	it("persists custom context sent during pre-settlement before continuing", async () => {
		let handled = false;
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", () => {
						if (handled) return;
						handled = true;
						pi.sendMessage(
							{ customType: "pending-boundary", content: "persist before continue", display: false },
							{ triggerTurn: false },
						);
						return { continue: true };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("second");
			},
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(2);
		expect(requests[0]).toContain("persist before continue");
		expect(harness.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom_message", customType: "pending-boundary" }),
		);
	});

	it("does not consume queued input when pre-settlement drafts leave system-only context", async () => {
		let handled = false;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", (_event, ctx) => {
						if (handled) return;
						handled = true;
						pi.sendUserMessage("still queued", { deliverAs: "followUp" });
						const targets = ctx.sessionManager
							.getBranch()
							.flatMap((entry) =>
								entry.type === "message" &&
								(entry.message.role === "user" ||
									entry.message.role === "assistant" ||
									entry.message.role === "toolResult")
									? [entry.id]
									: [],
							);
						return {
							entries: targets.map((targetId) => ({
								type: "context_edit" as const,
								targetId,
								replacement: null,
							})),
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("must not run")]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.pendingMessageCount).toBe(1);
	});

	it("commits pre-settlement drafts but suppresses continuation when aborted during the hook", async () => {
		const started = deferred();
		const release = deferred();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", async () => {
						started.resolve();
						await release.promise;
						return {
							entries: [{ type: "custom", customType: "committed-after-abort", data: true }],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("must not run")]);

		const prompt = harness.session.prompt("start");
		await started.promise;
		const abort = harness.session.abort();
		release.resolve();
		await Promise.all([prompt, abort]);

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom", customType: "committed-after-abort", data: true }),
		);
		// #10607: settlement reports the abort although the last response succeeded.
		expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
	});

	it("exposes cancellation during run setup to before_agent_start handlers", async () => {
		const started = deferred();
		const release = deferred();
		let setupSignal: AbortSignal | undefined;
		let handlerContext: { readonly signal: AbortSignal | undefined } | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async (_event, ctx) => {
						setupSignal = ctx.signal;
						handlerContext = ctx;
						started.resolve();
						await release.promise;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("aborted before streaming")]);

		const prompt = harness.session.prompt("start");
		await started.promise;
		expect(setupSignal?.aborted).toBe(false);
		const abort = harness.session.abort();
		expect(setupSignal?.aborted).toBe(true);
		release.resolve();
		await Promise.all([prompt, abort]);

		expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
		expect(handlerContext?.signal).toBeUndefined();
	});
});

describe("durable length recovery", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("keeps truncated tool attempts in context for the natural next turn", async () => {
		let executed = false;
		const requests: string[] = [];
		const tool: AgentTool = {
			name: "unsafe_truncated_tool",
			label: "Unsafe truncated tool",
			description: "Must not execute from a length response",
			parameters: Type.Object({ value: Type.String() }),
			execute: async () => {
				executed = true;
				return { content: [{ type: "text", text: "executed" }], details: {} };
			},
		};
		const harness = await createHarness({ tools: [tool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("unsafe_truncated_tool", { value: "partial" }), {
				stopReason: "length",
			}),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("completed natural continuation");
			},
		]);

		await harness.session.prompt("start");

		expect(executed).toBe(false);
		expect(harness.faux.state.callCount).toBe(2);
		expect(requests[0]).toContain("may be truncated");
		expect(harness.sessionManager.getEntries().some((entry) => entry.type === "context_edit")).toBe(false);
	});

	it("resets length recovery after a successful intermediate assistant turn", async () => {
		const tool: AgentTool = {
			name: "noop",
			label: "Noop",
			description: "Noop",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "done" }], details: {} }),
		};
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			tools: [tool],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "recovered input",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first partial", { stopReason: "length" }),
			fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }),
			() => fauxAssistantMessage("second partial", { stopReason: "length", timestamp: Date.now() + 1_000 }),
			() => fauxAssistantMessage("completed second recovery", { timestamp: Date.now() + 2_000 }),
		]);

		await harness.session.prompt("x".repeat(5000));

		const omittedIds = harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "context_edit")
			.map((entry) => entry.targetId);
		const lengthResponses = harness.sessionManager
			.getEntries()
			.filter(
				(entry) =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "length",
			);
		expect(lengthResponses).toHaveLength(2);
		expect(omittedIds).toEqual(expect.arrayContaining(lengthResponses.map((entry) => entry.id)));
		expect(harness.faux.state.callCount).toBe(3);
	});

	it("gives a distinct queued follow-up its own length-recovery budget", async () => {
		let queued = false;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "recovered input",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
					pi.on("agent_end", (event) => {
						if (queued || !event.messages.some((message) => getMessageText(message) === "first recovered"))
							return;
						queued = true;
						pi.sendUserMessage("distinct follow-up", { deliverAs: "followUp" });
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first partial", { stopReason: "length" }),
			fauxAssistantMessage("first recovered"),
			() => fauxAssistantMessage("follow-up partial", { stopReason: "length", timestamp: Date.now() + 1_000 }),
			() => fauxAssistantMessage("follow-up recovered", { timestamp: Date.now() + 2_000 }),
		]);

		await harness.session.prompt("x".repeat(5000));

		const lengthIds = harness.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "length"
					? [entry.id]
					: [],
			);
		const omitted = harness.sessionManager
			.getEntries()
			.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : []));
		expect(lengthIds).toHaveLength(2);
		expect(omitted).toEqual(expect.arrayContaining(lengthIds));
		expect(harness.faux.state.callCount).toBe(4);
	});

	it("finishes retry bookkeeping when a retry receives a nonretryable error", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" }),
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_end")).toContainEqual(
			expect.objectContaining({ success: false, attempt: 1, finalError: "invalid_api_key" }),
		);
	});

	it("omits a recoverable projected replacement by its source entry ID", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", () => ({ cancel: true }));
				},
			],
		});
		harnesses.push(harness);
		harness.sessionManager.appendMessage({ role: "user", content: "x".repeat(5_000), timestamp: Date.now() - 2 });
		const partial = fauxAssistantMessage("original partial", {
			stopReason: "length",
			timestamp: Date.now() - 1,
		});
		const partialId = harness.sessionManager.appendMessage(partial);
		harness.sessionManager.appendContextEdit(partialId, {
			content: [{ type: "text", text: "edited partial" }],
		});
		harness.session.refreshContext();
		harness.setResponses([fauxAssistantMessage("new answer")]);

		await harness.session.prompt("next prompt");

		const edits = harness.sessionManager.getEntries().filter((entry) => entry.type === "context_edit");
		expect(edits.filter((entry) => entry.targetId === partialId).at(-1)?.replacement).toBeNull();
		expect(
			harness.sessionManager
				.buildSessionProjection()
				.messages.some((message) => getMessageText(message) === "edited partial"),
		).toBe(false);
	});

	it("recovers an explicit overflow error after a retained boundary replacement", async () => {
		let replaced = false;
		let overflowId: string | undefined;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (event) => {
						if (replaced || event.outcome !== "error") return;
						replaced = true;
						overflowId = event.messageEntryId;
						return {
							entries: [
								{
									type: "context_edit",
									targetId: event.messageEntryId,
									replacement: { content: [{ type: "text", text: "retained error" }] },
								},
							],
						};
					});
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "recovered overflow",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("retained error", { stopReason: "error", errorMessage: "prompt is too long" }),
			fauxAssistantMessage("recovered"),
		]);

		await harness.session.prompt("x".repeat(5_000));

		expect(harness.faux.state.callCount).toBe(2);
		expect(overflowId).toBeDefined();
		const edits = harness.sessionManager.getEntries().filter((entry) => entry.type === "context_edit");
		expect(edits.filter((entry) => entry.targetId === overflowId).at(-1)?.replacement).toBeNull();
	});

	it("keeps follow-up work behind an automatic error retry", async () => {
		let queued = false;
		const requests: string[] = [];
		const lifecycle: string[] = [];
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (event) => {
						if (queued || event.outcome !== "error") return;
						queued = true;
						pi.sendUserMessage("queued follow-up", { deliverAs: "followUp" });
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.subscribe((event) => {
			if (event.type === "agent_end" || event.type === "auto_retry_start") lifecycle.push(event.type);
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("retry recovered");
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("follow-up completed");
			},
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(3);
		expect(requests[0]).not.toContain("queued follow-up");
		expect(requests[1]).toContain("queued follow-up");
		expect(lifecycle.slice(0, 2)).toEqual(["agent_end", "auto_retry_start"]);
	});

	it("marks the exhausted retry run as final", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
		]);

		await harness.session.prompt("start");

		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([true, false]);
		expect(harness.eventsOfType("auto_retry_end")).toContainEqual(
			expect.objectContaining({ success: false, attempt: 1 }),
		);
	});

	it("keeps omissions and does not retry when recovery compaction fails", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1000, maxTokens: 100 }],
			settings: {
				compaction: { keepRecentTokens: 1, reserveTokens: 0 },
				retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("partial response", { stopReason: "length" }),
			fauxAssistantMessage("summary failed", { stopReason: "error", errorMessage: "summary failed" }),
			fauxAssistantMessage("must not retry"),
		]);

		await harness.session.prompt("x".repeat(5000));

		const entries = harness.sessionManager.getEntries();
		expect(entries.some((entry) => entry.type === "context_edit")).toBe(true);
		expect(entries.some((entry) => entry.type === "compaction")).toBe(false);
		expect(
			entries.some((entry) => entry.type === "message" && getMessageText(entry.message) === "partial response"),
		).toBe(true);
		expect(
			harness.sessionManager
				.buildSessionProjection()
				.messages.some((message) => getMessageText(message) === "partial response"),
		).toBe(false);
		expect(harness.faux.state.callCount).toBe(2);
	});
});
