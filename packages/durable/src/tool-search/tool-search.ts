/** Define the model's tool search without loading the ranker into every Durable harness. */
import { num, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "../harness/define.ts";

export const DEFAULT_TOOL_SEARCH_LIMIT = 8;
export const TOOL_SEARCH_TOOL_NAME = "tool_search";
export const TOOL_SEARCH_EXTENSION_NAME = "tool-search";

const TOOL_SEARCH_DESCRIPTION = `# Tool discovery\n\nFind deferred tools that were not declared upfront. Use a short 1–3 word query or an exact tool name. For MCP tool discovery, always use \`${TOOL_SEARCH_TOOL_NAME}\`. Loaded tools can be called directly on your next turn; inline declarations are called through \`codemode\`. Script-only tools require \`codemode\` to be declared to the model.`;

const toolSearchSchema = obj(
	{
		query: str({
			description:
				'Short 1–3 word query or an exact tool name. Prefix a server or tool name with + to search only there, for example "+github create issue".',
		}),
		limit: opt(num({ description: `Maximum number of tools to return. Defaults to ${DEFAULT_TOOL_SEARCH_LIMIT}.` })),
		namespace: opt(str({ description: "Restrict the search to this tool namespace, as in tools.tool_search()." })),
	},
	{ open: true },
);

export type ToolSearchToolDetails = {
	loaded: string[];
	inline?: string[];
	listed?: string[];
	active?: string[];
	unavailable?: string[];
};

export type ToolSearchInput = Static<typeof toolSearchSchema>;

// Keep discovery out of the base entry graph; only an actual tool call needs it.
const loadSearch = () => import("./search.ts");

export function createToolSearchTool() {
	return defineTool({
		name: TOOL_SEARCH_TOOL_NAME,
		description: TOOL_SEARCH_DESCRIPTION,
		parameters: toolSearchSchema,
		// Scripts use their own discovery alias, which never loads tools.
		callers: ["model"],
		replay: "safe",
		execute: async (input, api, context) => (await loadSearch()).searchTools(input, api, context),
	});
}

/** Install and select where the model should find deferred and script-only tools. */
export function createToolSearchExtension() {
	return defineExtension({ name: TOOL_SEARCH_EXTENSION_NAME, tools: [createToolSearchTool()] });
}
