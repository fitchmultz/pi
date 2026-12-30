/**
 * Built-in tool renderers, without the tools themselves.
 *
 * A presentation displays tool calls and results; it does not execute them and does not need their
 * typebox parameter schemas. Importing this instead of `core/tools/index.ts` keeps ~17 MB of module
 * graph out of a process that only renders.
 */

import type { ToolRenderers } from "../../extensions/types.ts";
import type { ToolName } from "../index.ts";
import { createShellRenderers, isBuiltInShellRenderer, isBuiltInShellRendering } from "./bash.ts";
import { editRenderers } from "./edit.ts";
import { findRenderers } from "./find.ts";
import { grepRenderers } from "./grep.ts";
import { lsRenderers } from "./ls.ts";
import { readRenderers } from "./read.ts";
import { writeRenderers } from "./write.ts";

export type { ToolRenderers };

export {
	createShellRenderers,
	editRenderers,
	findRenderers,
	grepRenderers,
	lsRenderers,
	readRenderers,
	writeRenderers,
};

/** Renderers for every built-in tool, keyed by tool name. */
export function createAllToolRenderers(): Record<ToolName, ToolRenderers> {
	return {
		read: readRenderers,
		bash: createShellRenderers("$"),
		powershell: createShellRenderers("PS>"),
		edit: editRenderers,
		write: writeRenderers,
		grep: grepRenderers,
		find: findRenderers,
		ls: lsRenderers,
	};
}

const builtInRenderers = createAllToolRenderers();

/** Identify renderer phases that can see and mutate a live journal payload. */
export function hasCustomToolRenderer(
	toolName: string,
	definition: ToolRenderers | undefined,
	phase: "renderCall" | "renderResult",
): boolean {
	const renderer = definition?.[phase];
	return (
		renderer !== undefined &&
		renderer !== builtInRenderers[toolName as ToolName]?.[phase] &&
		!isBuiltInShellRenderer(renderer)
	);
}

/** Extension renderers can depend on the earlier partial render and its state. */
export function canRenderCompletedToolDirectly(toolName: string, definition: ToolRenderers | undefined): boolean {
	if (!definition?.renderCall) return true;
	if (isBuiltInShellRendering(definition)) return true;
	const builtIn = builtInRenderers[toolName as ToolName];
	return definition.renderCall === builtIn?.renderCall && definition.renderResult === builtIn.renderResult;
}

/**
 * Merge built-in renderers into a tool definition that does not supply its own.
 *
 * `ToolExecutionComponent` used to do this lookup itself, which forced every presentation to import
 * the tool implementations. Callers do it now, so a process that renders can import renderers alone.
 */
export function withBuiltInRenderers<TDefinition extends ToolRenderers>(
	toolName: string,
	definition: TDefinition | undefined,
): TDefinition | ToolRenderers | undefined {
	const builtIn = builtInRenderers[toolName as ToolName];
	if (!definition) return builtIn;
	if (!builtIn) return definition;
	return {
		...definition,
		renderCall: definition.renderCall ?? builtIn.renderCall,
		renderResult: definition.renderResult ?? builtIn.renderResult,
	};
}
