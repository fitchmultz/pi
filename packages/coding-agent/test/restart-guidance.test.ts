import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { streamSimple as codexStream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { streamSimple as completionsStream } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as responsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getRestartRuntimeWorker } from "../src/cli/launcher.ts";
import {
	MANAGED_CLI_ENV,
	MANAGED_INVOCATION_ENV,
	MANAGED_PROTOCOL_ENV,
	MANAGED_PROTOCOL_VERSION,
	MANAGED_WORKER_ENV,
	RESTART_HANDOFF_ENV,
	RESTART_SOCKET_ENV,
} from "../src/cli/restart-protocol.ts";
import type { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { BackgroundWork } from "../src/core/background-work.ts";
import { clearExtensionCache } from "../src/core/extensions/loader.ts";
import type { ExtensionFactory, ExtensionUIContext } from "../src/core/extensions/types.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { getGitUpdateMarkerPath } from "../src/core/package-manager.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { type Settings, SettingsManager } from "../src/core/settings-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import restartExtension, { createManagedRestart } from "../src/extensions/restart/index.ts";
import * as staleSourceWatch from "../src/extensions/restart/watch.ts";
import * as fsWatch from "../src/utils/fs-watch.ts";
import { createTestUiContext } from "./suite/harness.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

function parseJsonObject(text: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (!isRecord(parsed)) {
		throw new Error("Expected JSON object");
	}
	return parsed;
}

function requireSessionFile(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (file === undefined) {
		throw new Error("Expected session file");
	}
	return file;
}

function requirePayload(value: unknown): Payload {
	if (!isRecord(value)) {
		throw new Error("Expected payload object");
	}
	const cloned = structuredClone(value);
	const payload: Payload = {};
	if ("messages" in cloned) {
		if (!isUnknownArray(cloned.messages)) {
			throw new Error("Expected payload messages array");
		}
		payload.messages = cloned.messages;
	}
	if ("input" in cloned) {
		if (!isUnknownArray(cloned.input)) {
			throw new Error("Expected payload input array");
		}
		payload.input = cloned.input;
	}
	if ("instructions" in cloned) {
		if (typeof cloned.instructions !== "string") {
			throw new Error("Expected payload instructions string");
		}
		payload.instructions = cloned.instructions;
	}
	if ("tools" in cloned) {
		if (!isUnknownArray(cloned.tools)) {
			throw new Error("Expected payload tools array");
		}
		payload.tools = cloned.tools;
	}
	return payload;
}

// Vitest's fork supplies real IPC admission; the actual owner creates/cleans its native socket.
// No launcher replacement or installed runtime is involved in this source-level regression.
async function managedFixture(
	options: {
		sessionFile?: string;
		extensions?: ExtensionFactory[];
		/** Settings on top of the fixture's. With `packages`, the loader loads their extensions from disk. */
		settings?: Partial<Settings>;
		mode?: "tui" | "print";
		ui?: Partial<ExtensionUIContext>;
		beforeBind?: (session: AgentSession) => void;
	} = {},
) {
	const root = mkdtempSync(join(tmpdir(), "pi-restart-guidance-"));
	const disconnectHandlers = new Set(process.listeners("disconnect"));
	const messageHandlers = new Set(process.listeners("message"));
	expect(typeof Reflect.get(process, "send")).toBe("function");
	expect(process.connected).toBe(true);
	vi.stubEnv(MANAGED_CLI_ENV, "1");
	vi.stubEnv(MANAGED_PROTOCOL_ENV, MANAGED_PROTOCOL_VERSION);
	const managed = createManagedRestart();
	expect(managed).toBeDefined();
	if (!managed) {
		throw new Error("Expected managed restart owner");
	}
	// The managed owner unrefs IPC, but Vitest loads modules for this worker over that channel. Without
	// the reference, the worker exits when such a load is all it waits for, as the lazy imports of the
	// first extension loaded from disk are.
	process.channel?.ref();
	const faux = fauxProvider();
	const sessionManager =
		options.sessionFile !== undefined ? SessionManager.open(options.sessionFile) : SessionManager.create(root, root);
	const cwd = sessionManager.getCwd();
	const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", ...options.settings });
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: join(root, "agent"),
		settingsManager,
		noExtensions: options.settings?.packages === undefined,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [
			(pi) => {
				pi.registerProvider("faux", {
					api: faux.api,
					baseUrl: faux.getModel().baseUrl,
					apiKey: "faux-key",
					models: faux.models,
					streamSimple: (...args) => faux.provider.streamSimple(...args),
				});
				pi.registerTool({
					name: "work",
					label: "Work",
					description: "Offline work",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "done" }], details: undefined }),
				});
			},
			...(options.extensions ?? []),
			restartExtension,
		],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: join(root, "agent"),
		resourceLoader: loader,
		modelRuntime: await ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath: null }),
		model: faux.getModel(),
		settingsManager,
		tools: ["work"],
		sessionManager,
	});
	const h = { session, sessionManager };
	let closed = false;
	const close = async () => {
		if (closed) {
			return;
		}
		closed = true;
		// Public reload emits session_shutdown; print mode prevents reopening control during cleanup.
		await h.session.bindExtensions({ mode: "print" });
		await h.session.reload();
		await h.session.dispose();
		for (const handler of process.listeners("disconnect")) {
			if (!disconnectHandlers.has(handler)) {
				process.removeListener("disconnect", handler);
			}
		}
		for (const handler of process.listeners("message")) {
			if (!messageHandlers.has(handler)) {
				process.removeListener("message", handler);
			}
		}
	};
	cleanups.push(async () => {
		await close();
		rmSync(root, { recursive: true, force: true });
	});
	let shutdownRequested = false;
	// As the CLI does before the mode binds the extensions.
	options.beforeBind?.(session);
	managed.bindSession(() => h.session);
	await h.session.bindExtensions({
		mode: options.mode ?? "tui",
		uiContext: createTestUiContext(options.ui),
		shutdownHandler: () => {
			shutdownRequested = true;
		},
	});
	await h.session.setModel(faux.getModel());
	if (options.mode !== "print" && process.env[RESTART_SOCKET_ENV] === undefined) {
		throw new Error("Expected restart socket env in managed TUI mode");
	}
	const requests: TranscriptContext[] = [];
	const response =
		(tools = false) =>
		(context: TranscriptContext) => {
			requests.push(structuredClone(context));
			return tools
				? fauxAssistantMessage([fauxToolCall("work", {}), fauxToolCall("work", {})], { stopReason: "toolUse" })
				: fauxAssistantMessage("done");
		};
	const wake = async () => {
		faux.setResponses([response(true), response()]);
		await h.session.sendCustomMessage(
			{ customType: "wake", content: "Wake receipt", display: false },
			{ triggerTurn: true },
		);
	};
	return { h, faux, requests, response, wake, close, managed, shutdownRequested: () => shutdownRequested };
}

interface Payload {
	messages?: unknown[];
	input?: unknown[];
	instructions?: string;
	tools?: unknown[];
}

async function payloads(
	contexts: TranscriptContext[],
	api: "openai-completions" | "openai-responses" | "openai-codex-responses",
	completionsCompatOverride?: Record<string, unknown>,
) {
	const model: Model<typeof api> = {
		id: api === "openai-completions" ? "glm-5.3" : "gpt-6.1-sol",
		name: "Offline serializer fixture",
		api,
		provider: api === "openai-codex-responses" ? "openai-codex" : "openai",
		baseUrl: "https://example.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 1000,
		compat:
			api === "openai-completions"
				? { supportsDeveloperRole: false, ...completionsCompatOverride }
				: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
	};
	const captures: Payload[] = [];
	for (const context of contexts) {
		const options = {
			apiKey: `x.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.x`,
			onPayload(value: unknown) {
				captures.push(requirePayload(value));
				throw new Error("offline payload captured");
			},
		};
		const runStream = () => {
			if (api === "openai-completions") {
				return completionsStream({ ...model, api }, context, options);
			}
			if (api === "openai-responses") {
				return responsesStream({ ...model, api }, context, options);
			}
			return codexStream({ ...model, api }, context, options);
		};
		const result = await runStream().result();
		expect(result.errorMessage).toContain("offline payload captured");
	}
	return captures;
}

