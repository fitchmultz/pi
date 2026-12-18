/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import {
	type AssistantMessage,
	type ImageContent,
	isPersistentDeadlineExceeded,
	type MediaContent,
} from "@earendil-works/pi-ai";
import { notifyCliReady } from "../cli/restart-protocol.ts";
import type { QueuedPrompt } from "../core/agent-session.ts";
import type { AgentSessionRuntime } from "../core/agent-session-runtime.ts";
import { flushRawStdout, waitForRawStdoutBackpressure, writeRawStdout } from "../core/output-guard.ts";
import { promptAttachments } from "../core/prompt-attachments.ts";
import { killTrackedDetachedChildren } from "../utils/shell.ts";
import { writeDiagnosticsToStderr } from "./diagnostics-stderr.ts";
import { toJsonEvent } from "./json-event.ts";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Ordered media for the initial message, replacing initialImages. */
	initialAttachments?: MediaContent[];
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(runtimeHost: AgentSessionRuntime, options: PrintModeOptions): Promise<number> {
	const { mode, messages = [], initialMessage, initialAttachments, initialImages } = options;
	const media = initialAttachments ?? initialImages;
	let pending: QueuedPrompt[] = [
		...(initialMessage || media?.length ? [{ text: initialMessage ?? "", ...promptAttachments(media) }] : []),
		...messages.map((text) => ({ text })),
	];
	let restored = false;
	let exitCode = 0;
	// Recovery can remove a failed attempt from context before it knows whether it can retry.
	// Only a newer assistant response supersedes the outcome of this invocation.
	let assistantMsg: AssistantMessage | undefined;
	let session = runtimeHost.session;
	let unsubscribe: (() => void) | undefined;
	let unsubscribeBackpressure: (() => void) | undefined;
	let disposing: Promise<void> | undefined;
	// SIGTERM/SIGHUP received so far. Only a repeated signal forces exit during disposal.
	let signalCount = 0;
	const signalCleanupHandlers: Array<() => void> = [];

	// Callers share one disposal, so a signal during the final disposal waits for it to finish.
	const disposeRuntime = (): Promise<void> => {
		disposing ??= (async () => {
			unsubscribe?.();
			unsubscribeBackpressure?.();
			try {
				await runtimeHost.dispose();
				if (signalCount) return;
			} catch (cause) {
				const message = cause instanceof Error ? cause.message : String(cause);
				writeDiagnosticsToStderr([{ type: "error", message: `Print shutdown failed: ${message}` }]);
				exitCode = 1;
				// A signal also waits for failed cleanup to drain. A repeated signal can still force exit.
				await flushRawStdout();
				return;
			} finally {
				for (const cleanup of signalCleanupHandlers) cleanup();
			}
			await flushRawStdout();
		})();
		return disposing;
	};

	const registerSignalHandlers = (): void => {
		const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];

		for (const signal of signals) {
			const exitCode = signal === "SIGHUP" ? 129 : 143;
			const handler = () => {
				signalCount++;
				killTrackedDetachedChildren();
				if (signalCount > 1) process.exit(exitCode);
				void disposeRuntime().finally(() => {
					process.exit(exitCode);
				});
			};
			process.on(signal, handler);
			signalCleanupHandlers.push(() => process.off(signal, handler));
		}
	};

	registerSignalHandlers();

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
		if (disposing) return;
		writeDiagnosticsToStderr(runtimeHost.takeUnreportedDiagnostics());
	});

	const rebindSession = async (): Promise<void> => {
		session = runtimeHost.session;
		session.bindWorkingSessionHost({
			kind: mode === "json" ? "json" : "print",
			readiness: () => {},
			capture: () => pending,
			restore: (data) => {
				if (
					!Array.isArray(data) ||
					!data.every(
						(message) =>
							message &&
							typeof message === "object" &&
							typeof message.text === "string" &&
							(message.images === undefined || Array.isArray(message.images)) &&
							(message.attachments === undefined || Array.isArray(message.attachments)),
					)
				)
					throw new Error("Invalid native print working-session buffers");
				pending = [...data, ...pending];
				restored = true;
			},
		});
		// Subscribe before binding so events emitted by session_start handlers (e.g. appended entries) reach the JSON output.
		unsubscribe?.();
		unsubscribeBackpressure?.();
		unsubscribe = session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant") assistantMsg = event.message;
			if (mode === "json") {
				writeRawStdout(`${JSON.stringify(toJsonEvent(event))}\n`);
			}
		});
		unsubscribeBackpressure =
			mode === "json"
				? session.agent.subscribe(async () => {
						await waitForRawStdoutBackpressure();
					})
				: undefined;
		await session.bindExtensions({
			mode: mode === "json" ? "json" : "print",
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (newSessionOptions) => runtimeHost.newSession(newSessionOptions),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, navigateOptions) => {
					const result = await session.navigateTree(targetId, {
						summarize: navigateOptions?.summarize,
						customInstructions: navigateOptions?.customInstructions,
						replaceInstructions: navigateOptions?.replaceInstructions,
						label: navigateOptions?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, switchOptions) => {
					return runtimeHost.switchSession(sessionPath, switchOptions);
				},
				reload: async () => {
					await session.reload();
				},
			},
			onError: (err) => {
				console.error(`Extension error (${err.extensionPath}): ${err.error}`);
			},
		});
		if (!disposing) session.setWorkingSessionReady(true);
	};

	try {
		if (mode === "json") {
			const header = session.sessionManager.getHeader();
			if (header) {
				writeRawStdout(`${JSON.stringify(header)}\n`);
			}
		}

		await rebindSession();
		if (disposing) return exitCode;
		await notifyCliReady();

		// Restored accepted buffers wait for an explicit new native input, never startup replay.
		if (!restored || initialMessage || media?.length || messages.length) {
			while (pending.length) {
				while (session.workingSessionGate.reserved) await session.workingSessionGate.waitForRelease();
				const { text, attachments, images } = pending.shift()!;
				const parts = attachments ?? images;
				if (parts) await session.prompt(text, promptAttachments(parts));
				else await session.prompt(text);
			}
		}

		if (mode === "text" && assistantMsg) {
			if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
				console.error(assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`);
				exitCode = 1;
			} else {
				for (const content of assistantMsg.content) {
					if (content.type === "text") {
						writeRawStdout(`${content.text}\n`);
					}
				}
				if (assistantMsg.stopReason === "length") {
					console.error(
						isPersistentDeadlineExceeded(assistantMsg)
							? "Persistent deadline reached. Run /persistent renew to continue."
							: "Response was truncated: the model reached its output token limit.",
					);
					exitCode = 1;
				}
			}
		}
	} catch (error: unknown) {
		console.error(error instanceof Error ? error.message : String(error));
		exitCode = 1;
	} finally {
		await disposeRuntime();
	}
	return exitCode;
}
