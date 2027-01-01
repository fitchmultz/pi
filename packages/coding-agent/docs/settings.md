# Settings Reference

This reference lists user-configurable settings, their types, defaults, and purposes. Project settings override agent-directory settings. Resource lists are combined. See [Configuration](configuration.md) for file locations and trust behavior.

Add `"$schema": "https://pi.dev/schemas/settings.schema.json"` to `settings.json` for editor validation and completion.

Pi merges edits into the current file and saves them atomically. Global and project saves proceed independently unless they resolve to the same file. Writers coordinate at `settings.json.lock` beside the resolved file, even across symlinks or different home directories. A new Pi process can recover this lock immediately after a writer is forcibly stopped.

Older Pi versions that use a directory at `settings.json.lock` can still save, but Pi cannot tell whether an old lock directory belongs to a stopped process or a slow live writer. If a legacy writer was forcibly stopped and left an empty lock directory, remove that directory only after confirming the old writer has exited. Older Pi versions cannot recover a lock left by a newer writer; retry the save with the newer version.

## Model and thinking

<a id="model-cycling"></a>

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultProvider` | string | Automatic | Startup AI provider. |
| `defaultModel` | string | Automatic | Startup model ID. |
| `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | `"medium"` | Startup thinking level. |
| `modelThinkingLevels` | object | None | Per-model startup thinking levels keyed by exact `provider/modelId`. |
| `thinkingBudgets` | object | Built-in budgets | Token budgets for `minimal`, `low`, `medium`, and `high` thinking levels. |
| `enabledModels` | `string[]` | All available models | Model patterns used for startup selection and model cycling. Uses the same format as `--models`. |
| `hideThinkingBlock` | boolean | `false` | Hide thinking blocks in the transcript and ask supporting providers to omit reasoning text while retaining encrypted or signed continuity tokens. OpenAI Responses omits `reasoning.summary`. Anthropic and Bedrock send `thinking.display: "omitted"`. Google Interactions sets `thinking_summaries: "none"`; GenerateContent and Vertex set `includeThoughts: false`. Saved sessions and exports omit summary text for turns recorded while enabled. |
| `notices.cacheMisses` | boolean | `false` | Show a notice when a response re-bills a significant part of the prompt cache, such as after a model switch or an idle gap. |
| `notices.cacheWarming` | boolean | `false` | Show the cost of cache warming requests. |
| `notices.compactionCosts` | boolean | `false` | Show the cost of compactions and branch summaries. |
| `notices.reasoningDrops` | boolean | `false` | Show a notice when a provider drops reasoning items from a request, such as OpenAI reasoning items after a prefix mismatch or Anthropic thinking blocks during recovery. |
| `cacheWarming` | `"off" \| "streaming" \| "idle"` | `"idle"` | Keep eligible provider prompt caches warm during active runs. `"idle"` also warms for up to 30 minutes between runs. Global setting only. |

