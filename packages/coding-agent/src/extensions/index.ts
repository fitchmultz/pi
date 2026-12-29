import type { InlineExtension } from "../core/extensions/types.ts";
import backgroundCommandExtension from "./background-command/index.ts";
import changeWorkingDirExtension from "./change-working-dir/index.ts";
import codemodeExtension from "./codemode/index.ts";
import googleApiExtension from "./google-api/index.ts";
import llamaExtension from "./llama/index.ts";
import mcpExtension from "./mcp/index.ts";
import persistentExtension from "./persistent/index.ts";
import staySilentExtension from "./stay-silent/index.ts";
import toolSearchExtension from "./tool-search/index.ts";

export const builtInExtensions: InlineExtension[] = [
	{ name: "change-working-dir", factory: changeWorkingDirExtension, replaceable: true, builtin: true },
	{ name: "background-command", factory: backgroundCommandExtension, replaceable: true, builtin: true },
	{ name: "google-api", factory: googleApiExtension, builtin: true },
	{ name: "persistent", factory: persistentExtension, builtin: true },
	{ name: "stay-silent", factory: staySilentExtension, builtin: true },
	{ name: "llama.cpp", factory: llamaExtension, builtin: true },
	// Replaceable: an extension registering the same tool, command, or flag takes over
	// instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
];
