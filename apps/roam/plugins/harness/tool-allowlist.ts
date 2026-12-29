// A conversation's tools allowlist in Durable (target §9, "Subagents"): the tools the main agent gives a subagent.
// It is made from the tools installed now, so a namespace's tools installed later reach it at the next follow.
// Namespaces grant their script-only and deferred tools. A direct tool comes only by its own name. A deferred tool
// callable by the model comes by either name and brings tool search with it. Code mode comes when named,
// when a namespace it serves is named, or with the subagent tools
// below. `null` (no allowlist) grants every tool the main agent has but those kept to the main conversation.
// The subagent tools a subagent uses (send, answer, list) are never counted: one given any tool keeps them, with code
// mode for its scripts, so it can message the main agent and its siblings. Not their whole namespace: the kind's own
// make, config and switch come only with it named. An empty allowlist is no tools at all: such a subagent can only answer
// (a one-shot through `reply`), so text from strangers it reads reaches nobody but through its answer. A tool kept to the main conversation (`scope: "main"`: the main
// agent's spawn, update and stop, the agent to agent tools, a kind's own tools so scoped) is never granted, also with
// no allowlist: in a subagent it would only be refused, and its namespace would show in `api()`.

import type { RegistrySnapshot } from "@earendil-works/pi-durable";
import {
	CODEMODE_TOOL_NAME,
	type Extension,
	effectiveToolExposure,
	namespacesOf,
} from "@earendil-works/pi-roam/v1/worker";
import type { ToolsAllowlist } from "./contract.ts";
import { mainOnlyTool } from "./installed-tool.ts";
import { REPLY_TOOL } from "./reply.ts";

/** The tools a subagent given any keeps, whatever its allowlist: the subagents plugin's subagent tools it may call. */
const KEPT = new Set(["pi__subagents__tools__send", "pi__subagents__tools__answer", "pi__subagents__tools__list"]);

type Installed = NonNullable<Extension["tools"]>[number];

/**
 * Durable's tools filter for allowlist `allowed` over the tools `installed` holds (`codemode`: the harness's code-mode
 * extension, whose tools come when `codemode` or a namespace is named; `null`: every tool but the main conversation's
 * own), and whether code mode stays selected.
 */
export function allowedTools(
	allowed: ToolsAllowlist | null,
	installed: RegistrySnapshot,
	codemode: Extension,
	toolSearch?: Extension,
): { readonly tools: Installed[]; readonly codemode: boolean } {
	if (allowed === null) return everythingBut(installed);
	const names = new Set(allowed);
	const messages = allowed.length > 0;
	const namespaces = namespacesOf(installed.installed());
	const withCodemode =
		names.has(CODEMODE_TOOL_NAME) ||
		[...namespaces.values()].some((namespace) => names.has(namespace.name)) ||
		(messages && installed.tools().some(({ tool }) => KEPT.has(tool.name)));
	const kept: Installed[] = [];
	const taken = new Set<string>();
	for (const { extension, tool } of installed.tools()) {
		// A later tool of the same name replaces an earlier one in place: one entry per name.
		if (taken.has(tool.name) || mainOnlyTool(tool)) continue;
		const namespace = namespaces.get(tool.name)?.name;
		const exposure = effectiveToolExposure(tool);
		const modelCallable = exposure !== "hidden" && exposure !== "codemode" && allowsModel(tool);
		const given =
			tool.name === REPLY_TOOL ||
			(messages && KEPT.has(tool.name)) ||
			// An exact name grants only a model-callable tool.
			(names.has(tool.name) && modelCallable) ||
			// A namespace grants script-only and deferred tools, never a direct tool its extension also gives.
			(namespace !== undefined &&
				names.has(namespace) &&
				exposure !== "hidden" &&
				(exposure === "deferred" || !modelCallable)) ||
			(withCodemode && (extension.name === codemode.name || tool.name === CODEMODE_TOOL_NAME));
		if (!given) continue;
		taken.add(tool.name);
		kept.push(tool);
	}
	if (toolSearch !== undefined && kept.some(deferredForModel)) {
		for (const tool of installed.extension(toolSearch.name)?.tools ?? []) {
			if (!taken.has(tool.name) && !mainOnlyTool(tool)) kept.push(tool);
		}
	}
	return { tools: kept, codemode: withCodemode };
}

function allowsModel(tool: Installed): boolean {
	return tool.callers === undefined || tool.callers.includes("model");
}

/** A deferred tool may need tool search for a direct call, unlike a tool that only scripts can call. */
export function deferredForModel(tool: Installed): boolean {
	return effectiveToolExposure(tool) === "deferred" && allowsModel(tool);
}

/** No allowlist: every installed tool but those kept to the main conversation, code mode selected. */
function everythingBut(installed: RegistrySnapshot): ReturnType<typeof allowedTools> {
	const kept: Installed[] = [];
	const taken = new Set<string>();
	for (const { tool } of installed.tools()) {
		if (taken.has(tool.name) || mainOnlyTool(tool)) continue;
		taken.add(tool.name);
		kept.push(tool);
	}
	return { tools: kept, codemode: true };
}