async function expectStableRequests(contexts: TranscriptContext[]) {
	const completionCaptures = await payloads(contexts, "openai-completions");
	for (let i = 1; i < completionCaptures.length; i++) {
		const previous = completionCaptures[i - 1];
		const current = completionCaptures[i];
		expect(current.tools).toEqual(previous.tools);
		expect(current.messages?.[0]).toEqual(previous.messages?.[0]);
	}
	for (const api of ["openai-responses", "openai-codex-responses"] as const) {
		const captures = await payloads(contexts, api);
		for (let i = 1; i < captures.length; i++) {
			const previous = captures[i - 1];
			const current = captures[i];
			expect(current.tools).toEqual(previous.tools);
			expect(current.input?.slice(0, previous.input?.length)).toEqual(previous.input);
			expect(current.instructions).toEqual(previous.instructions);
		}
	}
}

function restartSection(context: TranscriptContext): string {
	const head = context.messages[0];
	expect(head.role).toBe("system");
	if (head.role !== "system") {
		throw new Error("Expected system head");
	}
	const restart = head.sections?.restart;
	expect(restart).toMatch(/^<restart>\nUse \/reload[\s\S]*\n<\/restart>$/);
	if (typeof restart !== "string") {
		throw new Error("Expected restart section");
	}
	return restart;
}

