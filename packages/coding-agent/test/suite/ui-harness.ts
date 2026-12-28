import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Message } from "@earendil-works/pi-ai";
import { type AutocompleteProvider, Container, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui";
import { onTestFinished } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import { CustomEditor } from "../../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

export type TestInteractiveViewState = {
	isInitialized: boolean;
	defaultEditor: CustomEditor;
	autocompleteProvider: AutocompleteProvider | undefined;
	chatContainer: Container;
	pendingMessagesContainer: Container;
	editorContainer: Container;
	setupKeyHandlers: () => void;
	setupEditorSubmitHandler: () => void;
	bindCurrentSessionExtensions: () => Promise<void>;
	subscribeToAgent: () => void;
	setToolsExpanded: (expanded: boolean) => void;
	showSettingsSelector: () => void;
};

export interface TestInteractiveView {
	view: TestInteractiveViewState;
	terminal: VirtualTerminal;
	rebind: () => Promise<void>;
	submit: (text: string) => Promise<void>;
	text: () => string;
}

class TestAgentSessionRuntime extends AgentSessionRuntime {
	private rebindHandler: ((session: AgentSession) => Promise<void>) | undefined;

	override setRebindSession(rebindSession?: (session: AgentSession) => Promise<void>): void {
		this.rebindHandler = rebindSession;
		super.setRebindSession(rebindSession);
	}

	async triggerRebind(): Promise<void> {
		if (this.rebindHandler) {
			await this.rebindHandler(this.session);
		}
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertTestInteractiveViewState(value: unknown): asserts value is TestInteractiveViewState {
	if (
		!isRecord(value) ||
		typeof value.isInitialized !== "boolean" ||
		!(value.defaultEditor instanceof CustomEditor) ||
		!(value.chatContainer instanceof Container) ||
		!(value.pendingMessagesContainer instanceof Container) ||
		!(value.editorContainer instanceof Container) ||
		typeof value.setupKeyHandlers !== "function" ||
		typeof value.setupEditorSubmitHandler !== "function" ||
		typeof value.bindCurrentSessionExtensions !== "function" ||
		typeof value.subscribeToAgent !== "function" ||
		typeof value.setToolsExpanded !== "function" ||
		typeof value.showSettingsSelector !== "function"
	) {
		throw new Error("InteractiveMode instance did not expose expected test view state");
	}
}

export function createTestAgentSessionRuntime(harness: Harness): TestAgentSessionRuntime {
	return new TestAgentSessionRuntime(
		harness.session,
		{
			cwd: harness.tempDir,
			agentDir: harness.tempDir,
			modelRuntime: harness.session.modelRuntime,
			settingsManager: harness.settingsManager,
			resourceLoader: harness.session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("runtime replacement is not used in this test");
		},
	);
}

export function getInteractiveModeRenderer(mode: InteractiveMode): TuiMainScreen | TuiAltScreen {
	const target: unknown = mode;
	if (!isRecord(target)) {
		throw new Error("InteractiveMode instance is not an object");
	}
	const renderer = target.renderer;
	if (renderer instanceof TuiAltScreen || renderer instanceof TuiMainScreen) {
		return renderer;
	}
	throw new Error("InteractiveMode instance did not expose a TUI renderer");
}

export async function createTestInteractiveView(
	harness: Harness,
	options: { width?: number; height?: number } = {},
): Promise<TestInteractiveView> {
	const width = options.width ?? 80;
	const height = options.height ?? 40;
	initTheme("dark");
	const terminal = new VirtualTerminal(width, height);
	const runtime = createTestAgentSessionRuntime(harness);
	const mode = new InteractiveMode(runtime, { terminal });
	const view: unknown = mode;
	assertTestInteractiveViewState(view);
	view.isInitialized = true;
	view.setupKeyHandlers();
	view.setupEditorSubmitHandler();
	await view.bindCurrentSessionExtensions();
	view.subscribeToAgent();
	onTestFinished(() => mode.stop("resume-hint"));
	const submit = async (text: string): Promise<void> => {
		await Promise.resolve(view.defaultEditor.onSubmit?.(text));
	};
	const text = (): string => stripAnsi(view.chatContainer.render(width).join("\n"));
	return {
		view,
		terminal,
		rebind: (): Promise<void> => runtime.triggerRebind(),
		submit,
		text,
	};
}

export interface ExportedToolCard {
	call?: string[];
	collapsed?: string[];
	expanded?: string[];
}

/** The text rows of an exported HTML card part, without markup. */
function cardRows(html: string | undefined): string[] | undefined {
	return html
		?.split("</div>")
		.filter((row) => row !== "")
		.map((row) =>
			row
				.replace(/<[^>]+>/g, "")
				.replace(/&nbsp;/g, "")
				.trimEnd(),
		);
}

function readOptionalHtmlField(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	if (value !== undefined && typeof value !== "string") {
		throw new Error(`Expected exported tool card ${key} to be a string`);
	}
	return value;
}

/** Saves the messages in a session with the extensions, exports it, and returns what the page holds per call id. */
export async function exportSessionToolCards(
	extensionFactories: NonNullable<HarnessOptions["extensionFactories"]>,
	messages: Message[],
): Promise<Record<string, ExportedToolCard>> {
	const dir = mkdtempSync(join(tmpdir(), "pi-export-cards-"));
	const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
	const harness = await createHarness({ extensionFactories, sessionManager });
	onTestFinished(async () => {
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
		rmSync(dir, { recursive: true, force: true });
	});
	sessionManager.appendMessage({ role: "user", content: "Go.", timestamp: 1 });
	for (const message of messages) {
		sessionManager.appendMessage(message);
	}

	const html = readFileSync(await harness.session.exportToHtml(join(dir, "export.html")), "utf8");
	const match = /<script id="session-data" type="application\/json"( data-encoding="gzip")?>([^<]*)<\/script>/.exec(
		html,
	);
	const rawPayload = Buffer.from(match?.[2] ?? "", "base64");
	const jsonText =
		match?.[1] !== undefined && match[1] !== ""
			? gunzipSync(rawPayload).toString("utf8")
			: rawPayload.toString("utf8");
	const parsed: unknown = JSON.parse(jsonText);
	if (!isRecord(parsed)) {
		throw new Error("Expected exported session JSON object");
	}
	if (parsed.renderedTools !== undefined && !isRecord(parsed.renderedTools)) {
		throw new Error("Expected exported renderedTools record");
	}
	const rawRendered = isRecord(parsed.renderedTools) ? parsed.renderedTools : {};
	const entries: [string, ExportedToolCard][] = [];
	for (const [id, rawCard] of Object.entries(rawRendered)) {
		if (!isRecord(rawCard)) {
			throw new Error("Expected exported tool card record");
		}
		entries.push([
			id,
			{
				call: cardRows(readOptionalHtmlField(rawCard, "callHtml")),
				collapsed: cardRows(readOptionalHtmlField(rawCard, "resultHtmlCollapsed")),
				expanded: cardRows(readOptionalHtmlField(rawCard, "resultHtmlExpanded")),
			},
		]);
	}
	return Object.fromEntries(entries);
}
