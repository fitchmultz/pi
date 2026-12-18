/**
 * Built-in `change-working-dir` extension (`change_dir` tool and `/cwd` command).
 * The CLI loads `builtin:change-working-dir` by default; SDK hosts opt in by adding
 * `createChangeWorkingDirExtension()` to `DefaultResourceLoader` `extensionFactories`.
 */

import { replaceControlCharacters } from "@earendil-works/pi-tui/primitives";
import { type TSchema, Type } from "typebox";
import { registerBaseToolWrapper } from "../../core/extensions/loader.ts";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, ToolDefinition } from "../../core/extensions/types.ts";
import { createLocalBashOperations } from "../../core/tools/index.ts";
import { normalizePath } from "../../utils/paths.ts";
import { assertAvailable, isRecord } from "./native-paths.ts";
import { createSelection, RESOLVE_CWD, restoreFromEntry, SET_CWD, type Selection } from "./selection.ts";
import { createToolBinder, type ToolBinder, type WrappedDetails } from "./tool-wrapper.ts";

// The bundled SDK and package root have separate copies of this module.
const changeWorkingDirFactoryKey = Symbol.for("@earendil-works/pi-coding-agent.changeWorkingDirFactory");

interface DirectoryRequest {
	sessionManager: ExtensionContext["sessionManager"];
	path?: unknown;
	allowUnavailable?: boolean | undefined;
	result?: { cwd: string; error?: string | undefined } | undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function registerLifecycle(pi: ExtensionAPI, selection: Selection, binder: ToolBinder): void {
	pi.on("session_start", (_event, ctx) => {
		if (selection.attach(ctx)) {
			selection.restore(ctx);
		}
	});
	pi.on("session_tree", (event, ctx) => {
		selection.restoreTree(ctx, event.oldLeafId);
	});
	pi.on("agent_end", () => {
		binder.dispose();
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.hasUI) {
			ctx.ui.setStatus("cwd", undefined);
		}
		selection.reset();
		binder.dispose();
	});
}

function registerChannels(pi: ExtensionAPI, selection: Selection): void {
	for (const event of [RESOLVE_CWD, SET_CWD]) {
		pi.events.on(event, (value) => {
			if (!isRecord(value)) return;
			const ctx = selection.context();
			if (ctx === undefined) {
				// SDK hosts can resolve a saved directory before they bind extensions and emit session_start.
				if (
					event === RESOLVE_CWD &&
					typeof value.cwd === "string" &&
					isRecord(value.sessionManager) &&
					typeof value.sessionManager.getBranch === "function"
				) {
					const request = value as unknown as DirectoryRequest;
					value.result = { cwd: restoreFromEntry(request.sessionManager, value.cwd).directory ?? value.cwd };
				}
				return;
			}
			if (value.sessionManager !== ctx.sessionManager) return;
			const request = value as unknown as DirectoryRequest;
			if (event === RESOLVE_CWD && request.allowUnavailable === true) {
				request.result = { cwd: selection.current(ctx) };
				return;
			}
			let outcome: { cwd: string; error?: string | undefined };
			try {
				const cwd = event === SET_CWD ? selection.change(request.path, ctx) : selection.current(ctx);
				assertAvailable(cwd);
				outcome = { cwd };
			} catch (error) {
				outcome = { cwd: selection.current(ctx), error: errorMessage(error) };
			}
			request.result = outcome;
		});
	}
}

function registerAdmission(deps: {
	pi: ExtensionAPI;
	selection: Selection;
	binder: ToolBinder;
	wrappedTools: ReadonlySet<string>;
}): void {
	const { pi, selection, binder, wrappedTools } = deps;
	let failed = false;
	const reset = () => {
		failed = false;
	};
	pi.on("turn_start", reset);
	pi.on("agent_end", reset);
	pi.on("user_bash", (_event, ctx) => {
		selection.attach(ctx);
		const cwd = selection.current(ctx);
		if (cwd === ctx.cwd) {
			return undefined;
		}
		assertAvailable(cwd);
		const rawShellPath = pi.getSettings().shellPath;
		const operations = createLocalBashOperations(
			rawShellPath ? { shellPath: normalizePath(rawShellPath) } : undefined,
		);
		return {
			operations: {
				exec: (command, _cwd, options) => operations.exec(command, cwd, options),
			},
		};
	});
	pi.on("tool_call", (event, ctx) => {
		if (failed && event.parentToolCallId === undefined) {
			return {
				block: true,
				reason: "Skipped because change_dir failed earlier in this tool batch.",
			};
		}
		// An SDK host may dispatch namespaced calls with the same short names as local tools.
		if ("namespace" in event && event.namespace !== undefined) return;
		// Extensions can replace a builtin with registerTool even after the session starts.
		if (
			wrappedTools.has(event.toolName) &&
			pi.getAllTools().some((tool) => tool.name === event.toolName && tool.sourceInfo.source === "builtin")
		) {
			binder.admit(event.toolName, event.input, ctx);
		} else {
			selection.attach(ctx);
		}
		return undefined;
	});
	pi.on("tool_execution_end", (event) => {
		// Nested callers receive the rejection and can recover in their own script.
		if (event.parentToolCallId !== undefined || ("namespace" in event && event.namespace !== undefined)) return;
		if (event.toolName === "change_dir" && event.isError) {
			failed = true;
		}
	});
}