Cache warming runs only when the model declares a cache lifetime and Pi estimates at least $0.05 in avoided cache-miss cost. Refresh usage counts toward session totals but does not enter model context. `/session` shows the next decision; extensions can override it with `cache_warming_decision`. See [Prompt Cache Lifetimes](models.md#prompt-cache-lifetimes).

Scheduling and native write-price estimates use the request after authentication, including credential-scoped environment values. Refreshes replay the original context but resolve current credentials and headers again.

Decisions use the selected model's catalog prices, including prompt-length tiers and native one-hour cache-write pricing. Provider wrappers or service tiers can change actual request rates. The $0.05 guard is an estimate, not guaranteed savings or a spending cap; persisted refresh usage retains the provider's reported tokens and calculated cost.

Cache notices estimate uncached overlap as `min(previous prompt tokens, current prompt tokens) - current cache reads`, comparing requests on their native parent ancestry. For Gemini 4 and later with implicit cache hits, Pi subtracts the expected 2,050-token uncached tail when the prompt grows by 0 to 2,049 tokens. Pi ignores estimates of 1,024 tokens or less.

Cache notices do not compare serialized prefixes or prove avoidable waste, re-billing, or cache expiry. Request timestamps are start times, not measured idle time. Same-branch provider/model changes remain visible as expected transitions. `/session` sums these estimates across all branches; all recorded usage and cost totals, including abandoned branches, remain unchanged.

Extra cache cost is an estimate against hypothetical full cache hits, using recorded non-read costs and the current request's read rate when available, otherwise the last observed read rate on the uninterrupted same-model ancestry. Prior read rates are labeled approximate and may not match a later speed or pricing tier. If neither is available, current catalog pricing is explicitly identified as a fallback, not a historical tariff. Missing read prices are reported as unknown; any priced subtotal excludes those requests. These estimates are not provider invoices or a savings forecast.

The provider recovery notice (`Anthropic dropped N thinking blocks ...` or `OpenAI dropped N reasoning items ...`) appears when Anthropic or OpenAI reports more dropped thinking blocks or reasoning items than in any earlier response from that provider since the last compaction; the model continues without that reasoning. The notice names a cause only when the provider reports the same reason for every dropped entry: the prompt before the items changed (`prefix_mismatch`), another model wrote them (`model_mismatch`), or another end user wrote them (`end_user_mismatch`). Pi suppresses expected drops of reasoning retained across ordinary compaction or an extension's context rollover. A [provider summary block](compaction.md#provider-summary-block) can preserve the reasoning prefix, but the provider may still reject it (for example, with `prefix_mismatch`). Pi reports drops after such a compaction.

See [Choose a Model](models.md) for model selection and thinking controls.

## Interaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `steeringMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued steering messages are delivered. |
| `followUpMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued follow-up messages are delivered. |
| `externalEditor` | string | `$VISUAL`, `$EDITOR`, then platform default | Command opened by the external-editor keybinding. |
| `doubleEscapeAction` | `"tree" \| "fork" \| "none"` | `"tree"` | Action for double Escape with an empty editor. |
| `treeFilterMode` | `"default" \| "no-tools" \| "user-only" \| "labeled-only" \| "all"` | `"default"` | Initial filter used by `/tree`. |
| `defaultProjectTrust` | `"ask" \| "always" \| "never"` | `"ask"` | Fallback project-trust behavior. **Can only be set in agent-directory settings.** |

## Tools

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultTools` | `string[]` | `read`, `bash`, `edit`, `write` | Tools enabled at startup. Plain names replace the defaults; `+name` adds a tool and `-name` removes one. An empty array disables all built-in tools but not extension or SDK tools. |
| `toolExposure` | object | unset | How the model reaches individual tools, replacing the exposure each tool registered with. See [Tool exposure](#tool-exposure). |
| `codemode.mode` | `"on"` \| `"only"` | `"on"` | How the `codemode` tool presents tools while it is active. `on`: declared tools with a structured result say what they return in scripts, and the `codemode` prompt section lists callable tools the model is not already offered. `only`: the section also lists active callable `direct` tools with their declarations, and those tools are hidden from the model, so it reaches them through `codemode`. |
| `codemode.inlineBudget` | number | `0` | Estimated tokens (characters / 4) the `codemode` prompt section may spend on tool declarations. Tools that do not fit are named, or only their namespace is listed, and scripts look up their APIs with `api()`. |

The `builtin:background-command` and `builtin:change-working-dir` extensions register `background_command` and `change_dir` active by default. Use `"defaultTools": ["-background_command"]` or `["-change_dir"]` to disable either tool, or `"extensions": ["-builtin:background-command"]` / `["-builtin:change-working-dir"]` to disable the extension (and `/cwd` or completion monitoring). A plain `defaultTools` list keeps those tools enabled unless the list also holds `-background_command` or `-change_dir`. [Background commands](sdk.md#background-commands) use `shellPath` and `shellCommandPrefix` and store artifacts beside the session journal (or in the OS temp directory when in memory).

Available built-in tools are `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, and `ls`. `defaultTools` can also name `codemode` and `tool_search`, which built-in extensions register inactive, and other extension tools registered inactive.

A list of only `+name` and `-name` entries changes the inherited selection instead of replacing it. For example, this enables `codemode` next to the default tools:

```json
{
  "defaultTools": ["+codemode"]
}
```

This replaces `bash` with `powershell` and enables `grep`: `["-bash", "+powershell", "+grep"]`. Project settings apply on top of user settings: a project list with only `+name` and `-name` entries changes the user's selection, and a project list with a plain name replaces it. In one list, plain names form the selection, and `+name` and `-name` then apply in order.

`-name` also disables a tool that an extension or the SDK registers enabled, such as `background_command` or an MCP tool with `direct` exposure, also when the tool registers after startup. The tool stays registered, so `--tools +name` or an extension's `pi.setActiveTools()` can still enable it.

A resumed session keeps the tools its journal recorded: a `defaultTools` entry added since then does not change them. `--tools -name` removes a tool from a resumed session too.

`/reload` enables tools newly added to `defaultTools`. It does not disable tools removed from it or re-enable unchanged tools you turned off. For a `-name` entry this means that removing the entry enables its tool, and adding one does not disable a tool that is on. `--tools` with plain names, `--no-tools`, and `--no-builtin-tools` override `defaultTools`, also on reload.

CLI tool options override this setting for one invocation. `--tools` with only `+name` and `-name` entries changes the resolved `defaultTools` selection instead, for example `pi --tools +codemode`. On `/reload`, these entries apply to the reloaded setting too, so a tool removed with `-name` stays removed. See [Command Line](cli.md#tools).

### Tool exposure

Every tool registers with an [exposure](extensions.md#tool-exposure): how the model reaches it. `toolExposure` replaces it for the tools you name. Use `deferred` for a rarely needed tool that should remain discoverable without being declared in every request:

```json
{
  "defaultTools": ["+tool_search"],
  "toolExposure": {
    "macuse": "deferred",
    "mcp__docs__*": "codemode"
  }
}
```

Keys are tool names or patterns where `*` matches any characters. An exact name wins over patterns; among patterns, the first match wins. Project entries replace user entries with the same key, and project patterns match before user patterns. A tool without an entry keeps its registered exposure. These rules do not override the tool's `callers` list.

| Value | Behavior |
|---|---|
| `direct` | Declared to the model while active, and callable from [`codemode`](cli.md#tools) scripts while active. |
| `model-only` | Declared to the model while active, never callable from scripts. |
| `codemode` | Not declared by default. Codemode lists it when scripts can call it. [`tool_search`](cli.md#tool-search) can discover it. |
| `deferred` | Not declared or listed by codemode by default. `tool_search` can discover it. Scripts can call it without loading it if the tool allows script calls. |
| `hidden` | Unreachable. |

The tool then behaves like a tool that registered with that exposure:

- A `codemode` or `deferred` tool is declared only when a selection names it: `defaultTools` (`"+macuse"` or a plain name), `--tools`, the SDK `tools` option, or an extension's `pi.setActiveTools()`. The default selection names `read`, `bash`, `edit` and `write`, so also remove a built-in default tool from it: `"defaultTools": ["-edit"]`.
- `--tools` with plain names and `--exclude-tools` still remove the tools they exclude. An MCP tool that no `--tools` entry names or matches is never declared directly, whatever its exposure; only `tool_search`, if listed, can load it, and it loads only tools with `codemode` or `deferred` exposure (see [Tools](cli.md#mcp-tools)). A `--tools` pattern that matches a `codemode` or `deferred` tool keeps it registered without declaring it.
- A resumed session keeps the tools its journal recorded as declared when their caller policy still permits the model to call them, even if the setting now defers them.
- A `-name` entry in `defaultTools` or `--tools` does not stop eligible `codemode` or `deferred` tools from being called by scripts or discovered by `tool_search`. Set the tool to `hidden` or use `--exclude-tools` to make it unreachable.
- An entry wins over the exposure an MCP server entry in `mcp.json` gives the tool.
- A tool that its extension registered as `hidden` stays hidden.

An inactive `codemode` or `deferred` tool needs an active route that its caller list permits: `codemode` for script calls or `tool_search` to load it for direct model calls. Pi does not activate either tool for this setting. If the setting leaves a registered tool unreachable, Pi warns once per session start or `/reload`, including when the tool registers late. Turning off discovery later does not itself trigger a warning.

`/reload` applies a changed setting to the running session. Tools that are declared stay declared, except tools set to `hidden` and MCP tools that `--tools` does not name once `tool_search` can no longer load them. A tool whose entry was removed or changed to `direct` or `model-only` is declared as in a new session.

## Sessions and context

| Setting | Type | Default | Description |
|---|---|---|---|
| `sessionDir` | string | Agent session directory | Session storage directory. Relative paths resolve from the working directory. `PI_CODING_AGENT_SESSION_DIR` and `--session-dir` override this setting. |
| `sessionShareDestination` | `"auto" \| "gist" \| "radius"` | `"auto"` | Destination used by `/share`. `auto` uses Radius when authenticated and otherwise creates a GitHub gist. `gist` always uses a gist. `radius` requires Radius authentication and never falls back to a gist. |

### Compaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `compaction.enabled` | boolean | `true` | Enable automatic compaction. |
| `compaction.reserveTokens` | number | `16384` | Free context tokens below which automatic compaction starts. |
| `compaction.keepRecentTokens` | number | `20000` | Recent tokens retained without summarization. |
| `compaction.modelOverrides` | object | None | Per-model token settings keyed by exact `provider/modelId`. |

<a id="per-model-compaction-overrides"></a>

Compaction token values must be non-negative safe integers. Each value resolves independently from the matching model override, then the ordinary compaction setting, then the built-in default. Project and user objects merge before model lookup.

See [Compaction Reference](compaction.md) for trigger, summarization, and validation behavior.

### Branch summaries

| Setting | Type | Default | Description |
|---|---|---|---|
| `branchSummary.reserveTokens` | number | `16384` | Tokens reserved when summarizing branch history. |
| `branchSummary.skipPrompt` | boolean | `false` | Skip the branch-summary prompt and default to no summary. |

## Terminal and display

| Setting | Type | Default | Description |
|---|---|---|---|
| `theme` | string | `"system"` | Built-in or custom theme name. `system` derives colors from the terminal theme. |
| `quietStartup` | boolean \| `"header"` | `false` | `true` hides the startup header and loaded-resource listing. `"header"` keeps the header (version and key hints) but hides the model scope line and loaded-resource listing. |
| `compactView` | boolean \| `"hybrid"` | `false` | Group tools and operational updates behind Activity rows. Global default for new interactive instances; project settings cannot override it. |
| `tuiMode` | `"regular" \| "fullscreen"` | `"fullscreen"` | Interactive terminal UI mode. |
| `fullscreenExitOutput` | `"transcript" \| "resume-hint"` | `"transcript"` | Output printed when fullscreen mode exits. |
| `fullscreenScrollbar` | `"auto" \| "always" \| "hidden"` | `"auto"` | Fullscreen transcript scrollbar behavior. |
| `fullscreenCopyOnSelect` | boolean | `true` | Copy selected text automatically in fullscreen mode. |
| `fullscreenWheelScrollLines` | `"auto"` \| number | `"auto"` | Lines per mouse-wheel event in fullscreen mode, from 1 to 100. `"auto"` moves one line per event in local macOS terminals, which already accelerate wheel and trackpad input; elsewhere, and over SSH, it speeds up fast wheel spins to at most 6 lines per event. Alt+wheel moves five times as far. |
| `editorPaddingX` | number | `0` | Horizontal editor padding from 0 to 3 cells. |
| `outputPad` | `0 \| 1` | `1` | Horizontal transcript padding for messages, tool output, `!` command output, and summary blocks. |
| `autocompleteMaxVisible` | number | `5` | Visible autocomplete entries, from 3 to 20. |
| `showHardwareCursor` | boolean | `false` | Use the terminal cursor instead of Pi's drawn cursor. Pi still positions it for input methods. |
| `terminal.showImages` | boolean | `true` | Display inline images in tool output, custom messages, and user/assistant messages when supported. Set `false` for text-only output. |
| `terminal.imageWidthCells` | number | `60` | Preferred inline image width in terminal cells. |
| `terminal.clearOnShrink` | boolean | `false` | Clear empty rows when rendered content shrinks. When unset, `PI_CLEAR_ON_SHRINK=1` enables it. |
| `terminal.showTerminalProgress` | boolean | `false` | Show OSC 9;4 progress in the terminal tab. |
| `terminal.hyperlinks` | `boolean \| "auto" \| "inline"` | `"auto"` | Override OSC 8 hyperlink detection. `"inline"` enables links, keeps Markdown URLs visible, and lets the terminal open them even in fullscreen mode. |
| `terminal.images` | `"kitty" \| "iterm2" \| "sixel" \| "auto" \| false` | `"auto"` | Override inline-image protocol detection. |
| `terminal.trueColor` | `boolean \| "auto"` | `"auto"` | Override true-color detection. |
| `images.autoResize` | boolean | `true` | Resize images to the model's configured limits (default 2000 × 2000 pixels). Independent of this setting, ingested static 8-bit PNGs >= 1 KiB are losslessly encoded as `image/webp` when strictly smaller (via optional `sharp`, preserving exact pixels and transparency). |
| `images.blockImages` | boolean | `false` | Prevent images from being sent to models. |
| `markdown.codeBlockIndent` | string | `"  "` | Prefix used to indent rendered code blocks. |
| `markdown.mermaid` | `"off" \| "final" \| "streaming"` | `"streaming"` | Mermaid rendering mode. |
| `markdown.showLinkUrls` | boolean | `false` | Print link targets after link text, also when the terminal makes links clickable. |

See [Themes](themes.md) and [Terminal Setup](terminal-setup.md) for format and platform details.

### Compact view

`/compact-view [on|off|hybrid|toggle]` (alias `/cv`) and `/settings` → **Compact view** update this UI immediately and save the preference for future starts. Other running instances keep their choice, including after `/reload`.

Without an argument, either command cycles **off → on → hybrid → off** from this instance's current mode. Explicit `on`, `off`, and `hybrid` select a mode; `toggle` switches between off and on (hybrid switches to off).

`true` (**on**) starts Activity groups collapsed. `"hybrid"` starts them expanded while keeping individual cards compact; clicking a heading still toggles that group. The settings selector cycles **off → on → hybrid → off**. Ctrl+O expands full output; toggling back restores the mode's group default.

User and assistant text stay visible. Tools, shell commands, custom messages/entries, and routine notices form **Activity** groups with live call/update counts and running/failure status. Fullscreen clicks open groups and individual cards; inner controls keep their behavior. Ctrl+O (`app.tools.expand`) expands or collapses all groups and details in either terminal mode. Expanded cards retain full output, nested codemode calls, and supported images.

In an open group, a tool card, custom message, custom entry, compaction summary or branch summary that is not expanded takes at most two rows. Pi cuts the card itself, so tools and extensions need no compact-view code:

- A tool card shows the first row of the call and the first row of the result.
- A custom message or custom entry from an extension shows the first two rows of its normal rendering.
- A compaction or branch summary shows its label and its summary row, for example `[compaction]` and `Compacted from 184,320 tokens (ctrl+o to expand)`.

Pi skips blank rows, so a card that is not expanded has no blank row above it. Pi shortens each row to the terminal width and shows `[image]` in place of an inline image. A shell command card shows the command and its status with the last output line.

Enabling on collapses existing groups and cards; enabling hybrid opens groups but keeps cards compact. Disabling it restores normal presentation without expanding everything. Visible thinking separates groups; thinking hidden by `hideThinkingBlock` takes no rows and does not. A thinking block collapsed with a click keeps its label, and a click on the label expands the block again. Input dialogs, the working indicator, warnings, and errors stay outside groups. Compact view does not alter model context or saved results. For how `hideThinkingBlock` affects provider requests and saved sessions, see [Model and thinking](#model-and-thinking). `/compact` remains the context-compaction command.

## Network and retries

| Setting | Type | Default | Description |
|---|---|---|---|
| `transport` | `"auto" \| "sse" \| "websocket" \| "websocket-cached"` | `"auto"` | Preferred transport for AI providers that support multiple transports. |
| `httpProxy` | string | None | Proxy URL applied as `HTTP_PROXY` and `HTTPS_PROXY` for Pi-managed HTTP clients. **Can only be set in agent-directory settings.** |
| `httpIdleTimeoutMs` | number \| `"disabled"` | `300000` | HTTP header and body idle timeout in milliseconds. Set to `0` or `"disabled"` to disable. |
| `websocketConnectTimeoutMs` | number \| `"disabled"` | `15000` | WebSocket connection timeout in milliseconds. Set to `0` or `"disabled"` to disable. |
| `retry.enabled` | boolean | `true` | Enable automatic agent-level retry for transient failures. |
| `retry.maxRetries` | number | `3` | Maximum agent-level retry attempts. |
| `retry.baseDelayMs` | number | `2000` | Initial exponential-backoff delay in milliseconds. |
| `retry.maxAgentDelayMs` | number | `60000` | Maximum agent-level retry delay in milliseconds. |
| `retry.provider.timeoutMs` | number | `httpIdleTimeoutMs` | Provider request timeout in milliseconds. |
| `retry.provider.maxRetries` | number | `0` | Provider-level retry attempts. |
| `retry.provider.maxRetryDelayMs` | number | `60000` | Maximum server-requested delay in milliseconds. Set to `0` to disable the limit. |

Keep `retry.provider.maxRetries` at `0` unless provider-level retries are required. Provider retries can delay Pi from handling quota and usage-limit errors itself.

## Shell

| Setting | Type | Default | Description |
|---|---|---|---|
| `shellPath` | string | Platform default | Custom shell executable path. Supports a leading `~`. |
| `shellCommandPrefix` | string | None | Prefix prepended to every shell command. |
| `npmCommand` | `string[]` | `npm` | Command and arguments used for npm package lookup and installation. |
| `selfUpdateCommand` | `string[]` | None | Command and arguments `pi update` runs to update Pi itself, with `{packageName}`, `{version}`, and `{installSpec}` placeholders. `PI_SELF_UPDATE_COMMAND` takes precedence. **Can only be set in agent-directory settings.** See [Custom update command](cli.md#custom-update-command). |

See [Shell aliases](shell-aliases.md) for shell setup and [Pi Packages](packages.md) for package-manager behavior.

## Resources

Resource paths in user settings resolve from the agent directory. Paths in project settings resolve from the project `.pi` directory. Absolute paths and `~` are supported.

| Setting | Type | Default | Description |
|---|---|---|---|
| `packages` | array | `[]` | npm, git, or local Pi package sources. See [Pi Packages](packages.md). |
| `extensions` | `string[]` | `[]` | Extension files or directories. |
| `skills` | `string[]` | `[]` | Skill files or directories. |
| `prompts` | `string[]` | `[]` | Prompt-template files or directories. |
| `themes` | `string[]` | `[]` | Theme files or directories. |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:name` commands. |
| `skillExposure` | object | unset | Control which discovered skills appear in `<available_skills>`. See [Skill exposure](#skill-exposure). |

Resource arrays support glob exclusions with `!pattern`, exact inclusion with `+path`, and exact exclusion with `-path`. Pi loads resources listed in both user-level and project settings.

The built-in extensions are named `builtin:change-working-dir`, `builtin:background-command`, `builtin:mcp`, `builtin:llama.cpp`, `builtin:codemode`, `builtin:tool-search`, `builtin:google-api`, and `builtin:persistent` in `extensions`. They load by default; `-builtin:mcp` disables one. A `+builtin:<name>` or `-builtin:<name>` entry in project settings overrides the user setting. `pi config` lists them under Built-in. `--no-extensions` disables them too, and `-e builtin:<name>` loads one explicitly. When `builtin:change-working-dir` is enabled, Pi automatically skips external `pi-change-working-dir` / `@fitchmultz/pi-change-working-dir` packages so neither `change_dir` nor `/cwd` collides during rollout.

### Skill exposure

`skillExposure` controls whether discovered skills are listed in the system prompt's `<available_skills>` section without changing which skills are loaded. Use it to keep rarely needed skills out of every request while keeping `/skill:<name>` available:

```json
{
  "skillExposure": {
    "release": "manual",
    "mcp:*": "manual",
    "mcp:wrangler": "direct",
    "internal-*": "manual",
    "internal-deploy": "direct"
  }
}
```

Keys are skill names, `mcp:<name>` entries for dynamic MCP skills (`source: "mcp"`, including skills materialized under `<agentDir>/mcp-skills`), or patterns where `*` matches any characters (including `mcp:<pattern>`). Exact entries (`mcp:<name>` then `<name>`) win over patterns; among patterns, the first match wins. Project entries replace user entries with the same key, and project patterns match before user patterns. Skills without a matching entry keep their frontmatter `disable-model-invocation` setting.

| Value | Behavior |
|---|---|
| `direct` | Listed in `<available_skills>`, even when the skill's frontmatter sets `disable-model-invocation: true`. |
| `manual` | Omitted from `<available_skills>`. Remains loaded for `/skill:<name>` expansion and autocomplete. |

`/reload` applies changes to `skillExposure` when rebuilding the system prompt.

## Updates and warnings

| Setting | Type | Default | Description |
|---|---|---|---|
| `restartWhenStale` | boolean | `false` | Restart an idle managed interactive session on the same saved session when loaded extension code or the installed Pi runtime has changed on disk. See [Restart automatically](restart.md#restart-automatically). |
| `collapseChangelog` | boolean | `false` | Show a condensed changelog after an update. Also condenses extension package changelogs to one line per package. |
| `enableAnalytics` | boolean | `false` | Opt in to analytics data sharing. Currently used only by the experimental first-run setup. |
| `warnings.anthropicExtraUsage` | boolean | `true` | Warn when Anthropic subscription authentication may use paid extra usage. |

If experimental first-run setup cannot save the analytics choice, Pi warns and continues startup with the saved settings.
