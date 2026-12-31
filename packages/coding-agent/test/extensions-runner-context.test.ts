import * as fs from "node:fs";
import * as path from "node:path";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverAndLoadExtensions, loadExtensions } from "../src/core/extensions/loader.ts";
import { ExtensionRunner, emitProjectTrustEvent } from "../src/core/extensions/runner.ts";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import type { ScopedModel } from "../src/core/model-resolver.ts";
import {
	createExtensionRunnerFixture,
	type ExtensionRunnerFixture,
	extensionActions,
	extensionContextActions,
} from "./extensions-runner-test-utils.ts";

describe("ExtensionRunner context, projections, and error handling", () => {
	let fixture: ExtensionRunnerFixture;

	beforeEach(async () => {
		fixture = await createExtensionRunnerFixture();
	});

	afterEach(() => {
		fixture.cleanup();
	});

	describe("context and command context", () => {
		it("wires abort signal, project trust, and live scopedModels via bindCore", async () => {
			const { runner } = await fixture.createRunner();
			expect(runner.createContext().scopedModels).toEqual([]);

			const controller = new AbortController();
			const model = getBuiltinModels("anthropic").at(0);
			if (model === undefined) {
				throw new Error("Expected at least one Anthropic model");
			}
			const scoped: ScopedModel[] = [{ model, thinkingLevel: "high" }];
			runner.bindCore(extensionActions, {
				...extensionContextActions,
				getSignal: () => controller.signal,
				isProjectTrusted: () => false,
				getScopedModels: () => scoped,
			});

			const ctx = runner.createContext();
			expect(ctx.signal).toBe(controller.signal);
			expect(ctx.signal?.aborted).toBe(false);
			controller.abort();
			expect(ctx.signal?.aborted).toBe(true);
			expect(ctx.isProjectTrusted()).toBe(false);
			expect(ctx.scopedModels).toBe(scoped);
		});

		it.each([
			{ mode: undefined, expectedMode: "print", expectedHasUI: false },
			{ mode: "rpc" as const, expectedMode: "rpc", expectedHasUI: true },
			{ mode: "tui" as const, expectedMode: "tui", expectedHasUI: true },
		])("exposes mode=$expectedMode and hasUI=$expectedHasUI", async ({ mode, expectedMode, expectedHasUI }) => {
			const { runner } = await fixture.createRunner();
			runner.bindCore(extensionActions, extensionContextActions);
			if (mode !== undefined) {
				runner.setUIContext({ ...runner.createContext().ui }, mode);
			}

			const ctx = runner.createContext();
			expect(ctx.mode).toBe(expectedMode);
			expect(ctx.hasUI).toBe(expectedHasUI);
		});

		it("passes command context fork options through to the bound handler", async () => {
			const { runner } = await fixture.createRunner();
			const fork = vi.fn<
				(entryId: string, options?: { position?: "before" | "at" }) => Promise<{ cancelled: boolean }>
			>(async () => ({ cancelled: false }));
			runner.bindCommandContext({
				waitForIdle: async () => {},
				newSession: async () => ({ cancelled: false }),
				fork,
				navigateTree: async () => ({ cancelled: false }),
				switchSession: async () => ({ cancelled: false }),
				reload: async () => {},
			});

			const commandContext = runner.createCommandContext();
			await commandContext.fork("entry-1");
			expect(fork).toHaveBeenCalledWith("entry-1", undefined);
			await commandContext.fork("entry-2", { position: "at" });
			expect(fork).toHaveBeenLastCalledWith("entry-2", { position: "at" });
		});

		it("continues past undecided project_trust handlers and returns the first yes/no decision", async () => {
			const undecidedPath = path.join(fixture.extensionsDir, "undecided.ts");
			const decidedPath = path.join(fixture.extensionsDir, "decided.ts");
			fs.writeFileSync(
				undecidedPath,
				`export default function(pi) { pi.on("project_trust", () => ({ trusted: "undecided", remember: true })); }`,
			);
			fs.writeFileSync(
				decidedPath,
				`export default function(pi) { pi.on("project_trust", () => ({ trusted: "no", remember: true })); }`,
			);

			const extensionsResult = await loadExtensions([undecidedPath, decidedPath], fixture.tempDir);
			const result = await emitProjectTrustEvent(
				extensionsResult,
				{ type: "project_trust", cwd: fixture.tempDir },
				{
					cwd: fixture.tempDir,
					mode: "tui",
					hasUI: false,
					ui: {
						select: async () => undefined,
						confirm: async () => false,
						input: async () => undefined,
						notify: () => {},
					},
				},
			);

			expect(result.result).toEqual({ trusted: "no", remember: true });
			expect(result.errors).toEqual([]);
		});
	});

	describe("emitContext projections and isolation", () => {
		it("shares read-only projections and isolates mixed subscriptions, even for the same callback", async () => {
			let api: ExtensionAPI | undefined;
			const { runner } = await fixture.createRunner([
				(pi) => {
					api = pi;
				},
			]);
			if (api === undefined) {
				throw new Error("Expected extension API");
			}
			const message = { role: "user" as const, content: "original", timestamp: 0 };
			const messages = [message];
			const receipts = new Map([[message, message]]);
			const observe = vi.fn<(event: unknown) => void>();
			api.on("context_with_system", observe, { readOnly: true });
			const replacement = [{ ...message, content: "replacement" }];
			api.on("context_with_system", () => ({ messages: replacement }), { readOnly: true });

			const clone = vi.spyOn(globalThis, "structuredClone");
			expect(await runner.emitContext(messages, receipts)).toBe(replacement);
			expect(observe.mock.calls[0]?.[0]).toMatchObject({ messages });
			expect(receipts.get(message)).toBe(message);
			expect(clone.mock.calls.some(([value]) => value === messages)).toBe(false);
			expect(message.content).toBe("original");

			for (const phase of ["context_with_system", "context"] as const) {
				const off = phase === "context" ? api.on("context", observe) : api.on("context_with_system", observe);
				await runner.emitContext(messages, receipts);
				expect(receipts.get(message)).not.toBe(message);
				expect(receipts.get(message)).toEqual(message);
				off();
			}
			await runner.emitContext(messages, receipts);
			expect(receipts.get(message)).toBe(message);
		});

		it("returns the original transcript without constructing context or cloning when no transforms exist", async () => {
			const { runner } = await fixture.createRunner();
			const create = vi.spyOn(runner, "createContext");
			const clone = vi.spyOn(globalThis, "structuredClone");
			const messages = [{ role: "user" as const, content: "original", timestamp: 0 }];

			expect(await runner.emitContext(messages)).toBe(messages);
			expect(create).not.toHaveBeenCalled();
			expect(clone).not.toHaveBeenCalled();
		});

		it.each(["context", "context_with_system"] as const)(
			"isolates mutations and associates receipts for %s",
			async (phase) => {
				const { runner } = await fixture.createRunner([
					(pi) => {
						if (phase === "context") {
							pi.on("context", (event) => {
								const first = event.messages.at(0);
								if (first !== undefined && first.role === "user") {
									first.content = "changed";
								}
							});
						} else {
							pi.on("context_with_system", (event) => {
								const first = event.messages.at(0);
								if (first !== undefined && first.role === "user") {
									first.content = "changed";
								}
							});
						}
					},
				]);
				const message = { role: "user" as const, content: "original", timestamp: 0 };
				const receipts = new Map([[message, message]]);

				const transformed = await runner.emitContext([message], receipts);
				expect(transformed[0]).toMatchObject({ content: "changed" });
				expect(receipts.get(message)).toBe(transformed[0]);
				expect(message.content).toBe("original");
			},
		);
	});

	describe("error handling", () => {
		it("notifies error listeners when a context handler throws", async () => {
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.on("context", async () => {
						throw new Error("Handler error!");
					});
				},
			]);
			const errors: Array<{ event: string; error: string }> = [];
			runner.onError((err) => errors.push(err));

			await runner.emitContext([]);
			expect(errors).toHaveLength(1);
			expect(errors.at(0)?.event).toBe("context");
			expect(errors.at(0)?.error).toContain("Handler error!");
		});

		// Regression test for #9068.
		it("fails closed when a user_bash handler throws", async () => {
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.on("user_bash", async () => {
						throw new Error("Routing failed");
					});
				},
			]);
			const errors: Array<{ event: string; error: string }> = [];
			runner.onError((error) => errors.push(error));

			await expect(
				runner.emitUserBash({ type: "user_bash", command: "pwd", excludeFromContext: false, cwd: fixture.tempDir }),
			).rejects.toThrow("Routing failed");
			expect(errors).toMatchObject([{ event: "user_bash", error: "Routing failed" }]);
		});

		// Regression test for #9068.
		it.each([
			["an empty object", "{}"],
			["null operations", "{ operations: null }"],
			["operations without exec", "{ operations: {} }"],
			["a null result", "{ result: null }"],
			["an incomplete result", '{ result: { output: "handled" } }'],
			[
				"operations and a result",
				'{ operations: { exec: async () => ({ exitCode: 0 }) }, result: { output: "handled", exitCode: 0, cancelled: false, truncated: false } }',
			],
		])("fails closed when a user_bash handler returns %s", async (_description, handlerResult) => {
			fs.writeFileSync(
				path.join(fixture.extensionsDir, "invalid-result.ts"),
				`export default function(pi) { pi.on("user_bash", async () => (${handlerResult})); }`,
			);
			const result = await discoverAndLoadExtensions([], fixture.tempDir, fixture.tempDir);
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				fixture.tempDir,
				fixture.sessionManager,
				fixture.modelRegistry,
			);
			const errors: Array<{ event: string; error: string }> = [];
			runner.onError((error) => errors.push(error));

			await expect(
				runner.emitUserBash({ type: "user_bash", command: "pwd", excludeFromContext: false, cwd: fixture.tempDir }),
			).rejects.toThrow("Invalid user_bash handler result");
			expect(errors).toHaveLength(1);
			expect(errors.at(0)?.event).toBe("user_bash");
			expect(errors.at(0)?.error).toContain("Invalid user_bash handler result");
		});

		it("accepts valid user_bash operations and result overrides", async () => {
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.on("user_bash", async (event) => {
						if (event.command === "operations") {
							return { operations: { exec: async () => ({ exitCode: 0 }) } };
						}
						return { result: { output: "handled", exitCode: 0, cancelled: false, truncated: false } };
					});
				},
			]);
			const event = { type: "user_bash" as const, excludeFromContext: false, cwd: fixture.tempDir };

			const operations = await runner.emitUserBash({ ...event, command: "operations" });
			expect(typeof operations?.operations?.exec).toBe("function");
			await expect(runner.emitUserBash({ ...event, command: "result" })).resolves.toEqual({
				result: { output: "handled", exitCode: 0, cancelled: false, truncated: false },
			});
		});

		it("reports a background_work handler that throws and keeps the work of the others", async () => {
			const item = (id: string) => ({ id, description: `${id} work`, cancel: async () => {} });
			const { runner, extensions } = await fixture.createRunner([
				(pi) => {
					pi.on("background_work", () => ({ work: [item("first")] }));
					pi.on("background_work", () => {
						throw new Error("report failed");
					});
					pi.on("background_work", () => {});
				},
				(pi) => {
					pi.on("background_work", async () => ({ work: [item("second")] }));
				},
			]);
			const errors: Array<{ extensionPath: string; event: string; error: string }> = [];
			runner.onError((error) => errors.push(error));

			const work = await runner.emitBackgroundWork();
			expect(work.map(({ id }) => id)).toEqual(["first", "second"]);
			expect(errors).toMatchObject([
				{ extensionPath: extensions[0]?.path, event: "background_work", error: "report failed" },
			]);
		});
	});
});