function registerChangeDir(pi: ExtensionAPI, selection: Selection): void {
	pi.registerTool({
		name: "change_dir",
		label: "Change Directory",
		description:
			"Change the directory for subsequent file, shell, search, edit, and cooperating extension calls. Persists on this session branch. Accepts absolute, ~, or relative paths. Project settings and session identity stay unchanged.",
		promptSnippet: "Change the working directory for subsequent tool calls",
		promptGuidelines: [
			"To work in another directory, put change_dir first in the same response as the calls that need it. That response's calls run one at a time in the order written; if change_dir fails, the later calls are skipped. In a script, await change_dir before dependent calls; never put it in a parallel wrapper such as Promise.all.",
		],
		parameters: Type.Object(
			{ path: Type.String({ minLength: 1, description: "Directory to switch to" }) },
			{ additionalProperties: false },
		),
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		executionMode: "sequential",
		async execute(_id, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const cwd = selection.change(params.path, ctx);
			return {
				content: [{ type: "text", text: `Working directory: ${replaceControlCharacters(cwd)}` }],
				details: { cwd },
			};
		},
	});
}

function notifyCommand(ctx: ExtensionContext, message: string, level: "info" | "error"): void {
	const safe = replaceControlCharacters(message);
	if (ctx.hasUI) {
		ctx.ui.notify(safe, level);
	} else if (level === "error") {
		console.error(safe);
	}
}

function registerCwdCommand(pi: ExtensionAPI, selection: Selection): void {
	pi.registerCommand("cwd", {
		description: "Show or change the working directory (pass a path, or - to reset)",
		async handler(args, ctx) {
			selection.attach(ctx);
			const path = args.trim();
			if (path === "") {
				const current = selection.current(ctx);
				const suffix = current === ctx.cwd ? "" : ` (session: ${replaceControlCharacters(ctx.cwd)})`;
				notifyCommand(ctx, `Working directory: ${replaceControlCharacters(current)}${suffix}`, "info");
				return;
			}
			try {
				const selected = selection.change(path === "-" ? ctx.cwd : path, ctx, path === "-");
				notifyCommand(ctx, `Working directory: ${replaceControlCharacters(selected)}`, "info");
			} catch (error) {
				notifyCommand(ctx, errorMessage(error), "error");
			}
		},
	});
}

function changeWorkingDirExtension(pi: ExtensionAPI): void {
	const wrappedTools = new Set<string>();
	const selection = createSelection(pi);
	const binder = createToolBinder(selection);

	registerBaseToolWrapper(pi, (definition) => {
		wrappedTools.add(definition.name);
		return binder.wrap(definition as ToolDefinition<TSchema, WrappedDetails, unknown>) as ToolDefinition;
	});

	registerLifecycle(pi, selection, binder);
	registerChannels(pi, selection);
	registerAdmission({ pi, selection, binder, wrappedTools });
	registerChangeDir(pi, selection);
	registerCwdCommand(pi, selection);
}

Object.defineProperty(changeWorkingDirExtension, changeWorkingDirFactoryKey, { value: true });
changeWorkingDirExtension.supportsLiveSteering = true;

export function isChangeWorkingDirFactory(
	factory: ExtensionFactory & { [changeWorkingDirFactoryKey]?: true },
): boolean {
	return factory[changeWorkingDirFactoryKey] === true;
}

export function createChangeWorkingDirExtension(): ExtensionFactory {
	return changeWorkingDirExtension;
}

export default changeWorkingDirExtension;
