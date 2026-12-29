/** Rank and describe model-facing tool search, loaded only when a search runs. */

import type { Context } from "@earendil-works/chord/context";
import { getMidConvoToolSupport } from "@earendil-works/pi-ai/models";
import { codemodeMember, codemodeToolNames, renderToolEntry } from "@earendil-works/pi-codemode/declarations";
import {
	type DiscoveryTool,
	firstSentence,
	HIT_DESCRIPTION_CHARS,
	scopedNamespaces,
	searchToolCatalog,
	tokenize,
} from "@earendil-works/pi-codemode/discovery";
import { CODEMODE_TOOL_NAME, declarationOf, discoveryCatalog, namespacesOf } from "../codemode/describe.ts";
import { CODEMODE_INTERNAL_PREFIX } from "../codemode/models.ts";
import { effectiveToolExposure } from "../harness/agent.ts";
import type { Agent, ToolExecutionApi, ToolExecutionResult } from "../harness/types.ts";
import {
	DEFAULT_TOOL_SEARCH_LIMIT,
	TOOL_SEARCH_TOOL_NAME,
	type ToolSearchInput,
	type ToolSearchToolDetails,
} from "./tool-search.ts";

const ALREADY_DECLARED = "already declared; call directly.";

type ToolRoutes = {
	readonly declared: ReadonlySet<string>;
	readonly scriptKeys: ReadonlyMap<string, string>;
	readonly canLoad: (name: string) => boolean;
};

type InlineTool = { tool: DiscoveryTool; key: string };

function retry(name: string, namespace: string | undefined): string {
	const query = tokenize(name).length === 0 ? `+${name}` : name;
	const scope = namespace === undefined ? "" : `, namespace: ${JSON.stringify(namespace)}`;
	return `${TOOL_SEARCH_TOOL_NAME}({ query: ${JSON.stringify(query)}${scope} })`;
}

function summary(tool: DiscoveryTool): string {
	const first = firstSentence(tool.description ?? "");
	return first.length > HIT_DESCRIPTION_CHARS
		? `${first
				.slice(0, HIT_DESCRIPTION_CHARS - 1)
				.replace(/[\uD800-\uDBFF]$/, "")
				.trimEnd()}…`
		: first;
}

function searchCandidates(agent: Agent, declared: ReadonlySet<string>) {
	const catalog = discoveryCatalog(agent);
	const callable = declared.has(CODEMODE_TOOL_NAME) ? catalog.tools : [];
	const tools = new Map(callable.map((tool) => [tool.name, tool]));
	const namespaces = namespacesOf(agent.extensions);
	// Rank already-loaded deferred tools too, so asking again never loads the next best tool instead.
	for (const tool of [
		...agent.deferred,
		...agent.tools.filter((each) => effectiveToolExposure(each) === "deferred"),
	]) {
		if (!tools.has(tool.name)) {
			tools.set(tool.name, { ...declarationOf(tool), namespace: namespaces.get(tool.name)?.name });
		}
	}
	const unsearchable = new Map<string, DiscoveryTool>();
	for (const extension of agent.extensions) {
		for (const { name } of extension.tools ?? []) {
			if (!tools.has(name) && !name.startsWith(CODEMODE_INTERNAL_PREFIX)) {
				unsearchable.set(name, { name, namespace: namespaces.get(name)?.name });
			}
		}
	}
	return {
		catalog: { tools: [...tools.values()], namespaces: catalog.namespaces },
		unsearchable: [...unsearchable.values()],
		scriptKeys: codemodeToolNames(callable),
	};
}

function selectMatches({ matches, named }: ReturnType<typeof searchToolCatalog>, routes: ToolRoutes, limit: number) {
	const loaded: DiscoveryTool[] = [];
	const inline: InlineTool[] = [];
	const cannotLoad: string[] = [];
	const active = new Set<string>();
	let passed: string[] = [];
	for (const { tool, strong } of matches) {
		if (!strong || loaded.length + inline.length === limit) {
			break;
		}
		if (routes.declared.has(tool.name)) {
			passed.push(tool.name);
			continue;
		}
		const key = routes.scriptKeys.get(tool.name);
		if (routes.canLoad(tool.name)) {
			loaded.push(tool);
		} else if (key !== undefined) {
			inline.push({ tool, key });
		} else {
			if (cannotLoad.length < limit) {
				cannotLoad.push(tool.name);
			}
			continue;
		}
		for (const name of passed) {
			active.add(name);
		}
		passed = [];
	}
	const found = loaded.length + inline.length > 0;
	for (const name of [...(found ? [] : passed), ...named.filter((candidate) => routes.declared.has(candidate))]) {
		active.add(name);
	}
	const already = [...active].slice(0, limit);
	const closest =
		!found && named.length === 0 && already.length === 0 && cannotLoad.length === 0 ? matches.slice(0, limit) : [];
	return {
		found,
		already,
		notOffered: named.filter((name) => !routes.declared.has(name)),
		cannotLoad,
		loaded,
		inline,
		closest: closest.map(({ tool }) => tool),
	};
}

