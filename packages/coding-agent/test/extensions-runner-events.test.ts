import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { buildSystemPrompt } from "../src/core/system-prompt.ts";
import {
	createExtensionRunnerFixture,
	type ExtensionRunnerFixture,
	extensionActions,
	extensionContextActions,
} from "./extensions-runner-test-utils.ts";
import { assistantMsg } from "./utilities.ts";

describe("ExtensionRunner event dispatch and chaining", () => {
	let fixture: ExtensionRunnerFixture;

	beforeEach(async () => {
		fixture = await createExtensionRunnerFixture();
	});

	afterEach(() => {
		fixture.cleanup();
	});

	describe("before_agent_start", () => {
		it("keeps ctx.getSystemPrompt() in sync with chained system prompt updates", async () => {
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.on("before_agent_start", async (_event, ctx) => ({
						systemPrompt: `${ctx.getSystemPrompt()}\nfirst`,
					}));
				},
				(pi) => {
					pi.on("before_agent_start", async (_event, ctx) => ({
						systemPrompt: `${ctx.getSystemPrompt()}\nsecond`,
					}));
				},
			]);
			const errors: string[] = [];
			runner.onError((error) => errors.push(error.error));
			runner.bindCore(extensionActions, extensionContextActions);

			const chained = await runner.emitBeforeAgentStart(
				{ messageType: "user", prompt: "hello" },
				{ cwd: fixture.tempDir, customPrompt: "base" },
			);

			expect(errors).toEqual([]);
			expect(chained.messages).toEqual([]);
			expect(buildSystemPrompt(chained.systemPromptOptions)).toMatch(/base[\s\S]*\nfirst\nsecond$/);
		});
	});

	describe("boundary chaining", () => {
		const emptyPreview = () => ({
			contextEntries: [],
			contextMessages: [],
			llmMessages: [],
			pendingMessages: [],
			canContinue: false,
		});

		it("materializes empty previews only on read, once per handler or result", async () => {
			let readContext = false;
			const observed: Array<{ canContinue: boolean; pendingMessages: unknown[] }> = [];
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.on("agent_before_settle", (event) => {
						if (readContext) {
							observed.push({
								canContinue: event.context.canContinue,
								pendingMessages: event.context.pendingMessages,
							});
						}
					});
					pi.on("agent_before_settle", (event) => ({ entries: event.entries }));
					pi.on("agent_before_settle", () => ({ continue: true }));
				},
			]);
			const buildContext = vi.fn<() => ReturnType<typeof emptyPreview>>(emptyPreview);

			const result = await runner.emitBoundary({ type: "agent_before_settle", outcome: "completed" }, buildContext);
			expect(buildContext).not.toHaveBeenCalled();
			expect(result.entries).toEqual([]);
			expect(result.continue).toBe(true);
			expect(result.valid).toBe(true);
			expect(result.context.canContinue).toBe(false);
			expect(result.context.pendingMessages).toEqual([]);
			expect(buildContext).toHaveBeenCalledTimes(1);

			readContext = true;
			buildContext.mockClear();
			await runner.emitBoundary({ type: "agent_before_settle", outcome: "completed" }, buildContext);
			expect(buildContext).toHaveBeenCalledTimes(1);
			expect(observed).toEqual([{ canContinue: false, pendingMessages: [] }]);
		});

		it("chains shared draft proposals and preserves omitted result fields", async () => {
			const observations: Array<{ entries: number; continuation: boolean; preview: number }> = [];
			const { runner } = await fixture.createRunner(
				[
					(pi) => {
						pi.on("agent_before_settle", (event) => {
							observations.push({
								entries: event.entries.length,
								continuation: event.continue,
								preview: event.context.contextEntries.length,
							});
							event.entries.push({ type: "custom", customType: "first", data: 1 });
							return { continue: true };
						});
					},
					(pi) => {
						pi.on("agent_before_settle", (event) => {
							observations.push({
								entries: event.entries.length,
								continuation: event.continue,
								preview: event.context.contextEntries.length,
							});
							return { entries: [] };
						});
					},
				],
				["<inline:first>", "<inline:second>"],
			);

			const result = await runner.emitBoundary({ type: "agent_before_settle", outcome: "completed" }, (entries) => ({
				contextEntries: entries.map((entry, index) => ({
					sourceEntry: {
						type: "custom",
						id: `draft-${index}`,
						parentId: null,
						timestamp: "",
						customType: entry.type,
					},
					messages: [],
				})),
				contextMessages: [],
				llmMessages: [],
				pendingMessages: [],
				canContinue: false,
			}));

			expect(observations).toEqual([
				{ entries: 0, continuation: false, preview: 0 },
				{ entries: 1, continuation: true, preview: 1 },
			]);
			expect(result.entries).toEqual([]);
			expect(result.continue).toBe(true);
		});

		it.each([true, false])("reports invalid boundary previews (repaired: %s)", async (repair) => {
			let secondRan = false;
			const { runner } = await fixture.createRunner(
				[
					(pi) => {
						pi.on("agent_before_settle", () => ({
							entries: [{ type: "context_edit", targetId: "missing", replacement: null }],
						}));
					},
					(pi) => {
						pi.on("agent_before_settle", (event) => {
							secondRan = true;
							expect(event.entries).toHaveLength(1);
							return repair ? { entries: [] } : undefined;
						});
					},
				],
				["<inline:invalid>", "<inline:repair>"],
			);
			const errors: string[] = [];
			runner.onError((error) => errors.push(error.error));

			const result = await runner.emitBoundary({ type: "agent_before_settle", outcome: "completed" }, (entries) => {
				if (entries.some((entry) => entry.type === "context_edit")) {
					throw new Error("Entry missing not found");
				}
				return emptyPreview();
			});

			expect(secondRan).toBe(true);
			expect(errors).toContain("Invalid boundary entries: Entry missing not found");
			expect(result.entries).toEqual([]);
			expect(result.valid).toBe(repair);
			expect(result.continue).toBe(false);
			expect(result.context.canContinue).toBe(false);
		});

		it("keeps shared mutations made before a handler throws", async () => {
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.on("agent_before_settle", (event) => {
						event.entries.push({ type: "custom", customType: "kept" });
						throw new Error("boundary failed");
					});
				},
			]);
			const errors: string[] = [];
			runner.onError((error) => errors.push(error.error));

			const result = await runner.emitBoundary({ type: "agent_before_settle", outcome: "completed" }, emptyPreview);
			expect(result.entries).toMatchObject([{ type: "custom", customType: "kept" }]);
			expect(errors).toEqual(["boundary failed"]);
		});
	});

	describe("tool_result chaining", () => {
		it("chains content modifications across handlers", async () => {
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.on("tool_result", async (event) => ({ content: [...event.content, { type: "text", text: "ext1" }] }));
				},
				(pi) => {
					pi.on("tool_result", async (event) => ({ content: [...event.content, { type: "text", text: "ext2" }] }));
				},
			]);

			const chained = await runner.emitToolResult({
				type: "tool_result",
				toolName: "my_tool",
				toolCallId: "call-1",
				input: {},
				content: [{ type: "text", text: "base" }],
				details: { initial: true },
				isError: false,
			});

			expect(chained?.content).toEqual([
				{ type: "text", text: "base" },
				{ type: "text", text: "ext1" },
				{ type: "text", text: "ext2" },
			]);
		});

		it("preserves previous modifications when later handlers return partial patches", async () => {
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.on("tool_result", async () => ({
						content: [{ type: "text", text: "first" }],
						details: { source: "ext1" },
					}));
				},
				(pi) => {
					pi.on("tool_result", async () => ({ isError: true }));
				},
			]);

			expect(
				await runner.emitToolResult({
					type: "tool_result",
					toolName: "my_tool",
					toolCallId: "call-2",
					input: {},
					content: [{ type: "text", text: "base" }],
					details: { initial: true },
					isError: false,
				}),
			).toEqual({
				content: [{ type: "text", text: "first" }],
				details: { source: "ext1" },
				isError: true,
			});
		});
	});

	// #8967: event handler unsubscription must not disturb other registrations.
	describe("event subscriptions", () => {
		it("allows self-removal without skipping neighboring handlers", async () => {
			const calls: string[] = [];
			const { runner } = await fixture.createRunner([
				(pi) => {
					const unsubscribe = pi.on("agent_end", () => {
						calls.push("A");
						unsubscribe();
					});
					pi.on("agent_end", () => {
						calls.push("B");
					});
				},
			]);

			await runner.emit({ type: "agent_end", messages: [] });
			expect(calls).toEqual(["A", "B"]);
			await runner.emit({ type: "agent_end", messages: [] });
			expect(calls).toEqual(["A", "B", "B"]);
		});

		it("removes duplicate registrations independently and cleans up the last handler", async () => {
			const calls: string[] = [];
			const unsubscribers: Array<() => void> = [];
			const { runner, extensions } = await fixture.createRunner([
				(pi) => {
					const shared = () => {
						calls.push("shared");
					};
					unsubscribers.push(pi.on("agent_end", shared));
					unsubscribers.push(
						pi.on("agent_end", () => {
							calls.push("B");
						}),
					);
					unsubscribers.push(pi.on("agent_end", shared));
				},
			]);
			const [stopFirst, stopB, stopSecond] = unsubscribers;

			stopSecond();
			stopSecond();
			await runner.emit({ type: "agent_end", messages: [] });
			expect(calls).toEqual(["shared", "B"]);

			stopFirst();
			await runner.emit({ type: "agent_end", messages: [] });
			expect(calls).toEqual(["shared", "B", "B"]);

			stopB();
			expect(extensions.at(0)?.handlers.has("agent_end")).toBe(false);
		});

		it("keeps removed pending handlers and defers new registrations until the next dispatch", async () => {
			const calls: string[] = [];
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.on("agent_end", () => {
						calls.push("A");
						stopB();
						pi.on("agent_end", () => {
							calls.push("D");
						});
					});
					const stopB = pi.on("agent_end", () => {
						calls.push("B");
					});
					pi.on("agent_end", () => {
						calls.push("C");
					});
				},
			]);

			await runner.emit({ type: "agent_end", messages: [] });
			expect(calls).toEqual(["A", "B", "C"]);
			await runner.emit({ type: "agent_end", messages: [] });
			expect(calls).toEqual(["A", "B", "C", "A", "C", "D"]);
		});

		it("uses a fresh handler list for nested dispatches", async () => {
			const calls: string[] = [];
			const { runner } = await fixture.createRunner([
				(pi) => {
					const stopA = pi.on("agent_end", async () => {
						calls.push("A");
						stopA();
						stopB();
						pi.on("agent_end", () => {
							calls.push("C");
						});
						await runner.emit({ type: "agent_end", messages: [] });
					});
					const stopB = pi.on("agent_end", () => {
						calls.push("B");
					});
				},
			]);

			await runner.emit({ type: "agent_end", messages: [] });
			expect(calls).toEqual(["A", "C", "B"]);
		});
	});

	describe("before_provider_headers", () => {
		it("mutates headers in place, isolates throwing handlers, and applies remaining handlers", async () => {
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.on("before_provider_headers", () => {
						throw new Error("header handler boom");
					});
				},
				(pi) => {
					pi.on("before_provider_headers", (event) => {
						event.headers["X-Turn-Index"] = "3";
					});
				},
			]);
			const errors: Array<{ event: string; error: string }> = [];
			runner.onError((err) => errors.push(err));

			expect(runner.hasHandlers("before_provider_headers")).toBe(true);
			const headers = await runner.emitBeforeProviderHeaders({ "User-Agent": "kimchi/1.0" });

			expect(headers).toMatchObject({ "User-Agent": "kimchi/1.0", "X-Turn-Index": "3" });
			expect(errors).toHaveLength(1);
			expect(errors.at(0)?.event).toBe("before_provider_headers");
			expect(errors.at(0)?.error).toContain("header handler boom");
		});
	});

	describe("emit fast path and hasHandlers", () => {
		it("filters streaming subscriptions before building context and honors live changes", async () => {
			let api: ExtensionAPI | undefined;
			const selected = vi.fn<(event: unknown) => void>();
			const { runner } = await fixture.createRunner([
				(pi) => {
					api = pi;
					pi.on("message_update", selected, { assistantMessageEventTypes: ["text_start"] });
					pi.on("provider_stream_event", selected, { providers: ["anthropic"] });
				},
			]);
			if (api === undefined) {
				throw new Error("Expected extension API");
			}
			const create = vi.spyOn(runner, "createContext");
			const message = assistantMsg("hi");
			const delta = {
				type: "message_update",
				message,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi", partial: message },
			} as const;
			const start = {
				...delta,
				assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: message },
			} as const;
			const openai = {
				type: "provider_stream_event",
				provider: "openai",
				api: "openai-responses",
				model: "test",
				data: {},
			} as const;
			const anthropic = { ...openai, provider: "anthropic", api: "anthropic-messages" } as const;

			await runner.emit(delta);
			await runner.emit(openai);
			expect(create).not.toHaveBeenCalled();

			const all = vi.fn<(event: unknown) => void>();
			const off = api.on("message_update", all);
			api.on("provider_stream_event", all, { providers: [] });
			for (const event of [start, delta, openai, anthropic]) {
				await runner.emit(event);
			}
			expect(selected.mock.calls.map(([event]) => event)).toEqual([start, anthropic]);
			expect(all.mock.calls.map(([event]) => event)).toEqual([start, delta, openai, anthropic]);
			off();
			expect(runner.hasHandlers("message_update", "text_delta")).toBe(false);
			expect(runner.hasHandlers("message_update", "text_start")).toBe(true);
		});

		it("short-circuits emit() without allocating ExtensionContext when no handlers listen, and tracks dynamic subscriptions", async () => {
			let api: ExtensionAPI | undefined;
			const { runner } = await fixture.createRunner([
				(pi) => {
					api = pi;
					pi.on("tool_call", async () => undefined);
				},
			]);
			if (api === undefined) {
				throw new Error("Expected extension API");
			}
			const createContextSpy = vi.spyOn(runner, "createContext");
			const message = assistantMsg("delta");
			const makeUpdate = (delta: string) => ({
				type: "message_update" as const,
				message,
				assistantMessageEvent: { type: "text_delta" as const, contentIndex: 0, delta, partial: message },
			});

			expect(runner.hasHandlers("tool_call")).toBe(true);
			expect(runner.hasHandlers("message_update")).toBe(false);
			await runner.emit(makeUpdate("a"));
			expect(createContextSpy).not.toHaveBeenCalled();

			let received = 0;
			const unsubscribe = api.on("message_update", () => {
				received++;
			});
			expect(runner.hasHandlers("message_update")).toBe(true);
			await runner.emit(makeUpdate("b"));
			expect(received).toBe(1);
			expect(createContextSpy).toHaveBeenCalledTimes(1);

			unsubscribe();
			expect(runner.hasHandlers("message_update")).toBe(false);
			await runner.emit(makeUpdate("c"));
			expect(received).toBe(1);
			expect(createContextSpy).toHaveBeenCalledTimes(1);
		});
	});
});
