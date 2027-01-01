import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import { ExtensionSelectorComponent } from "../../src/modes/interactive/components/extension-selector.ts";
import { LoginDialogComponent } from "../../src/modes/interactive/components/login-dialog.ts";
import { ModelSelectorComponent } from "../../src/modes/interactive/components/model-selector.ts";
import { OAuthSelectorComponent } from "../../src/modes/interactive/components/oauth-selector.ts";
import { ThinkingSelectorComponent } from "../../src/modes/interactive/components/thinking-selector.ts";
import { createHarness, getUserTexts, type HarnessOptions } from "./harness.ts";
import { createTestInteractiveView } from "./ui-harness.ts";

async function terminal(options: HarnessOptions = {}) {
	const harness = await createHarness({
		models: [{ id: "first" }, { id: "second", reasoning: true }],
		...options,
	});
	onTestFinished(() => harness.cleanup());
	const view = await createTestInteractiveView(harness);
	const ui = harness.session.extensionRunner.createContext().ui;
	const filePath = join(harness.tempDir, "review.md");
	const sourceInfo = createSyntheticSourceInfo(filePath, { source: "local" });
	vi.spyOn(harness.session.resourceLoader, "getPrompts").mockReturnValue({
		prompts: [{ name: "review", description: "Review", content: "Review $1", filePath, sourceInfo }],
		diagnostics: [],
	});
	if (!ui.runSlashCommand) {
		throw new Error("Expected runSlashCommand");
	}
	return {
		...harness,
		...view,
		ui,
		run: (input: string) => {
			if (!ui.runSlashCommand) {
				throw new Error("Expected runSlashCommand");
			}
			return ui.runSlashCommand(input);
		},
	};
}