describe("actual managed restart guidance", () => {
	it.skipIf(process.platform === "win32")(
		"captures restart privately without changing a group-writable journal directory",
		async () => {
			const f = await managedFixture();
			const historicalImage = { type: "image" as const, mimeType: "image/png", data: "QUJD".repeat(4096) };
			f.h.sessionManager.appendMessage({
				role: "user",
				timestamp: 1,
				content: [{ type: "text", text: "historical image" }, historicalImage],
			});
			f.faux.setResponses([f.response()]);
			await f.h.session.prompt("save the native journal");
			const getEntriesSpy = vi.spyOn(f.h.sessionManager, "getEntries");
			const journalDir = f.h.sessionManager.getSessionDir();
			chmodSync(journalDir, 0o775);
			f.managed.bindInput(() => ({ busy: false, pendingInput: false }));
			f.managed.start();
			await f.h.session.prompt("/restart");
			await vi.waitFor(() => expect(f.shutdownRequested()).toBe(true));
			expect(f.managed.beginShutdown("extension")).toBe(true);
			const writeSpy = vi.spyOn(process, "send");
			try {
				expect(await f.managed.captureFinal(f.h.session)).toBe(true);
				await f.h.session.extensionRunner.emitMessageEnd({
					type: "message_end",
					message: fauxAssistantMessage("", { stopReason: "aborted" }),
				});
				await f.managed.completeShutdown();
				const sentMessage = writeSpy.mock.calls
					.map((call): unknown => call[0])
					.find((candidate) => isRecord(candidate) && candidate.type === "pi:restart");
				if (
					!isRecord(sentMessage) ||
					!isRecord(sentMessage.session) ||
					typeof sentMessage.session.workingSession !== "string"
				) {
					throw new Error("Missing restart handoff");
				}
				const workingSessionPath = sentMessage.session.workingSession;
				expect(dirname(workingSessionPath)).not.toBe(journalDir);
				expect(statSync(dirname(workingSessionPath)).mode & 0o777).toBe(0o700);
				expect(statSync(workingSessionPath).mode & 0o777).toBe(0o600);
				const raw = parseJsonObject(readFileSync(workingSessionPath, "utf8"));
				expect(raw.header).toMatchObject({ id: f.h.session.sessionId });
				expect(Object.hasOwn(raw, "entries")).toBe(false);
				const sessionFile = f.h.session.sessionFile;
				if (sessionFile === undefined) {
					throw new Error("Expected session file");
				}
				if (!isRecord(raw.journal)) {
					throw new Error("Expected journal metadata");
				}
				expect(raw.journal.bytes).toBe(statSync(sessionFile).size);
				expect(typeof raw.journal.crc32).toBe("number");
				expect(raw.journal.entryCount).toBe(f.h.sessionManager.getEntries({ images: "defer" }).length);
				expect(raw.journal.entryIdsSha256).toMatch(/^[a-f0-9]{64}$/);
				expect(Object.keys(raw.journal).sort()).toEqual(["bytes", "crc32", "entryCount", "entryIdsSha256"]);
				// Managed restart capture never calls getEntries() without { images: "defer" }.
				expect(getEntriesSpy.mock.calls.every(([opts]) => opts?.images === "defer")).toBe(true);
				expect(statSync(journalDir).mode & 0o777).toBe(0o775);
				expect(existsSync(sessionFile)).toBe(true);
				rmSync(dirname(workingSessionPath), { recursive: true });
			} finally {
				getEntriesSpy.mockRestore();
				writeSpy.mockRestore();
			}
		},
	);
	it("fails a committed shutdown without captured state even after an interrupt", async () => {
		const f = await managedFixture();
		f.faux.setResponses([f.response()]);
		await f.h.session.prompt("save the native journal");
		f.managed.bindInput(() => ({ busy: false, pendingInput: false }));
		f.managed.start();
		await f.h.session.prompt("/restart");
		await vi.waitFor(() => expect(f.shutdownRequested()).toBe(true));
		expect(f.managed.beginShutdown("extension")).toBe(true);

		f.managed.interrupt();
		await expect(f.managed.completeShutdown()).rejects.toThrow(
			"Managed restart has no complete native working-session state",
		);
	});

	it.each(["idle", "deferred"] as const)(
		"keeps the serialized head across %s wake, tools, and next user with one hook per run",
		async (delivery) => {
			const hooks: string[] = [];
			let queued = false;
			const f = await managedFixture({
				extensions: [
					(pi) => {
						pi.on("before_agent_start", (event) => {
							hooks.push(event.messageType);
						});
						pi.on("agent_settled", () => {
							if (delivery === "deferred" && !queued) {
								queued = true;
								pi.sendMessage(
									{ customType: "wake", content: "Wake receipt", display: false },
									{ triggerTurn: true },
								);
							}
						});
					},
				],
			});
			f.faux.setResponses(delivery === "deferred" ? [f.response(), f.response(true), f.response()] : [f.response()]);
			await f.h.session.prompt("Seed");
			if (delivery === "idle") {
				await f.wake();
			}
			await f.h.session.waitForIdle();
			expect(hooks).toEqual(["user", "custom"]);
			f.faux.setResponses([f.response()]);
			await f.h.session.prompt("Next user");
			expect(hooks).toEqual(["user", "custom", "user"]);
			expect(f.requests).toHaveLength(4);
			for (const request of f.requests) {
				restartSection(request);
			}
			expect(f.h.session.messages.filter((m) => m.role === "custom" && m.customType === "wake")).toHaveLength(1);
			await expectStableRequests(f.requests);
		},
	);

	it("survives actual reload and saved-session reopen with fresh factories", async () => {
		const f = await managedFixture();
		f.faux.setResponses([f.response()]);
		await f.h.session.prompt("Seed");
		await f.h.session.reload();
		await f.wake();
		const file = requireSessionFile(f.h.sessionManager);
		await f.close();
		const hooks: string[] = [];
		const reopened = await managedFixture({
			sessionFile: file,
			extensions: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						hooks.push(event.messageType);
					});
				},
			],
		});
		await reopened.wake();
		expect(hooks).toEqual(["custom"]);
		expect(f.requests).toHaveLength(3);
		expect(reopened.requests).toHaveLength(2);
		for (const request of [...f.requests, ...reopened.requests]) {
			restartSection(request);
		}
		await expectStableRequests([...f.requests, ...reopened.requests]);
	});

	it("supplies guidance and base sections from the first request of a fresh custom run", async () => {
		const hooks: string[] = [];
		const f = await managedFixture({
			extensions: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						hooks.push(event.messageType);
					});
				},
			],
		});
		await f.wake();
		expect(hooks).toEqual(["custom"]);
		expect(f.requests).toHaveLength(2);
		for (const request of f.requests) {
			restartSection(request);
		}
		// Custom-message runs prepare the full prompt before their first request (#10739), so the head stays stable.
		await expectStableRequests(f.requests);
	});

	it("appends actual guidance exactly once to post-hook forced text, never persists or revives it", async () => {
		const hooks: string[] = [];
		const f = await managedFixture({
			extensions: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						hooks.push(event.messageType);
						if (event.messageType === "user" && event.prompt === "Force") {
							const promptOptions = event.systemPromptOptions;
							promptOptions.forceSystemPrompt = "Exact forced text.";
						}
					});
				},
			],
		});
		f.faux.setResponses([f.response()]);
		await f.h.session.prompt("Seed");
		const guidance = restartSection(f.requests[0]).slice("<restart>\n".length, -"\n</restart>".length);
		f.faux.setResponses([f.response(true), f.response()]);
		await f.h.session.prompt("Force");
		expect(f.requests).toHaveLength(3);
		const postHook = `Exact forced text.\n\n${guidance}`;
		for (const request of f.requests.slice(1)) {
			expect(getCurrentSystemPrompt(request.messages)).toBe(postHook);
		}
		expect(readFileSync(requireSessionFile(f.h.sessionManager), "utf8")).not.toContain("Exact forced text.");
		await f.wake();
		expect(hooks).toEqual(["user", "user", "custom"]);
		expect(f.requests).toHaveLength(5);
		for (const request of f.requests.slice(3)) {
			restartSection(request);
			expect(getCurrentSystemPrompt(request.messages)).not.toContain("Exact forced text.");
		}
		const file = requireSessionFile(f.h.sessionManager);
		await f.close();
		const reopened = await managedFixture({ sessionFile: file });
		await reopened.wake();
		expect(reopened.requests).toHaveLength(2);
		for (const request of reopened.requests) {
			restartSection(request);
			expect(getCurrentSystemPrompt(request.messages)).not.toContain("Exact forced text.");
		}
	});

	it("does not advertise managed guidance when the owner has no active TUI control", async () => {
		const f = await managedFixture({ mode: "print" });
		f.faux.setResponses([f.response()]);
		await f.h.session.prompt("Seed");
		expect(getCurrentSystemPrompt(f.requests[0].messages)).not.toContain("<restart>");
	});

	it("gives a forked child session without managed control the parent's leading system message and a recorded removal", async () => {
		const f = await managedFixture();
		f.faux.setResponses([f.response()]);
		await f.h.session.prompt("Seed");
		const parentRequest = f.requests[0].messages;
		// A forked child's journal: its own header, then the parent's branch.
		const childRoot = mkdtempSync(join(tmpdir(), "pi-restart-guidance-child-"));
		cleanups.push(async () => rmSync(childRoot, { recursive: true, force: true }));
		const created = SessionManager.create(childRoot, childRoot);
		const file = requireSessionFile(created);
		const journal = [
			{ ...created.getHeader(), parentSession: f.h.sessionManager.getSessionFile() },
			...f.h.sessionManager.getBranch(),
		];
		writeFileSync(file, `${journal.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
		await f.close();
		const child = await managedFixture({ sessionFile: file, mode: "print" });
		child.faux.setResponses([child.response()]);
		await child.h.session.prompt("Child task");
		const childRequest = child.requests[0].messages;
		restartSection(f.requests[0]);
		// The provider's cached prefix and its thinking blocks stay valid only for the same leading bytes.
		expect(childRequest.slice(0, parentRequest.length)).toEqual(parentRequest);
		const later = childRequest
			.slice(parentRequest.length)
			.flatMap((message) => (message.role === "system" ? [message] : []));
		expect(later.map((message) => message.sections?.restart).filter((section) => section !== undefined)).toEqual([
			null,
		]);
		expect(getCurrentSystemPrompt(childRequest)).not.toContain("<restart>");
		// What the provider gets: an API that takes later system messages keeps the parent's start.
		for (const api of ["openai-responses", "openai-codex-responses"] as const) {
			const [parent, forked] = await payloads([f.requests[0], child.requests[0]], api);
			expect(forked.instructions).toEqual(parent.instructions);
			expect(forked.input?.slice(0, parent.input?.length)).toEqual(parent.input);
			expect(forked.tools).toEqual(parent.tools);
		}
		const [parentCompletions, forkedCompletions] = await payloads(
			[f.requests[0], child.requests[0]],
			"openai-completions",
			{ supportsMidConvoSystemMessages: true },
		);
		expect(forkedCompletions.messages?.slice(0, parentCompletions.messages?.length)).toEqual(
			parentCompletions.messages,
		);
		expect(JSON.stringify(forkedCompletions.messages?.slice(parentCompletions.messages?.length))).toContain(
			'Removed system prompt section \\"restart\\".',
		);
		// An API without them gets every later system message folded into the leading one.
		const [parent, forked] = await payloads([f.requests[0], child.requests[0]], "openai-completions");
		expect(JSON.stringify(parent.messages?.[0])).toContain("<restart>");
		expect(JSON.stringify(forked.messages?.[0])).not.toContain("<restart>");
	});

	it("adds the guidance to a leading system message that was recorded without it", async () => {
		// The journal of a window recorded before the guidance was a saved section has no `restart`
		// in its leading system message; a session first run without managed control records the same.
		const recorded = await managedFixture({ mode: "print" });
		recorded.faux.setResponses([recorded.response()]);
		await recorded.h.session.prompt("Seed");
		const recordedHead = recorded.requests[0].messages[0];
		if (recordedHead.role !== "system") {
			throw new Error("Expected system head");
		}
		expect(recordedHead.sections?.restart).toBeUndefined();
		const file = requireSessionFile(recorded.h.sessionManager);
		await recorded.close();
		const managed = await managedFixture({ sessionFile: file });
		await managed.wake();
		expect(managed.requests).toHaveLength(2);
		for (const request of managed.requests) {
			const section = restartSection(request);
			expect(request.messages[0]).toEqual({
				...recordedHead,
				sections: { ...recordedHead.sections, restart: section },
			});
		}
		await expectStableRequests(managed.requests);
	});
});

describe("stale extension code in a managed session", () => {
	/**
	 * A managed, idle session that loaded one package from disk. The clock is fake but runs, so the
	 * session works as usual and a test can skip the waits between two looks at the disk.
	 */
	async function staleFixture(
		settings: Partial<Settings> = {},
		prepare?: (packageDir: string) => void,
		beforeBind?: (packageDir: string, session: AgentSession) => void,
	) {
		// The status is colored, as the interactive mode's theme colors it.
		initTheme("dark");
		vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
		const root = mkdtempSync(join(tmpdir(), "pi-restart-stale-"));
		cleanups.push(async () => {
			vi.useRealTimers();
			clearExtensionCache();
			rmSync(root, { recursive: true, force: true });
		});
		const packageDir = join(root, "fixture-package");
		mkdirSync(packageDir);
		const setVersion = (version: string) =>
			writeFileSync(
				join(packageDir, "package.json"),
				JSON.stringify({ name: "fixture-package", version, pi: { extensions: ["./extension.ts"] } }),
			);
		setVersion("1.0.0");
		writeFileSync(join(packageDir, "extension.ts"), "export default function () {}\n");
		prepare?.(packageDir);
		const seen: {
			/** Latest `restart` footer status, and how often it was set: once per look at the disk. */
			status: string | undefined;
			looks: number;
			/** How often the editor was read: once per idle test. */
			editorReads: number;
			/** How often the session's background work was asked for. */
			workAsks: number;
			notices: string[];
		} = {
			status: "never set",
			looks: 0,
			editorReads: 0,
			workAsks: 0,
			notices: [],
		};
		const state: { draft: string; work: BackgroundWork[] } = { draft: "", work: [] };
		const f = await managedFixture({
			settings: { packages: [packageDir], ...settings },
			beforeBind: (session) => beforeBind?.(packageDir, session),
			extensions: [
				(pi) => {
					pi.on("background_work", () => {
						seen.workAsks++;
						return { work: state.work };
					});
				},
			],
			ui: {
				setStatus: (key, text) => {
					if (key !== "restart") {
						return;
					}
					seen.status = text;
					seen.looks++;
				},
				getEditorText: () => {
					seen.editorReads++;
					return state.draft;
				},
				notify: (message) => {
					seen.notices.push(message);
				},
			},
		});
		f.managed.bindInput(() => ({ busy: false, pendingInput: false }));
		f.managed.start();
		const prompt = async (text: string) => {
			f.faux.setResponses([f.response()]);
			await f.h.session.prompt(text);
		};
		/** Change the package during a session and let the session notice it. */
		const makeStale = async () => {
			setVersion("1.0.1");
			await prompt("After the change");
			await vi.waitFor(() => expect(seen.status).toContain("extensions changed on disk: /restart"));
		};
		return { ...f, prompt, makeStale, seen, state, packageDir };
	}

	it.runIf(process.platform === "darwin")(
		"covers a missed FSEvents startup edit once, then stops scanning",
		async () => {
			let root: string | undefined;
			const nativeWatch = fsWatch.watchWithErrorHandler;
			vi.spyOn(fsWatch, "watchWithErrorHandler").mockImplementation((path, listener, onError, options) => {
				if (path === root && options?.recursive === true) {
					setTimeout(
						() => writeFileSync(join(path, "extension.ts"), "export default function () { return 7; }\n"),
						200,
					);
					return nativeWatch(path, () => undefined, onError, options);
				}
				return nativeWatch(path, listener, onError, options);
			});
			const f = await staleFixture({}, (dir) => {
				root = realpathSync(dir);
			});
			await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
			const scans = vi.spyOn(f.h.session, "getStaleSources");
			await vi.advanceTimersByTimeAsync(3 * 60_000);
			expect(scans).not.toHaveBeenCalled();
		},
	);

	it("does not scan unchanged packages while idle", async () => {
		const f = await staleFixture({ restartWhenStale: true });
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const scan = vi.spyOn(f.h.session, "getStaleSources");
		await vi.advanceTimersByTimeAsync(3 * 60_000);
		expect(scan).not.toHaveBeenCalled();
	});

	it("recovers a dropped filesystem event at the next settled turn", async () => {
		const nativeWatch = fsWatch.watchWithErrorHandler;
		vi.spyOn(fsWatch, "watchWithErrorHandler").mockImplementation((path, _listener, onError, options) =>
			nativeWatch(path, () => undefined, onError, options),
		);
		const f = await staleFixture();
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		writeFileSync(join(f.packageDir, "extension.ts"), "export default function () { return 9; }\n");
		await f.prompt("Check after this turn");
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	it("keeps a direct parent watch for a package nested inside another loaded package", async () => {
		const watch = vi.spyOn(fsWatch, "watchWithErrorHandler");
		const settings: Partial<Settings> = {};
		const f = await staleFixture(settings, (dir) => {
			const outer = realpathSync(dir);
			const inner = join(outer, "inner");
			mkdirSync(inner);
			writeFileSync(
				join(inner, "package.json"),
				JSON.stringify({ name: "inner", pi: { extensions: ["./index.ts"] } }),
			);
			writeFileSync(join(inner, "index.ts"), "export default function () {}\n");
			settings.packages = [outer, inner];
		});
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const outer = realpathSync(f.packageDir);
		expect(watch.mock.calls.some(([path, , , options]) => path === outer && options?.recursive !== true)).toBe(true);
	});

	it("waits for a removed package to reappear without polling and resumes watching its files", async () => {
		const f = await staleFixture();
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const removed = join(dirname(f.packageDir), "removed");
		renameSync(f.packageDir, removed);
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
		const scans = vi.spyOn(f.h.session, "getStaleSources");
		await vi.advanceTimersByTimeAsync(120_000);
		expect(scans).not.toHaveBeenCalled();
		renameSync(removed, f.packageDir);
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		writeFileSync(join(f.packageDir, "extension.ts"), "export default function () { return 4; }\n");
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	it.each(["directory", "symlink"])("notices an idle package %s swap and follows nested edits", async (kind) => {
		const f = await staleFixture({}, (dir) => {
			if (kind === "symlink") {
				renameSync(dir, join(dirname(dir), "original"));
				symlinkSync("original", dir);
			}
		});
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const original = join(dirname(f.packageDir), "original");
		const replacement = join(dirname(f.packageDir), "replacement");
		mkdirSync(join(replacement, "src"), { recursive: true });
		for (const file of ["extension.ts", "package.json"]) {
			writeFileSync(join(replacement, file), readFileSync(join(f.packageDir, file)));
		}
		writeFileSync(join(replacement, "src", "helper.ts"), "// new code");
		if (kind === "directory") {
			renameSync(f.packageDir, original);
			renameSync(replacement, f.packageDir);
		} else {
			const next = join(dirname(f.packageDir), "next");
			symlinkSync("replacement", next);
			renameSync(next, f.packageDir);
		}
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
		unlinkSync(join(f.packageDir, "src", "helper.ts"));
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		writeFileSync(join(f.packageDir, "extension.ts"), "export default function () { return 1; }\n");
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	function prepareAlias(dir: string) {
		const nested = join(dir, "node_modules", "shared", "nested");
		mkdirSync(nested, { recursive: true });
		writeFileSync(join(nested, "helper.ts"), "// original");
		symlinkSync("node_modules/shared", join(dir, "lib"));
	}

	it("notices nested helper edits through an alias into an otherwise ignored directory", async () => {
		const f = await staleFixture({}, prepareAlias);
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		writeFileSync(join(f.packageDir, "node_modules", "shared", "nested", "helper.ts"), "// changed");
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	function linkedHelper(path: string) {
		return staleFixture({}, (dir) => {
			const shared = join(dir, "node_modules", "shared");
			mkdirSync(join(shared, "nested", "child"), { recursive: true });
			writeFileSync(join(shared, "nested", "helper.ts"), "// original");
			symlinkSync("nested/child", join(shared, "alias"));
			symlinkSync(`node_modules/shared/${path}/helper.ts`, join(dir, "helper.ts"));
		});
	}

	it.each(["nested", "alias/.."])("notices edits to a file linked inside node_modules/shared/%s", async (path) => {
		const f = await linkedHelper(path);
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		writeFileSync(join(f.packageDir, "node_modules", "shared", "nested", "helper.ts"), "// changed");
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	it("notices an intermediate symlink swap before .. in a linked helper's path", async () => {
		const f = await linkedHelper("alias/..");
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const shared = join(f.packageDir, "node_modules", "shared");
		mkdirSync(join(shared, "other", "child"), { recursive: true });
		writeFileSync(join(shared, "other", "helper.ts"), "// different");
		const next = join(shared, "next");
		symlinkSync("other/child", next);
		renameSync(next, join(shared, "alias"));
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	it.each(["creation", "removal"])("notices %s of a directory before .. in a linked helper's path", async (change) => {
		const f = await staleFixture({}, (dir) => {
			const shared = join(dir, "node_modules", "shared");
			mkdirSync(shared, { recursive: true });
			if (change === "removal") {
				mkdirSync(join(shared, "missing"));
			}
			writeFileSync(join(shared, "helper.ts"), "// newly reachable");
			symlinkSync("node_modules/shared/missing/../helper.ts", join(dir, "helper.ts"));
		});
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const directory = join(f.packageDir, "node_modules", "shared", "missing");
		if (change === "creation") {
			mkdirSync(directory);
		} else {
			rmSync(directory, { recursive: true });
		}
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	it("watches a file blocking a linked helper's directory until a directory replaces it", async () => {
		const f = await watchedFixture((dir) => {
			mkdirSync(join(dir, "node_modules"));
			writeFileSync(join(dir, "node_modules", "shared"), "not yet a directory");
			symlinkSync("node_modules/shared/nested/helper.ts", join(dir, "helper.ts"));
		});
		const scan = vi.spyOn(f.h.session, "getStaleSources");
		await vi.advanceTimersByTimeAsync(120_000);
		expect(scan).not.toHaveBeenCalled();
		const shared = join(f.packageDir, "node_modules", "shared");
		unlinkSync(shared);
		mkdirSync(join(shared, "nested"), { recursive: true });
		writeFileSync(join(shared, "nested", "helper.ts"), "// now reachable");
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	it("notices an ignored selector retargeted from outside the package to an internal directory", async () => {
		const f = await staleFixture({}, (dir) => {
			const modules = join(dir, "node_modules");
			const outside = join(dirname(dir), "outside");
			mkdirSync(outside);
			mkdirSync(join(modules, "shared"), { recursive: true });
			writeFileSync(join(modules, "shared", "helper.ts"), "// newly reachable");
			symlinkSync(outside, join(modules, "selector"));
			symlinkSync("node_modules/selector", join(dir, "lib"));
		});
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const modules = join(f.packageDir, "node_modules");
		symlinkSync("shared", join(modules, "next"));
		renameSync(join(modules, "next"), join(modules, "selector"));
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	it.each(["shared", "node_modules"])("follows a dangling package alias when %s is recreated", async (removed) => {
		const f = await staleFixture({}, prepareAlias);
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const modules = join(f.packageDir, "node_modules");
		const nested = join(modules, "shared", "nested");
		rmSync(removed === "shared" ? join(modules, "shared") : modules, { recursive: true });
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
		// Let the post-attachment check finish so it cannot discover the recreation for us.
		await vi.waitFor(() => expect(f.seen.looks).toBeGreaterThanOrEqual(3));
		const scans = vi.spyOn(f.h.session, "getStaleSources");
		await vi.advanceTimersByTimeAsync(120_000);
		expect(scans).not.toHaveBeenCalled();
		mkdirSync(nested, { recursive: true });
		writeFileSync(join(nested, "helper.ts"), "// original");
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
	});

	it.each(["edit", "create", "replace"])(
		"watches a linked helper directly in the home directory on %s without watching above home",
		async (action) => {
			const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-linked-home-")));
			cleanups.push(async () => rmSync(home, { recursive: true, force: true }));
			vi.stubEnv("HOME", home);
			vi.stubEnv("USERPROFILE", home);
			const watch = vi.spyOn(fsWatch, "watchWithErrorHandler");
			const helper = join(home, "helper.ts");
			if (action !== "create") {
				writeFileSync(helper, "// original");
			}
			const f = await staleFixture({}, (dir) => symlinkSync(helper, join(dir, "helper.ts")));
			await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
			if (action === "replace") {
				const next = join(home, "next");
				writeFileSync(next, "// changed");
				renameSync(next, helper);
			} else {
				writeFileSync(helper, "// changed");
			}
			await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
			const paths = watch.mock.calls.map(([path]) => path);
			expect(paths).toContain(home);
			expect(paths).not.toContain(dirname(home));
		},
	);

	it("notices edits to external code linked into a package, including after retargeting", async () => {
		const f = await staleFixture({}, (dir) => {
			const external = join(dirname(dir), "external");
			mkdirSync(external);
			writeFileSync(join(external, "a.ts"), "// original");
			writeFileSync(join(external, "b.ts"), "// original");
			symlinkSync("../external/a.ts", join(dir, "helper.ts"));
		});
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const external = join(dirname(f.packageDir), "external");
		writeFileSync(join(external, "a.ts"), "// changed outside");
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
		const next = join(f.packageDir, "next");
		symlinkSync("../external/b.ts", next);
		renameSync(next, join(f.packageDir, "helper.ts"));
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		writeFileSync(join(external, "b.ts"), "// changed new target");
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	it("follows a replaced ancestor of a deeply nested external helper", async () => {
		const watch = vi.spyOn(fsWatch, "watchWithErrorHandler");
		const deps = realpathSync(mkdtempSync(join(tmpdir(), "pi-external-deps-")));
		cleanups.push(async () => rmSync(deps, { recursive: true, force: true }));
		const helper = join("src", "nested", "helper.ts");
		const f = await staleFixture({}, (dir) => {
			for (const generation of ["live", "next"]) {
				const path = join(deps, generation, helper);
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, `// ${generation}`);
			}
			symlinkSync(join(deps, "live", helper), join(dir, "helper.ts"));
		});
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		// FSEvents streams at or above the common ancestor would wake Pi for unrelated siblings.
		const paths = watch.mock.calls.map(([path]) => realpathSync(path));
		expect(paths).not.toContain(dirname(deps));
		expect(paths).not.toContain(dirname(dirname(deps)));
		renameSync(join(deps, "live"), join(deps, "previous"));
		renameSync(join(deps, "next"), join(deps, "live"));
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
		expect(paths).toContain(deps);
		writeFileSync(join(deps, "live", helper), "// live");
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
	});

	it("updates the watched selectors when a new link chain reaches the same code", async () => {
		const f = await staleFixture({}, (dir) => {
			const modules = join(dir, "node_modules");
			for (const name of ["shared", "other"]) {
				mkdirSync(join(modules, name), { recursive: true });
				writeFileSync(join(modules, name, "helper.ts"), `// ${name}`);
			}
			symlinkSync("shared", join(modules, "first"));
			symlinkSync("shared", join(modules, "second"));
			symlinkSync("node_modules/first", join(dir, "lib"));
		});
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const modules = join(f.packageDir, "node_modules");
		const next = join(f.packageDir, "next");
		symlinkSync("node_modules/second", next);
		renameSync(next, join(f.packageDir, "lib"));
		await vi.waitFor(() => expect(f.seen.looks).toBeGreaterThan(1));
		expect(f.seen.status).toBeUndefined();
		symlinkSync("other", join(modules, "next"));
		renameSync(join(modules, "next"), join(modules, "second"));
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
		{ mode: 0o100, writable: false },
		{ mode: 0o300, writable: true },
	])(
		"handles a denied ancestor watch according to whether its children can be replaced ($writable)",
		async ({ mode, writable }) => {
			let blocked: string | undefined;
			const nativeWatch = fsWatch.watchWithErrorHandler;
			const watch = vi
				.spyOn(fsWatch, "watchWithErrorHandler")
				.mockImplementation((path, listener, onError, options) => {
					if (path === blocked) {
						onError(Object.assign(new Error("permission denied"), { code: "EACCES" }));
						return null;
					}
					return nativeWatch(path, listener, onError, options);
				});
			const f = await staleFixture({}, (dir) => {
				const deps = join(realpathSync(dirname(dir)), "deps");
				for (const name of ["live", "next"]) {
					mkdirSync(join(deps, name), { recursive: true });
					writeFileSync(join(deps, name, "helper.ts"), `// ${name}`);
				}
				symlinkSync("../deps/live/helper.ts", join(dir, "helper.ts"));
				chmodSync(deps, mode);
				cleanups.push(async () => chmodSync(deps, 0o700));
				blocked = deps;
			});
			await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
			expect(watch.mock.calls.some(([path]) => path === blocked)).toBe(true);
			const scans = vi.spyOn(f.h.session, "getStaleSources");
			if (writable) {
				const deps = join(dirname(f.packageDir), "deps");
				renameSync(join(deps, "live"), join(deps, "previous"));
				renameSync(join(deps, "next"), join(deps, "live"));
			}
			await vi.advanceTimersByTimeAsync(60_000);
			expect(scans.mock.calls.length > 0).toBe(writable);
			if (!writable) {
				writeFileSync(join(f.packageDir, "extension.ts"), "export default function () { return 3; }\n");
			}
			await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
		},
	);

	it("falls back to timed scans when watches fail and stops polling after recovery", async () => {
		const watch = vi.spyOn(fsWatch, "watchWithErrorHandler").mockImplementation((_path, _listener, onError) => {
			onError(Object.assign(new Error("watch limit reached"), { code: "ENOSPC" }));
			return null;
		});
		const f = await staleFixture();
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const packageRoot = realpathSync(f.packageDir);
		expect(watch.mock.calls.some(([path]) => path === packageRoot)).toBe(true);
		watch.mockRestore();
		writeFileSync(join(f.packageDir, "extension.ts"), "export default function () { return 2; }\n");
		await vi.advanceTimersByTimeAsync(60_000);
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		expect(f.seen.looks).toBe(2);
	});

	it("keeps healthy watches through a failed selector scan and replaces only the changed target", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-watch-selector-")));
		cleanups.push(async () => {
			vi.useRealTimers();
			rmSync(root, { recursive: true, force: true });
		});
		const selector = join(root, "package");
		const original = join(root, "original");
		const replacement = join(root, "replacement");
		mkdirSync(original);
		mkdirSync(replacement);
		symlinkSync(original, selector);
		const nativeWatch = fsWatch.watchWithErrorHandler;
		const watch = vi
			.spyOn(fsWatch, "watchWithErrorHandler")
			.mockImplementation((path, _listener, onError, options) =>
				nativeWatch(path, () => undefined, onError, options),
			);
		const check = vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined);
		const active = staleSourceWatch.watchStaleSources(
			[{ kind: "package", path: selector }],
			[],
			check,
			() => undefined,
		);
		cleanups.push(async () => active.close());
		await vi.advanceTimersByTimeAsync(500);
		const parentIndex = watch.mock.calls.findIndex(([path]) => path === root);
		const originalIndex = watch.mock.calls.findIndex(([path]) => path === original);
		const parent = watch.mock.results[parentIndex];
		const originalWatch = watch.mock.results[originalIndex];
		if (
			parentIndex < 0 ||
			parent.type !== "return" ||
			!parent.value ||
			originalIndex < 0 ||
			originalWatch.type !== "return" ||
			!originalWatch.value
		) {
			throw new Error("Missing selector or target watch");
		}
		const listener = watch.mock.calls[parentIndex][1];
		const closeParent = vi.spyOn(parent.value, "close");
		const closeOriginal = vi.spyOn(originalWatch.value, "close");
		unlinkSync(selector);
		symlinkSync(selector, selector);
		listener("rename", "package");
		await waitForImmediate();
		await vi.advanceTimersByTimeAsync(500);
		expect(closeParent).not.toHaveBeenCalled();
		expect(closeOriginal).not.toHaveBeenCalled();

		// No second event is needed: recovering from the failed plan uses the bounded fallback scan.
		unlinkSync(selector);
		symlinkSync(replacement, selector);
		await vi.advanceTimersByTimeAsync(61_000);
		expect(watch.mock.calls.map(([path]) => path)).toEqual([root, original, replacement]);
		expect(closeParent).not.toHaveBeenCalled();
		expect(closeOriginal).toHaveBeenCalledOnce();
		expect(check).toHaveBeenCalledTimes(3);
	});

	async function watchedFixture(prepare?: (dir: string) => void) {
		const watch = vi.spyOn(fsWatch, "watchWithErrorHandler");
		const f = await staleFixture({}, prepare);
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		const root = realpathSync(f.packageDir);
		const packageWatcher = () => {
			const index = watch.mock.calls.findLastIndex(([path]) => path === root);
			const result = watch.mock.results[index];
			if (index < 0 || result.type !== "return" || !result.value) {
				throw new Error("Missing package watch");
			}
			return result.value;
		};
		const write = async (name: string, body: string) => {
			const event = once(packageWatcher(), "change");
			writeFileSync(join(f.packageDir, name), body);
			await event;
		};
		// FSEvents can replay fixture creation after startup. Observe a complete batch before
		// attributing a scan to a specific write (or the absence of one).
		const before = f.seen.looks;
		await write("extension.ts", "export default function () {}\n");
		await vi.waitFor(() => expect(f.seen.looks).toBeGreaterThan(before));
		return { ...f, packageWatcher, write };
	}

	it("ignores writes outside the package hash but notices moving an entire directory of code", async () => {
		const f = await watchedFixture();
		const scan = vi.spyOn(f.h.session, "getStaleSources");
		for (const name of ["debug.log", "session.jsonl", "README.md", "types.d.ts", "tsconfig.json"]) {
			await f.write(name, "new contents");
		}
		await vi.advanceTimersByTimeAsync(1000);
		expect(scan).not.toHaveBeenCalled();
		const stage = join(dirname(f.packageDir), "stage");
		mkdirSync(stage);
		writeFileSync(join(stage, "helper.ts"), "// new code");
		const src = join(f.packageDir, "src");
		renameSync(stage, src);
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
		renameSync(src, stage);
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
	});

	it("checks a sustained stream of changes within one batch from the first event", async () => {
		const f = await watchedFixture();
		vi.setTimerTickMode("manual");
		const scan = vi.spyOn(f.h.session, "getStaleSources");
		for (let i = 0; i < 3; i++) {
			await f.write("extension.ts", `export default function () { return ${i}; }`);
			await vi.advanceTimersByTimeAsync(200);
		}
		expect(scan).toHaveBeenCalledOnce();
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
	});

	it("ignores dependency writes even when the filesystem watcher does not filter subtrees", async () => {
		const nativeWatch = fsWatch.watchWithErrorHandler;
		vi.spyOn(fsWatch, "watchWithErrorHandler").mockImplementation((path, listener, onError, options) =>
			nativeWatch(
				path,
				listener,
				onError,
				options?.recursive === true ? { recursive: true, persistent: false } : options,
			),
		);
		const f = await watchedFixture((dir) => mkdirSync(join(dir, "node_modules")));
		const scan = vi.spyOn(f.h.session, "getStaleSources");
		await f.write(join("node_modules", "unused.js"), "// dependency update");
		await vi.advanceTimersByTimeAsync(1000);
		expect(scan).not.toHaveBeenCalled();
	});

	it("recovers a watch that fails after startup and closes its replacement on shutdown", async () => {
		const f = await watchedFixture();
		const first = f.packageWatcher();
		const looks = f.seen.looks;
		first.emit("error", new Error("watch failed"));
		await vi.advanceTimersByTimeAsync(60_000);
		await vi.waitFor(() => expect(f.seen.looks).toBe(looks + 1));
		const replacement = f.packageWatcher();
		expect(replacement).not.toBe(first);
		const close = vi.spyOn(replacement, "close");
		await f.close();
		expect(close).toHaveBeenCalledOnce();
	});

	it("shows a footer status once loaded code changed on disk, clears it on reload, and sends the model nothing", async () => {
		const f = await staleFixture();
		await f.prompt("Before the change");
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());

		await f.makeStale();
		await f.prompt("With the status shown");

		// Same tools and system prompt, and each request only extends the one before it.
		expect(f.requests).toHaveLength(3);
		await expectStableRequests(f.requests);
		expect(JSON.stringify(f.requests)).not.toContain("changed on disk");

		await f.h.session.reload();
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
	});

	it("leaves a stale session alone unless restartWhenStale is on", async () => {
		const f = await staleFixture();
		await f.makeStale();
		const looks = f.seen.looks;
		// Only automatic restart needs a retry timer.
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		expect(f.seen.looks).toBe(looks);
		expect(f.seen).toMatchObject({ editorReads: 0, workAsks: 0, notices: [] });
		expect(f.shutdownRequested()).toBe(false);
	});

	it("reconsiders known stale code when automatic restarts are enabled before the next turn settles", async () => {
		const f = await staleFixture();
		await f.makeStale();
		f.h.session.settingsManager.applyOverrides({ restartWhenStale: true });
		const looks = f.seen.looks;
		await f.prompt("Use the new setting");
		await vi.waitFor(() => expect(f.seen.looks).toBeGreaterThan(looks));
		expect(f.shutdownRequested()).toBe(false);
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.waitFor(() => expect(f.shutdownRequested()).toBe(true));
	});

	it("restarts an idle stale session through the managed restart, after the quiet period", async () => {
		const f = await staleFixture({ restartWhenStale: true });
		await f.prompt("Save the journal");
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());
		writeFileSync(join(f.packageDir, "extension.ts"), "export default function () { return 42; }\n");
		await vi.waitFor(() => expect(f.seen.status).toContain("extensions changed on disk: /restart"));
		const looks = f.seen.looks;
		await vi.advanceTimersByTimeAsync(29_000);
		expect(f.seen.looks).toBe(looks);
		expect(f.shutdownRequested()).toBe(false);

		await vi.advanceTimersByTimeAsync(1_000);
		await vi.waitFor(() => expect(f.shutdownRequested()).toBe(true));
		expect(f.seen.notices).toEqual(["Extensions changed on disk; restarting Pi on the same saved session."]);
		// The same handoff as `/restart` without a continuation: the session, and no message to run.
		expect(f.managed.beginShutdown("extension")).toBe(true);
		const send = vi.spyOn(process, "send");
		try {
			expect(await f.managed.captureFinal(f.h.session)).toBe(true);
			await f.managed.completeShutdown();
			const handoff = send.mock.calls
				.map((call): unknown => call[0])
				.find((candidate) => isRecord(candidate) && candidate.type === "pi:restart");
			if (!isRecord(handoff) || !isRecord(handoff.session) || typeof handoff.session.workingSession !== "string") {
				throw new Error("Expected pi:restart handoff");
			}
			expect(handoff.request).toEqual({});
			expect(handoff).toMatchObject({
				session: { sessionId: f.h.session.sessionId, sessionFile: f.h.session.sessionFile },
			});
			rmSync(dirname(handoff.session.workingSession), { recursive: true });
		} finally {
			send.mockRestore();
		}
	});

	it.each([
		{
			blocker: "an unsent draft",
			block: (f: Awaited<ReturnType<typeof staleFixture>>) => {
				const { state } = f;
				state.draft = "half a thought";
				return () => {
					state.draft = "";
				};
			},
			decided: (f: Awaited<ReturnType<typeof staleFixture>>) => f.seen.editorReads,
		},
		{
			blocker: "an unfinished package update",
			block: (f: Awaited<ReturnType<typeof staleFixture>>) => {
				// As `pi update` leaves it between moving the commit and finishing the install.
				const marker = getGitUpdateMarkerPath(f.packageDir);
				writeFileSync(marker, "");
				return () => rmSync(marker);
			},
			decided: (f: Awaited<ReturnType<typeof staleFixture>>) => f.seen.looks,
		},
		{
			blocker: "background work",
			block: (f: Awaited<ReturnType<typeof staleFixture>>) => {
				const { state } = f;
				state.work = [{ id: "run-1", description: "run is active", cancel: async () => undefined }];
				return () => {
					state.work = [];
				};
			},
			decided: (f: Awaited<ReturnType<typeof staleFixture>>) => f.seen.workAsks,
		},
	])("postpones the restart silently during $blocker, then restarts", async ({ block, decided }) => {
		const f = await staleFixture({ restartWhenStale: true });
		await f.makeStale();
		const unblock = block(f);
		const before = decided(f);
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.waitFor(() => expect(decided(f)).toBeGreaterThan(before));
		expect(f.seen.notices).toEqual([]);
		expect(f.shutdownRequested()).toBe(false);

		unblock();
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.waitFor(() => expect(f.shutdownRequested()).toBe(true));
	});

	it("restarts automatically when the only background work survives restart, and waits when mixed with fragile work", async () => {
		const f = await staleFixture({ restartWhenStale: true });
		await f.makeStale();
		f.state.work = [
			{ id: "bg-cmd-1", description: "watch-pr", survivesRestart: true, cancel: async () => undefined },
			{ id: "run-1", description: "in-process script", cancel: async () => undefined },
		];
		const asks = f.seen.workAsks;
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.waitFor(() => expect(f.seen.workAsks).toBeGreaterThan(asks));
		expect(f.shutdownRequested()).toBe(false);

		// Once only restart-safe work remains, the automatic restart proceeds without waiting for it.
		f.state.work = [
			{ id: "bg-cmd-1", description: "watch-pr", survivesRestart: true, cancel: async () => undefined },
		];
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.waitFor(() => expect(f.shutdownRequested()).toBe(true));
		expect(f.seen.notices).toEqual(["Extensions changed on disk; restarting Pi on the same saved session."]);
	});

	it("detects runtime symlink changes on disk and restarts when idle if restartWhenStale is enabled", async () => {
		const runtimeRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-runtime-stale-")));
		cleanups.push(async () => rmSync(runtimeRoot, { recursive: true, force: true }));
		const makeRuntime = (name: string) => {
			const bundle = join(runtimeRoot, name, "dist", "bundle");
			mkdirSync(bundle, { recursive: true });
			writeFileSync(join(bundle, "cli.js"), "");
			writeFileSync(join(bundle, "cli-worker.js"), "");
			return join(runtimeRoot, name);
		};
		const runtimeA = makeRuntime("A");
		const runtimeB = makeRuntime("B");
		const selector = join(runtimeRoot, "package");
		symlinkSync(runtimeA, selector);
		const bin = join(runtimeRoot, "bin");
		mkdirSync(bin);
		const invocation = join(bin, "pi");
		symlinkSync("../package/dist/bundle/cli.js", invocation);
		vi.stubEnv(MANAGED_INVOCATION_ENV, invocation);
		vi.stubEnv(MANAGED_WORKER_ENV, getRestartRuntimeWorker(runtimeA));
		const f = await staleFixture({ restartWhenStale: true });

		await f.prompt("Before runtime update");
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());

		const next = join(runtimeRoot, "next");
		symlinkSync(runtimeB, next);
		renameSync(next, selector);
		await vi.waitFor(() => expect(f.seen.status).toContain("pi changed on disk: /restart"));

		await vi.advanceTimersByTimeAsync(30_000);
		await vi.waitFor(() => expect(f.shutdownRequested()).toBe(true));
		expect(f.seen.notices).toEqual(["Pi changed on disk; restarting Pi on the same saved session."]);
	});

	it("combines runtime and extension staleness in status and notice messages", async () => {
		const runtimeRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-runtime-ext-stale-")));
		cleanups.push(async () => rmSync(runtimeRoot, { recursive: true, force: true }));
		const makeRuntime = (name: string) => {
			const bundle = join(runtimeRoot, name, "dist", "bundle");
			mkdirSync(bundle, { recursive: true });
			writeFileSync(join(bundle, "cli.js"), "");
			writeFileSync(join(bundle, "cli-worker.js"), "");
			return join(runtimeRoot, name);
		};
		const runtimeA = makeRuntime("A");
		const runtimeB = makeRuntime("B");
		const selector = join(runtimeRoot, "pi");
		symlinkSync(join(runtimeA, "dist", "bundle", "cli.js"), selector);

		vi.stubEnv(MANAGED_INVOCATION_ENV, selector);
		vi.stubEnv(MANAGED_WORKER_ENV, getRestartRuntimeWorker(runtimeA));
		const f = await staleFixture({ restartWhenStale: true });

		unlinkSync(selector);
		symlinkSync(join(runtimeB, "dist", "bundle", "cli.js"), selector);
		writeFileSync(
			join(f.packageDir, "package.json"),
			JSON.stringify({ name: "fixture-package", version: "1.0.2", pi: { extensions: ["./extension.ts"] } }),
		);
		await f.prompt("Both changed");
		await vi.waitFor(() => expect(f.seen.status).toContain("pi and extensions changed on disk: /restart"));

		await vi.advanceTimersByTimeAsync(30_000);
		await vi.waitFor(() => expect(f.shutdownRequested()).toBe(true));
		expect(f.seen.notices).toEqual(["Pi and extensions changed on disk; restarting Pi on the same saved session."]);
	});

	it("skips runtime update checks when pinned without managed invocation env", async () => {
		const runtimeRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-runtime-pinned-")));
		cleanups.push(async () => rmSync(runtimeRoot, { recursive: true, force: true }));
		const makeRuntime = (name: string) => {
			const bundle = join(runtimeRoot, name, "dist", "bundle");
			mkdirSync(bundle, { recursive: true });
			writeFileSync(join(bundle, "cli.js"), "");
			writeFileSync(join(bundle, "cli-worker.js"), "");
			return join(runtimeRoot, name);
		};
		const runtimeA = makeRuntime("A");
		const runtimeB = makeRuntime("B");
		const selector = join(runtimeRoot, "pi");
		symlinkSync(join(runtimeA, "dist", "bundle", "cli.js"), selector);

		delete process.env[MANAGED_INVOCATION_ENV];
		delete process.env[MANAGED_WORKER_ENV];
		const f = await staleFixture({ restartWhenStale: true });

		unlinkSync(selector);
		symlinkSync(join(runtimeB, "dist", "bundle", "cli.js"), selector);
		await f.prompt("Pinned runtime ignores symlink flip");
		await vi.waitFor(() => expect(f.seen.status).toBeUndefined());

		await vi.advanceTimersByTimeAsync(60_000);
		expect(f.shutdownRequested()).toBe(false);
		expect(f.seen.notices).toEqual([]);
	});

	it.each(["runtime", "extension", "manual", "early runtime", "early extension"])(
		"suppresses only the failed fallback target (%s change or request)",
		async (change) => {
			const staleRuntime = change !== "extension" && change !== "early extension";
			const early = change === "early runtime" || change === "early extension";
			const runtimeRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-runtime-fallback-")));
			cleanups.push(async () => rmSync(runtimeRoot, { recursive: true, force: true }));
			const makeRuntime = (name: string) => {
				const bundle = join(runtimeRoot, name, "dist", "bundle");
				mkdirSync(bundle, { recursive: true });
				writeFileSync(join(bundle, "cli.js"), "");
				writeFileSync(join(bundle, "cli-worker.js"), "");
				return join(runtimeRoot, name);
			};
			const runtimeA = makeRuntime("A");
			const runtimeB = makeRuntime("B");
			const runtimeC = makeRuntime("C");
			const selector = join(runtimeRoot, "pi");
			// Selector already points at failed candidate B while the rolled-back worker runs A.
			symlinkSync(join(runtimeB, "dist", "bundle", "cli.js"), selector);

			const seedSession = SessionManager.create(runtimeRoot, runtimeRoot);
			seedSession.appendMessage({ role: "user", content: "seed", timestamp: 1 });
			const workingSession = join(runtimeRoot, "fallback-working-session.json");
			writeFileSync(workingSession, JSON.stringify({ header: seedSession.getHeader(), entries: [] }));

			vi.stubEnv(MANAGED_INVOCATION_ENV, staleRuntime ? selector : undefined);
			vi.stubEnv(MANAGED_WORKER_ENV, staleRuntime ? getRestartRuntimeWorker(runtimeA) : undefined);
			vi.stubEnv(
				RESTART_HANDOFF_ENV,
				JSON.stringify({
					sessionId: seedSession.getSessionId(),
					sessionFile: requireSessionFile(seedSession),
					workingSession,
					failure: "Candidate runtime failed readiness check",
				}),
			);
			// Drive completed watch callbacks against real files without racing kernel delivery or hash I/O.
			const scan = Promise.withResolvers<Parameters<typeof staleSourceWatch.watchStaleSources>[2]>();
			vi.spyOn(staleSourceWatch, "watchStaleSources").mockImplementation((_sources, _files, check) => {
				scan.resolve(check);
				return { settled: () => undefined, close: () => undefined };
			});
			let initialScan: ReturnType<AgentSession["getStaleSources"]> | undefined;
			const f = await staleFixture({ restartWhenStale: true }, undefined, (dir, session) => {
				writeFileSync(join(dir, "extension.ts"), "export default function () { return 1; }\n");
				const read = session.getStaleSources.bind(session);
				vi.spyOn(session, "getStaleSources").mockImplementation(() => {
					const result = read();
					initialScan ??= result;
					return result;
				});
			});

			await f.prompt("After rollback");
			const check = await scan.promise;
			const isCurrent = () => true;
			const fixTarget = () => {
				if (staleRuntime) {
					unlinkSync(selector);
					symlinkSync(join(runtimeC, "dist", "bundle", "cli.js"), selector);
				} else {
					writeFileSync(join(f.packageDir, "extension.ts"), "export default function () { return 2; }\n");
				}
			};
			if (early) {
				// Let the startup snapshot finish reading; the debounced watcher hasn't run yet.
				await initialScan;
				fixTarget();
			}
			expect(await check(isCurrent)).toBe(early ? 30_000 : undefined);
			const badge = staleRuntime ? "pi and extensions" : "extensions";
			expect(f.seen.status).toContain(`${badge} changed on disk: /restart`);

			await vi.advanceTimersByTimeAsync(early ? 1 : 60_000);
			expect((await check(isCurrent)) !== undefined).toBe(early);
			expect(f.seen.workAsks).toBe(0);
			expect(f.shutdownRequested()).toBe(false);
			expect(f.seen.notices).toEqual(["Candidate runtime failed readiness check"]);

			if (change === "manual") {
				await f.h.session.prompt("/restart");
			} else {
				if (!early) {
					fixTarget();
					await check(isCurrent);
				}
				await vi.advanceTimersByTimeAsync(30_000);
				await check(isCurrent);
			}
			await vi.waitFor(() => expect(f.shutdownRequested()).toBe(true));
			expect(f.seen.notices.at(-1)).toBe(
				change === "manual"
					? "Restarting Pi; resuming the same saved session."
					: `${staleRuntime ? "Pi and extensions" : "Extensions"} changed on disk; restarting Pi on the same saved session.`,
			);
		},
	);
});