function diagnostics(
	{ already, notOffered, cannotLoad }: ReturnType<typeof selectMatches>,
	unknown: readonly string[],
	missingNamespace: string | undefined,
): string[] {
	const lines: string[] = [];
	if (missingNamespace !== undefined) {
		lines.push(`No namespace named ${JSON.stringify(missingNamespace)}.`);
	}
	if (already.length > 0) {
		lines.push(`${already.join(", ")} ${already.length === 1 ? "is" : "are"} ${ALREADY_DECLARED}`);
	}
	if (notOffered.length > 0) {
		const one = notOffered.length === 1;
		lines.push(
			`${notOffered.join(", ")} ${one ? "is" : "are"} not available in this session; ${TOOL_SEARCH_TOOL_NAME} cannot load ${one ? "it" : "them"}.`,
		);
	}
	if (cannotLoad.length > 0) {
		lines.push(`${cannotLoad.join(", ")} cannot be loaded for this model or called through codemode.`);
	}
	if (unknown.length > 0) {
		lines.push(`No tool or server in this session has ${unknown.join(" or ")} in its name.`);
	}
	return lines;
}

function describeInline(inline: readonly InlineTool[], loaded: readonly DiscoveryTool[]): string[] {
	const first = inline.at(0);
	if (first === undefined) {
		return [];
	}
	const one = inline.length === 1;
	const call = one ? `return await ${codemodeMember(first.key)}({ ... })` : "return await tools.<name>({ ... })";
	const unchanged = loaded.length === 0 ? " (top-level tool declarations were not modified)" : "";
	return [
		`Found ${inline.length} tool${one ? "" : "s"}. Call ${one ? "it" : "them"} through \`${CODEMODE_TOOL_NAME}\` (\`${call}\`)${unchanged}:`,
		"",
		inline.map(({ tool, key }) => renderToolEntry(tool, key)).join("\n\n"),
	];
}

function describeMatches(
	{ loaded, closest }: ReturnType<typeof selectMatches>,
	routes: ToolRoutes,
	namespace: string | undefined,
): string[] {
	if (loaded.length > 0) {
		return [
			`Loaded ${loaded.length} tool${loaded.length === 1 ? "" : "s"}. They are available from your next call:`,
			...loaded.map((tool) => `- ${tool.name}: ${summary(tool)}`),
		];
	}
	if (closest.length === 0) {
		return [];
	}
	const next = closest.find(
		({ name }) => !routes.declared.has(name) && (routes.scriptKeys.has(name) || routes.canLoad(name)),
	);
	let heading = "Closest matches (no additional tools available for this model):";
	if (next !== undefined) {
		heading = `No tool was loaded. To use one of these, call \`${retry(next.name, namespace)}\`:`;
	} else if (closest.every(({ name }) => routes.declared.has(name))) {
		heading = "Closest matches (all already declared):";
	}
	return [
		heading,
		...closest.map(
			({ name, description }) =>
				`- ${name}: ${routes.declared.has(name) ? ALREADY_DECLARED : (description ?? "").trim().split(/\r?\n/, 1)[0]}`,
		),
	];
}

function resultDetails(selected: ReturnType<typeof selectMatches>, unknown: readonly string[]): ToolSearchToolDetails {
	const { loaded, inline, closest, already, notOffered, cannotLoad } = selected;
	const unavailable = [...notOffered, ...cannotLoad, ...unknown];
	return {
		loaded: loaded.map(({ name }) => name),
		...(inline.length === 0 ? {} : { inline: inline.map(({ tool }) => tool.name) }),
		...(closest.length === 0 ? {} : { listed: closest.map(({ name }) => name) }),
		...(already.length === 0 ? {} : { active: already }),
		...(unavailable.length === 0 ? {} : { unavailable }),
	};
}

export async function searchTools(
	{ query, limit = DEFAULT_TOOL_SEARCH_LIMIT, namespace }: ToolSearchInput,
	api: ToolExecutionApi,
	context: Context,
): Promise<ToolExecutionResult<ToolSearchToolDetails>> {
	if (query.trim() === "") {
		throw new Error("query must not be empty");
	}
	if (!Number.isInteger(limit) || limit <= 0) {
		throw new Error("limit must be a positive integer");
	}
	const agent = await api.agent(context);
	const declared = new Set(agent.tools.map(({ name }) => name));
	const deferred = new Set(agent.deferred.map(({ name }) => name));
	const model = agent.model === undefined ? undefined : api.models.getModel(agent.model.provider, agent.model.modelId);
	const preferInline = model !== undefined && getMidConvoToolSupport(model) === "none";
	const { catalog, unsearchable, scriptKeys } = searchCandidates(agent, declared);
	const routes = { declared, scriptKeys, canLoad: (name: string) => !preferInline && deferred.has(name) };
	const within = namespace === undefined || namespace === "" ? undefined : scopedNamespaces(catalog, namespace);
	const ranked = searchToolCatalog(catalog, query, unsearchable, within);
	const selected = selectMatches(ranked, routes, limit);
	const missingNamespace = within?.length === 0 ? namespace : undefined;
	const unknown = selected.found || missingNamespace !== undefined ? [] : ranked.unknown;
	const lines = [
		...diagnostics(selected, unknown, missingNamespace),
		...describeInline(selected.inline, selected.loaded),
		...describeMatches(selected, routes, namespace),
	];
	const details = resultDetails(selected, unknown);
	return {
		output: [{ type: "text", text: lines.length === 0 ? "No matching tools found." : lines.join("\n") }],
		details,
		...(details.loaded.length === 0 ? {} : { control: { addTools: details.loaded } }),
	};
}
