import * as bundledPiAgentCore from "@earendil-works/pi-agent-core";
import * as bundledPiAiModels from "@earendil-works/pi-ai/models";
import * as bundledPiAiOauth from "@earendil-works/pi-ai/oauth";
import * as bundledPiAiProviders from "@earendil-works/pi-ai/providers/all";
import * as bundledPiAiProvidersOpenai from "@earendil-works/pi-ai/providers/openai";
import * as bundledPiAiProvidersOpenaiCodex from "@earendil-works/pi-ai/providers/openai-codex";
import * as bundledPiAiUtilsEstimate from "@earendil-works/pi-ai/utils/estimate";
import * as bundledPiTui from "@earendil-works/pi-tui";
import * as bundledPiTuiPrimitives from "@earendil-works/pi-tui/primitives";
import * as bundledTypebox from "typebox";
import * as bundledTypeboxCompile from "typebox/compile";
import * as bundledTypeboxValue from "typebox/value";
// This import is safe because loader.ts exports are not re-exported from index.ts.
// Extensions can therefore import from @earendil-works/pi-coding-agent.
import * as bundledHeadless from "../../headless.ts";
import * as bundledPiCodingAgent from "../../index.ts";
import * as bundledPiAiExtensionView from "./pi-ai-extension-view.ts";

/** Modules available to extensions in source and compiled binary runtimes. */
export const VIRTUAL_MODULES: Record<string, unknown> = {
	typebox: bundledTypebox,
	"typebox/compile": bundledTypeboxCompile,
	"typebox/value": bundledTypeboxValue,
	"@sinclair/typebox": bundledTypebox,
	"@sinclair/typebox/compile": bundledTypeboxCompile,
	"@sinclair/typebox/value": bundledTypeboxValue,
	"@earendil-works/pi-agent-core": bundledPiAgentCore,
	"@earendil-works/pi-tui": bundledPiTui,
	"@earendil-works/pi-tui/primitives": bundledPiTuiPrimitives,
	// Extensions resolve the pi-ai root to the compat entrypoint (a strict
	// superset of the core entrypoint) plus TypeBox's Type, Static and TSchema:
	// existing extensions using the old global API and pi-ai's former TypeBox
	// re-exports keep working.
	"@earendil-works/pi-ai": bundledPiAiExtensionView,
	"@earendil-works/pi-ai/compat": bundledPiAiExtensionView,
	"@earendil-works/pi-ai/models": bundledPiAiModels,
	"@earendil-works/pi-ai/oauth": bundledPiAiOauth,
	"@earendil-works/pi-ai/providers/all": bundledPiAiProviders,
	"@earendil-works/pi-ai/providers/openai": bundledPiAiProvidersOpenai,
	"@earendil-works/pi-ai/providers/openai-codex": bundledPiAiProvidersOpenaiCodex,
	"@earendil-works/pi-ai/utils/estimate": bundledPiAiUtilsEstimate,
	"@earendil-works/pi-coding-agent": bundledPiCodingAgent,
	"@earendil-works/pi-coding-agent/sdk": bundledPiCodingAgent,
	"@earendil-works/pi-coding-agent/headless": bundledHeadless,
	"@mariozechner/pi-agent-core": bundledPiAgentCore,
	"@mariozechner/pi-tui": bundledPiTui,
	"@mariozechner/pi-ai": bundledPiAiExtensionView,
	"@mariozechner/pi-ai/compat": bundledPiAiExtensionView,
	"@mariozechner/pi-ai/models": bundledPiAiModels,
	"@mariozechner/pi-ai/oauth": bundledPiAiOauth,
	"@mariozechner/pi-ai/providers/all": bundledPiAiProviders,
	"@mariozechner/pi-ai/providers/openai": bundledPiAiProvidersOpenai,
	"@mariozechner/pi-ai/providers/openai-codex": bundledPiAiProvidersOpenaiCodex,
	"@mariozechner/pi-ai/utils/estimate": bundledPiAiUtilsEstimate,
	"@mariozechner/pi-coding-agent": bundledPiCodingAgent,
};