describe("TUI slash command submission", () => {
	it("runs the editor's model and thinking commands without submitting the editor", async () => {
		const { run, ui, session, settingsManager, models, faux, submit } = await terminal();
		ui.setEditorText("unsent draft");
		const model = models[1];
		expect(await run(`/model ${model.provider}/${model.id}`)).toEqual({
			kind: "applied",
			detail: `Model: ${model.provider}/${model.id}`,
		});
		expect(session.model?.id).toBe(model.id);
		expect(await run("/thinking HIGH")).toEqual({ kind: "applied", detail: "Thinking level: high" });
		expect(session.thinkingLevel).toBe("high");
		const invalid = await run("/thinking never-echo-this");
		expect(invalid.kind).toBe("rejected");
		expect(invalid.detail).not.toContain("never-echo-this");
		expect(session.thinkingLevel).toBe("high");
		expect(ui.getEditorText()).toBe("unsent draft");
		expect(settingsManager.getDefaultModel()).toBeUndefined();
		expect(settingsManager.getDefaultThinkingLevel()).toBeUndefined();
		await submit("/model first");
		expect(session.model?.id).toBe("first");
		expect(ui.getEditorText()).toBe("");
		expect(faux.state.callCount).toBe(0);
	});

	it.each([
		["/model", ModelSelectorComponent],
		["/model no-match", ModelSelectorComponent],
		["/thinking", ThinkingSelectorComponent],
	] as const)("opens the native selector for %s", async (command, selector) => {
		const { run, session, view, models, ui, faux } = await terminal();
		session.setScopedModels(models.map((model) => ({ model })));
		ui.setEditorText("local");
		expect(await run(command)).toMatchObject({ kind: "interactive" });
		expect(view.editorContainer.children[0]).toBeInstanceOf(selector);
		expect(ui.getEditorText()).toBe("local");
		expect(faux.state.callCount).toBe(0);
	});

	it.each([
		["/login", ExtensionSelectorComponent],
		["/login no-match", OAuthSelectorComponent],
		["/login fixture", LoginDialogComponent],
	] as const)("reports the terminal interaction opened by %s", async (command, component) => {
		const { run, session, models, view, ui } = await terminal();
		const runtime = session.modelRuntime;
		const fixtureProvider = runtime.getProvider(models[0].provider);
		if (!fixtureProvider) {
			throw new Error("Expected fixture provider");
		}
		vi.spyOn(runtime, "getProviders").mockReturnValue([
			{
				...fixtureProvider,
				id: "fixture",
				name: "Fixture",
				auth: { apiKey: { name: "Ambient", resolve: async () => undefined } },
			},
		]);
		ui.setEditorText("local");
		expect(await run(command)).toEqual({ kind: "interactive" });
		expect(view.editorContainer.children[0]).toBeInstanceOf(component);
		expect(ui.getEditorText()).toBe("local");
	});

	it("waits for the logout choices and reports interaction only when a selector opens", async () => {
		const { run, session, view, ui } = await terminal();
		const list = vi.spyOn(session.modelRuntime, "listCredentials").mockResolvedValueOnce([]);
		ui.setEditorText("local");
		const initial = view.editorContainer.children[0];
		expect((await run("/logout")).kind).toBe("handled");
		expect(view.editorContainer.children[0]).toBe(initial);
		list.mockRejectedValueOnce(new Error("private error"));
		expect(await run("/logout")).toEqual({ kind: "rejected", detail: "Could not read stored credentials." });
		expect(view.editorContainer.children[0]).toBe(initial);
		list.mockImplementationOnce(async () => {
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			return [{ providerId: "fixture", type: "api_key" }];
		});
		expect(await run("/logout")).toEqual({ kind: "interactive" });
		expect(view.editorContainer.children[0]).toBeInstanceOf(OAuthSelectorComponent);
		expect(ui.getEditorText()).toBe("local");
	});

	it("does not open an outgoing session's delayed logout selector after reload", async () => {
		const { run, session, view } = await terminal();
		const release = Promise.withResolvers<undefined>();
		vi.spyOn(session.modelRuntime, "listCredentials").mockImplementationOnce(async () => {
			await release.promise;
			return [{ providerId: "fixture", type: "api_key" }];
		});
		const result = run("/logout");
		await session.reload();
		release.resolve(undefined);
		expect((await result).kind).toBe("rejected");
		expect(view.editorContainer.children[0]).not.toBeInstanceOf(OAuthSelectorComponent);
	});

	it("preserves command arguments and never treats unknown or non-command input as chat", async () => {
		const calls: string[] = [];
		const { run, faux, session } = await terminal({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("test", {
						handler: async (args) => {
							calls.push(args);
						},
					});
					pi.registerCommand("review", {
						handler: async (_args, ctx) => {
							ctx.reportCommandResult?.({ kind: "rejected", detail: "Not ready." });
						},
					});
				},
			],
		});
		expect(await run("/test one  two\nthree")).toEqual({ kind: "handled" });
		expect(await run("/review")).toEqual({ kind: "rejected", detail: "Not ready." });
		expect(calls).toEqual(["one  two\nthree"]);
		for (const input of ["/unknown private", "/skill:absent", "xtest", "not a command", "!pwd", "/"]) {
			expect((await run(input)).kind).toBe("rejected");
		}
		expect(calls).toEqual(["one  two\nthree"]);
		expect(session.messages).toEqual([]);
		expect(faux.state.callCount).toBe(0);
	});

	it("runs raw input hooks, submits expanded templates and skills, and rejects a missing skill file", async () => {
		const inputs: string[] = [];
		const h = await terminal({
			extensionFactories: [
				(pi) => {
					pi.on("input", ({ text }) => {
						inputs.push(text);
						if (text === "/review skip") {
							return { action: "handled" };
						}
						if (text === "/review redirect") {
							return { action: "transform", text: "/missing" };
						}
						if (text === "/skill:guide next") {
							unlinkSync(filePath);
							return { action: "transform", text, attachments: [] };
						}
					});
				},
			],
		});
		const filePath = join(h.tempDir, "SKILL.md");
		writeFileSync(filePath, "Read the guide.");
		const sourceInfo = createSyntheticSourceInfo(filePath, { source: "local" });
		vi.spyOn(h.session.resourceLoader, "getSkills").mockReturnValue({
			skills: [
				{
					name: "guide",
					description: "Guide",
					baseDir: h.tempDir,
					filePath,
					sourceInfo,
					disableModelInvocation: false,
				},
			],
			diagnostics: [],
		});
		h.setResponses([fauxAssistantMessage("reviewed"), fauxAssistantMessage("read")]);
		expect(await h.run("/review skip")).toEqual({ kind: "handled" });
		expect(await h.run('/review "this file"')).toEqual({ kind: "submitted" });
		await h.session.waitForIdle();
		expect(await h.run("/skill:guide next")).toEqual({ kind: "submitted" });
		await h.session.waitForIdle();
		expect(inputs).toEqual(["/review skip", '/review "this file"', "/skill:guide next"]);
		expect(getUserTexts(h)).toEqual([
			"Review this file",
			expect.stringContaining("Read the guide.\n</skill>\n\nnext"),
		]);
		expect((await h.run("/skill:guide missing")).kind).toBe("rejected");
		expect((await h.run("/review redirect")).kind).toBe("rejected");
		expect(h.faux.state.callCount).toBe(2);
	});

	it("reports preflight before the provider replies and steers without pulling in an edited attachment", async () => {
		const h = await terminal({ models: [{ id: "docs", input: ["text", "document"] }] });
		const started = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		h.setResponses([
			async () => {
				started.resolve(undefined);
				await release.promise;
				return fauxAssistantMessage("first");
			},
			fauxAssistantMessage("second"),
		]);
		onTestFinished(() => release.resolve(undefined));
		expect(await h.run("/review first")).toEqual({ kind: "submitted" });
		await started.promise;
		await h.session.steer("draft", [
			{ type: "document", filename: "brief.pdf", mimeType: "application/pdf", data: "JVBERi0=" },
		]);
		const editor = h.view.defaultEditor;
		editor.handleInput("\x1b[1;3A");
		expect(h.ui.getEditorText()).toBe("[document #1]\ndraft");
		const history = vi.spyOn(editor, "addToHistory");
		expect(await h.run("/thinking off")).toMatchObject({ kind: "applied" });
		expect(await h.run("/review second")).toEqual({ kind: "submitted" });
		expect(history).not.toHaveBeenCalled();
		expect(h.ui.getEditorText()).toBe("[document #1]\ndraft");
		expect(editor.atomicMarkers).toEqual(["[document #1]"]);
		expect(h.session.getQueuedUserPrompts().steering).toEqual([
			{ text: "Review second", images: [], origin: { kind: "extension" } },
		]);
		release.resolve(undefined);
		await h.session.waitForIdle();
		expect(getUserTexts(h)).toEqual(["Review first", "Review second"]);
	});

	it("resolves command-only prompts before acknowledging compaction and never queues unknown commands", async () => {
		const results: string[] = [];
		const h = await terminal({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation }, ctx) => {
						const ui = ctx.ui;
						if (!ui.runSlashCommand) {
							throw new Error("Expected runSlashCommand");
						}
						results.push(
							(await ui.runSlashCommand("/missing")).kind,
							(await ui.runSlashCommand("/review compacted")).kind,
						);
						return {
							compaction: {
								summary: "summary",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		h.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("reviewed")]);
		await h.session.prompt("first");
		await h.session.prompt("second");
		await h.session.compact();
		await h.session.waitForIdle();
		expect(results).toEqual(["rejected", "submitted"]);
		expect(getUserTexts(h).at(-1)).toBe("Review compacted");
		expect(h.faux.state.callCount).toBe(3);
	});

	it("defers prompt commands until settlement and reports preflight rejection without echoing input", async () => {
		const results: Promise<string>[] = [];
		const h = await terminal({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", (_event, ctx) => {
						if (results.length === 0) {
							if (!ctx.ui.runSlashCommand) {
								throw new Error("Expected runSlashCommand");
							}
							results.push(ctx.ui.runSlashCommand("/review next").then((result) => result.kind));
						}
					});
				},
			],
		});
		h.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await h.session.prompt("first");
		await h.session.waitForIdle();
		expect(await results[0]).toBe("submitted");
		expect(getUserTexts(h)).toEqual(["first", "Review next"]);
		const unauthenticated = await terminal({ withConfiguredAuth: false });
		const failure = await unauthenticated.run("/review private");
		expect(failure.kind).toBe("rejected");
		expect(failure.detail).not.toContain("private");
		expect(unauthenticated.faux.state.callCount).toBe(0);
	});

	it("rejects a captured method after reload while the replacement can run commands", async () => {
		const { run, session } = await terminal();
		await session.reload();
		expect((await run("/model second")).kind).toBe("rejected");
		expect(session.model?.id).toBe("first");
		const current = session.extensionRunner.createContext().ui;
		expect(await current.runSlashCommand?.("/model second")).toMatchObject({ kind: "applied" });
		expect(session.model?.id).toBe("second");
	});

	it("does not apply a model switch to a replacement that took over during authentication", async () => {
		const { run, session } = await terminal();
		const started = Promise.withResolvers<undefined>();
		const auth = Promise.withResolvers<undefined>();
		const check = session.modelRuntime.checkAuth.bind(session.modelRuntime);
		vi.spyOn(session.modelRuntime, "checkAuth").mockImplementationOnce(async (...args) => {
			const result = await check(...args);
			started.resolve(undefined);
			await auth.promise;
			return result;
		});
		const command = run("/model second");
		await started.promise;
		await session.reload();
		auth.resolve(undefined);
		expect([(await command).kind, session.model?.id]).toEqual(["rejected", "first"]);
	});

	it("restores a pending extension question when a remotely opened selector closes", async () => {
		const { ui, run, view } = await terminal();
		const cancel = new AbortController();
		const answer = ui.confirm("Still here?", "Confirm", { signal: cancel.signal });
		const question = view.editorContainer.children[0];
		expect(await run("/thinking")).toEqual({ kind: "interactive" });
		view.editorContainer.children[0].handleInput?.("\x1b");
		expect(view.editorContainer.children[0]).toBe(question);
		cancel.abort();
		await answer;
	});

	it("attributes ctx.ui.runSlashCommand as extension and direct editor slash commands as human (PIF-494)", async () => {
		const seen: Array<{ args: string; inputOrigin: unknown }> = [];
		const release = Promise.withResolvers<undefined>();
		const { run, submit, setResponses, session } = await terminal({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("probe-origin", {
						handler: async (args, ctx) => {
							seen.push({ args, inputOrigin: ctx.inputOrigin });
							ctx.reportCommandResult?.({ kind: "applied", detail: "recorded" });
						},
					});
				},
			],
		});
		setResponses([
			async () => {
				await release.promise;
				return fauxAssistantMessage("done");
			},
		]);

		const active = session.prompt("working");
		await vi.waitFor(() => expect(session.isStreaming).toBe(true));
		expect(await run("/probe-origin via-ext")).toEqual({ kind: "applied", detail: "recorded" });
		await submit("/probe-origin via-editor");
		release.resolve(undefined);
		await active;

		expect(seen).toEqual([
			{ args: "via-ext", inputOrigin: { kind: "extension" } },
			{ args: "via-editor", inputOrigin: { kind: "human" } },
		]);
	});
});
