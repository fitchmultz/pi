# SDK

`@earendil-works/pi-coding-agent` embeds Pi in a Node.js or Bun process. It provides direct TypeScript access to the agent, sessions, tools, models, and resources used by the command-line application.

Use the SDK for in-process TypeScript integration. For a language-independent or isolated subprocess, see [CLI Integration](cli-integration.md).

```typescript
import { createAgentSession } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession();

try {
  await session.prompt("What files are in the current directory?");
  console.log(session.getLastAssistantText());
} finally {
  await session.dispose();
}
```

This uses the working directory, discovered resources, stored settings, and configured credentials. `prompt()` resolves when the run finishes.

The [complete minimal example](../examples/sdk/01-minimal.ts) also streams text events. All [SDK examples](../examples/sdk/) are typechecked with the repository.

## Bundled entrypoint

For workers that only run sessions, import `createAgentSession` or `createAgentSessionRuntime` from `@earendil-works/pi-coding-agent/headless`. This smaller bundle shares classes with `/sdk` but skips the interactive UI and syntax grammars at startup. Tool previews use plain text until HTML export or the full SDK loads syntax highlighting. See [the headless exports](../src/headless.ts) for the complete list.

Standalone Node.js hosts and subagent runners can import from `@earendil-works/pi-coding-agent/sdk` instead of `@earendil-works/pi-coding-agent`:

```typescript
import { createAgentSession } from "@earendil-works/pi-coding-agent/sdk";
```

`@earendil-works/pi-coding-agent/sdk` exposes the same API and TypeScript declarations as the package root, backed by the pre-bundled `dist/bundle/index.js` graph. Compared to the unbundled root export, it reduces startup latency and memory footprint in standalone Node processes while sharing host module identities (`SessionManager`, `AgentSession`, etc.) with loaded extensions through `VIRTUAL_MODULES` so extensions do not double-load the package.

Measured on Apple Silicon macOS (Node v24.23.0, warm import):

- **Import only:** ~78 MB physical footprint / 117–120 MiB RSS / 125 ms, down from ~125–127 MB physical / 159.5 MiB RSS / 403 ms on the unbundled root export.
- **Full initialized headless child session:** 103 MB physical footprint / 142.6 MiB RSS / 293 ms, down from 145 MB physical / 179.4 MiB RSS / 655 ms.

<a id="session-management"></a>

## Session lifecycle

`createAgentSession()` creates an `AgentSession`. The session owns one conversation, its model and tools, queued messages, compaction state, and extension runtime.

Read current state through `session.messages`, `session.model`, `session.thinkingLevel`, `session.systemPrompt`, and `session.getActiveToolNames()`.

For [Persistent reasoning](cli.md#persistent-reasoning), pass `persistent: true` at creation or call `session.setPersistent(true)`. Read `session.persistent` and `session.persistentProtocol` (`"responses"` for the hosted clock, `"codex"` for the client clock). `session.queuePersistentDeadlineRenewal()` renews the client budget or queues one hosted renewal on the selected branch, including across a working-session restore. `session.setPersistent(false)` resumes `session.thinkingLevel` unless a Persistent request is in flight or the current window requires hosted reasoning. Use the replacement session after switching or forking; disposed handles reject both mutations.

For OpenAI Persistent requests, a custom `streamFn` that forwards the options to `ModelRuntime.streamSimple()`, `Models.streamSimple()`, or `stream` from `@earendil-works/pi-ai/api/openai-responses` gets clock preparation automatically. If you send requests yourself and `options.preparePersistent` is present, call `options.preparePersistent(isChatGPTSignIn(model, apiKey), context)` with the effective credentials **before building the payload**. Send the updated context and use the returned boolean as `renewPersistentDeadline`. Pi rejects unprepared replies.

`session.systemPrompt` is read-only and returns the current effective system prompt, including changes that have not yet been sent to the model. `session.getEffectiveSystemPromptOptions()` returns a copy of the current run's prompt inputs, or the base inputs between runs. Tool changes are declared to the model before the next request.

<a id="sessionmanager-api"></a>

### Session storage

Sessions are persistent by default. `SessionManager` owns the persisted or in-memory entry tree and tracks its active leaf. Branching changes that leaf without deleting abandoned branches. When Pi reconstructs model context, the manager selects the active branch and applies compaction.

`SessionManager` is authoritative for finalized model context. Restore external history by constructing the session with a manager containing those entries. Assigning `session.agent.state.messages` does not replace persisted context.

Use an in-memory manager when the host does not want session files:

```typescript
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
});
```

File-backed sessions load attachment data from blobs when you request complete entries or model context. For metadata scans, `getEntry(id, { images: "defer" })`, `getEntries({ images: "defer" })`, `getBranch(fromId, { images: "defer" })` (or `getBranch({ images: "defer" })`; pass `undefined` for `fromId` to stay compatible with `getBranch(fromId?: string)`), and `getTree({ images: "defer" })` can leave blob-backed `data` fields empty. Use the default methods for history, exports, or other consumers that need complete messages.

See the checked [sessions example](../examples/sdk/11-sessions.ts) for creating, opening, continuing, listing, and forking sessions. [Session File Format](session-format.md) defines the persisted JSONL contract, and [Message Types](message-types.md) defines transcript values. For exact methods and signatures, use the exported TypeScript declarations or [`session-manager.ts`](../src/core/session-manager.ts).

Fitch Pi exports `isSkippedAssistantTurn(message: AssistantMessage): boolean` from the SDK root. It identifies errored, aborted, and empty truncated assistant turns that stay in the transcript but are skipped in provider replay. Narrow a transcript message to `role === "assistant"` before passing it to the helper.

`cwd` selects the workspace used for project resource discovery, context files, session grouping, and built-in tool paths. Pass it explicitly when the target differs from `process.cwd()`.

`session.dispose()` immediately aborts active work, invalidates extension contexts, disconnects from the agent, and removes event listeners. Use `await session.dispose()` before exiting so the model runtime created by `createAgentSession()` can finish credential writes and clean up temporary videos and Gemini uploads. Uploads needed by a [saved Gemini Interactions conversation](providers.md#google-gemini) stay on Google until they expire. In-memory sessions alone don't keep uploads alive. If you supply a shared `modelRuntime`, call `await modelRuntime.dispose()` after its last session.

`AgentSessionRuntime` adds `newSession()`, `switchSession()`, `fork()`, and `importFromJsonl()`. Each operation replaces the active `AgentSession` and recreates services for the target working directory. A replaced model runtime is disposed, so a factory must return either a new one or the same one every time, never an earlier one. At exit, `await runtime.dispose()` also disposes the current model runtime if `createAgentSessionServices()` created it. A shared runtime you supplied remains yours to dispose.

Startup, replacement and reload are exclusive through the last rebind or `withSession` callback. While one is in progress or the runtime is exiting, a competing replacement returns `{ cancelled: true }` before any hooks run, and `session.reload()` rejects. Neither request is queued. A disposed session cannot reload. Process exit closes admission immediately and finishes any admitted change before disposing the current session.

A replacement disposes the active session before creating the next one. If the factory rejects, the operation rejects without rollback. `runtime.session` still returns the disposed session and its saved journal. Start, resume, fork, or import a session to continue. Further replacement and disposal do not notify the disposed session's extensions again. If `setup`, rebind, or `withSession` fails after creation, the new session stays current.

After a runtime replacement, subscriptions belong to the old `AgentSession` and must be rebound. See the [session runtime example](../examples/sdk/13-session-runtime.ts).

### Complete working-session save and restore

`session.acquireWorkingSession()` reserves an awaited native cut and returns complete private state with separate invalidation and release lifetimes. `createAgentSession({ workingSession })` restores the selected leaf, all branches, full pending payloads and native loadout before extension startup, without replaying interrupted work. See [Native Working Sessions](working-session.md) for readiness, persistence hooks, mode buffers and the conditional CLI socket/final-exit contract.

Saved trust, offline policy and effective settings are applied before native resource discovery and extension factories. Global/project settings layers retain relative resource origins and global-only preferences without rewriting settings files. Required saved extension failures reject restoration.

Ordinary custom loaders need no persistence method. Complete capture/restore requires `getWorkingSessionResources()` and support for `reload({ workingSession })`; unsupported persistence fails instead of fabricating a manifest. Snapshot values must be plain finite JSON. A launch-less v1 artifact requires an explicitly supplied persistence-capable `resourceLoader` and `agentDir`.

`workingSessionResourcesPrepared` is a trusted-host optimization for resources already loaded under the exact saved cwd, launch, effective/layered settings and flags. It is not journal admission or proof of arbitrary host state. Changed queues or conversation entries do not force another resource reload, but every restore still validates the snapshot and matching journal.

`DefaultResourceLoader.reload({ workingSessionPolicy })` accepts those same five resource-policy fields without history. Native owners use it after snapshot admission; custom loaders continue to receive the complete isolated `workingSession` reload input.

<a id="background-commands"></a>

### Background commands

The CLI loads `builtin:background-command` for detached local shell jobs that survive exit/restart and deliver bounded completion notices. SDK hosts opt in with `createBackgroundCommandExtension()` in `DefaultResourceLoader.extensionFactories`, then call `session.bindExtensions({})` to initialize resume monitoring.

See [Background commands](background-command.md) for tool parameters, storage, cancellation, print-mode limits and permission/cwd integration. A host that waits for jobs passes `{ hostWaits: true }`; see [Background work](#background-work).

## Prompting

`prompt()` handles extension commands and expands file-based prompt templates before ordinary user messages enter the agent. For an accepted agent run, it resolves after the run finishes, including automatic retries.

Pass images, [documents](usage.md#ask-about-documents), [audio](usage.md#ask-about-audio) and [video](usage.md#ask-about-video) in order as [`MediaContent[]`](message-types.md#documentattachment): `session.prompt(text, { attachments })`, `session.steer(text, attachments)` or `session.followUp(text, attachments)`. `attachments` takes precedence over the image-only `images` option.

A prompt sent while the session is already streaming must specify whether it should steer the current run or follow it. Calling `prompt()` without that choice rejects rather than guessing. This also applies to prompts sent while the session is idle: if another prompt starts a run while this one runs its `input` handlers or auth checks, for example two `prompt()` calls in the same tick, it is queued into that run or rejected the same way.

`steer()` can [redirect a response in progress](usage.md#change-direction) or guide the next response after the current tool calls. `followUp()` waits for the run to finish its pending work. Both return `"queued"` if Pi queued the input (including after an extension transformed it), or `"handled"` if an extension consumed it. `"queued"` does not confirm the model acted on the input.

`session.clearQueue("user")` withdraws user prompts from both queues for editing, like [Alt+Up](usage.md#change-direction). Queued custom messages, including background completions, keep their order. `session.clearQueue()` clears both queues entirely, like RPC [`clear_queue`](rpc-commands.md#clear_queue). Both forms return only prompt text as `{ steering, followUp }`. Neither withdraws prompts already sent to the provider; `session.getSubmittedSteeringPrompts()` lists those awaiting confirmation.

To edit prompts with attachments, call `session.getQueuedUserPrompts()` immediately before clearing. It returns `{ steering, followUp }` without removing anything. Each prompt has `text` and, when present, `attachments` for documents, audio, video or mixed media, or `images` for images alone. Pass `prompt.attachments ?? prompt.images` with the edited text to `steer()` or `followUp()`.

`abort()` stops the active operation and waits for the session to become idle. `waitForIdle()` waits without aborting it.

### Quoted replies

The fullscreen [Reply action](terminal-setup.md#reply-to-selected-text) creates ordinary editable prompt text. `formatReplyBlock(quote, reply)` formats it; `parseReplyBlock(text)` returns `{ quote, reply }` for a single leading block or `null` if there are no blocks. Both are available from the root SDK, `/sdk` and `/headless`.

```typescript
const text = formatReplyBlock("First line\n\nSecond line", "nice");
// "Replying to:\n> First line\n>\n> Second line\n\nnice"
const words = parseReplyBlock(text)?.reply ?? text;
```

Blocks start at the beginning of the message or after a blank line. With introductory prose or multiple blocks, the result also includes `parts` in message order. Each part has a `quote` (`null` for the introduction) and its own `reply`. The top-level `quote` joins only passages, and `reply` joins only nonempty responses and the introduction, with blank lines between them.

The parser preserves response bodies, including their whitespace. A submitted quote with no response has an empty `reply`. The format describes editable text, not authenticated authorship.

### Session usage

`await session.getSessionUsage()` returns a `SessionUsageReport` without writing to the session or interrupting a save. This is the snapshot used by `/session`, [RPC](rpc-commands.md#get_session_usage), and live HTML exports.

- `local.usage` and `local.rows` cover all branches of the main journal, including tool results, usage entries, compactions, and branch summaries. Rows group usage by provider and model.
- `sources` contains the external rows returned by [`session_usage`](extensions.md#session_usage) handlers. The same model can appear in multiple sources.
- `total` is Pi `Usage` across the journal and all returned rows. Check `incomplete` before treating `total.cost.total` as final. A partial source or failed handler sets it; `errors` names failed handlers.

`session.getSessionStats()` stays synchronous and journal-only, as do the footer and standalone HTML exports from a journal file.

<a id="background-work"></a>

### Background work

An idle session can start a run without new input when background work ends. `waitForIdle()` does not wait for that work. `getBackgroundWork()` lists it:

- Background tool runs started with `ctx.runInBackground()`, such as a `codemode` background script. A run is listed from its start until the session accepts its completion message. Any turn that message starts is foreground work.
- Work that extensions report through the [`background_work`](extensions.md#background_work) event. The `background_command` extension reports each job from its start until its completion notice is in the session; see [Background commands](background-command.md#completion-and-lifetime).

Each item has an `id`, a one-line `description`, an optional `survivesRestart` flag (default `false`; `true` for detached `background_command` jobs and other work that outlives a managed worker replacement), and `cancel()`. `cancel()` resolves when cancellation is requested; the work may still be stopping, and a cancelled job stays listed until its notice records the outcome. `getBackgroundWork()` only asks: it writes nothing, cancels nothing and does not disturb a working-session save.

The rule for a host: a session that is idle, is not settling and has no background work stays idle until new input. To keep a run open until then:

```typescript
await session.prompt(text);
for (;;) {
  await session.waitForIdle();
  const work = await session.getBackgroundWork();
  if (session.isIdle && !session.isSettling && work.length === 0) break;
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
const finalText = session.getLastAssistantText();
```

Read `isIdle` and `isSettling` after `getBackgroundWork()` resolves, with no `await` in between. `isSettling` is true while `agent_settled` handlers run and while the prompts and messages they sent are being started; `isIdle` is already true then. The session marks a run active in the same call that delivers a completion, so no completion is taken off the list while the session still looks idle. Normal `background_command` completion delivery is event-driven. The monitor checks about every five seconds while work is outstanding or a required filesystem watch is unavailable. If a host query finds background commands, Pi queues a delivery check without waiting for that interval.

New input is anything the list does not cover: a prompt or message from the host, and a message from an extension that does not report its work. Await your own `prompt()` calls before ending the loop: a prompt is not a run until its input handlers and auth check have finished. A steering or follow-up message queued on an idle session holds job notices back until a prompt consumes it.

After `abort()`, and in a session without a model, a job's notice is recorded without starting a run. The job is listed until then.

### Stale extension code

`getStaleSources()` lists the packages and extensions whose code on disk differs from the code this session is running. Opening or reloading another session in the same process does not change that comparison. New, resumed and forked sessions in the same directory can reuse already imported code:

```typescript
const stale = await session.getStaleSources();
for (const { kind, source, loaded, current } of stale) {
  console.log(`${kind} ${source}: loaded ${JSON.stringify(loaded)}, on disk ${JSON.stringify(current)}`);
}
```

Each item has `kind` (`package` or `extension`), `source`, `scope` and `path` as in the [runtime record](session-format.md#runtime-record-piruntime). `loaded.sha256` and `current.sha256` compare the code at import with the code on disk. For a package, the hash covers package-relative paths and contents of code, JSON and lockfiles. If trust admits additional entries, their inputs do not change the baselines of code already imported. The same package path can appear more than once when a session uses distinct baselines. For a loose extension, including a single file listed in `packages`, the hash covers only the entry file.

Package identities also report `version` and `commit` when available. These describe provenance, so a local helper edit can change `sha256` without changing either value. A Markdown-only commit does not make the package stale. The `pi.runtime` record keeps package provenance without the package hash. Symlink aliases for the same extension selection reuse the same code and baseline. `session.reload()` imports extensions again. If reload is cancelled before replacing the current extensions, Pi does not publish its extension factories to later sessions. Dependencies that Node or Jiti keep cached can still be stale after a reload. Restart the SDK host process to clear that cache. Extensions passed as factories are never listed.

The check is read-only. Pi asks Git for each package checkout’s commit when it first loads the package. Later checks reuse that answer while `HEAD`, its chain of loose refs, `packed-refs`, the checkout configuration, and the worktree and shared `reftable/tables.list` files stay unchanged. If Pi cannot safely track a checkout’s refs, it asks Git on each check. [Extension code that changed on disk](restart.md#extension-code-that-changed-on-disk) lists what the comparison misses.

A custom `ResourceLoader` that does not load extensions through `DefaultResourceLoader` reports nothing.

## Subscribing to events

Subscribe before prompting when the host needs streamed output:

```typescript
const unsubscribe = session.subscribe((event) => {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

try {
  await session.prompt("Explain this repository");
} finally {
  unsubscribe();
}
```

Session events report message updates, tool execution, queues, compaction, retries, and run lifecycle changes.

`message_end` contains the authoritative completed message. `agent_end` marks the end of one low-level agent run, but automatic recovery or queued work can still follow.

In Fitch Pi, `session.getMessageEntryId(message)` looks up the known session entry ID for that exact message object. It returns `undefined` for copies and messages without a known ID. For a live model reply, `message_end` listeners run just before the save. Queue a microtask to look up `event.message` after the save; the branch tip may already point at a later entry.

Use `agent_settled` when the host needs to know that Pi will not continue automatically. The Fitch Pi [extension event](extensions.md#agent_start--agent_end--agent_settled) also reports retained custom message identities after an abort. The `session.subscribe()` event is unchanged.

Fitch Pi also provides [metadata-only foreground run observations](extensions.md#native-run-lifecycle-fitch-pi) through the resource loader's event bus, the same bus extensions use as `pi.events`.

## Configuring a session

Without overrides, the factory creates a `ModelRuntime`, file-backed `SettingsManager`, persistent `SessionManager`, `DefaultResourceLoader`, and the configured default tools.

Each boundary can be supplied explicitly:

- `modelRuntime`, `model`, `thinkingLevel`, `persistent`, and `scopedModels` control model access and selection.
- `settingsManager` supplies merged settings or an in-memory configuration.
- `sessionManager` supplies persistent or in-memory conversation history.
- `resourceLoader` supplies extensions, skills, prompt templates, themes, and context files.
- `tools`, `noTools`, `excludeTools`, and `customTools` control the active tool set.
- The [`toolExposure` setting](settings.md#tool-exposure) controls how the model reaches individual tools: declared, loaded by `tool_search`, or called from codemode scripts.

SDK `customTools` use the same [`ToolDefinition.callers`](extensions.md#tool-exposure) policy as extension tools. For example, `callers: ["tools"]` lets a tool run from `ctx.executeTool()` without declaring it to the model, even if the `tools` selection names it. `session.getAllTools()` reports `callers` when set. Settings can change the tool's `exposure` without granting it new callers.

Before planning tool declarations from a selected model, use `await resolveRequestModel(model, services.agentDir, signal)`. This reads the current [Google API selection](models-configuration.md#switch-the-google-api-during-an-outage) without changing the selected model. Use the returned model for capability checks and pass the original model to session creation. In an extension, `ctx.agentDir` is the runtime directory to use.

Use `DefaultResourceLoader` when you want standard discovery with selected overrides. Supply a custom `ResourceLoader` when the host owns resource storage and discovery completely. Its optional `getWorkingSessionResources()` enables complete persistence by returning the current explicit extension, skill, prompt and theme paths, discovery switches and prompt inputs; `reload({ workingSession })` must restore those selections before discovery under the saved settings.

`DefaultResourceLoader` supplies [directory instructions](configuration.md#directory-instructions-during-a-session) for local tools. `noContextFiles: true` disables discovery. Setting `agentsFilesOverride` leaves the context list under the host's control and disables on-demand additions. Custom loaders without `loadScopedContextFiles` keep startup-only behavior. Local editing tools can declare [their targets](extensions.md#local-edit-targets).

<a id="settings-overrides"></a>

`settingsManager.applyOverrides()` changes settings for one process without writing a file. A file-backed manager drops them when it reloads its files, and `DefaultResourceLoader.reload()` reloads them. Apply overrides after the loader has loaded: between `createAgentSessionServices()` and `createAgentSessionFromServices()`, or after `resourceLoader.reload()` when you pass your own loader constructed with the same manager. `SettingsManager.inMemory()` has no files and keeps its settings. This gives one session its own `toolExposure`, for example a child agent that rarely needs a tool its parent declares:

```typescript
const services = await createAgentSessionServices({ cwd, settingsManager: SettingsManager.create(cwd) });
services.settingsManager.applyOverrides({ toolExposure: { macuse: "deferred" } });
const { session } = await createAgentSessionFromServices({ services, sessionManager, model });
```

Override entries match before the entries of the settings files. `session.reload()` drops the overrides with the rest; a tool that `toolExposure` no longer defers is then declared. A [saved working session](#complete-working-session-save-and-restore) records the effective settings, overrides included, and restores them.

<a id="inlineextension"></a>

Pass inline extension factories to `DefaultResourceLoader` through `extensionFactories`. Give a factory an `InlineExtension` name if it needs a stable name in diagnostics and startup output. Set `replaceable: true` to let another extension take its place if both register the same tool, command or flag during loading.

A named entry with `builtin: true` supplies the code for `builtin:<name>` instead of an inline extension. Like a configured extension file, it loads by default and appears in `pi config`. Disable it with `-builtin:<name>` in `extensions` or with `noExtensions`. Use `additionalExtensionPaths: ["builtin:<name>"]` to load it explicitly. Built-ins load after project trust is resolved and cannot handle `project_trust`.

<a id="codemode-mcp"></a>

`session.executionCwd` reports the directory selected on this branch, even if it has since disappeared. `session.cwd` stays at the original project directory. File and shell tools fail if their selected directory disappears; use `/cwd` or `change_dir` to recover.

`session.reload()` rebuilds the extension runtime and sends `session_start` with reason `reload` once `bindExtensions()` has been called. If a host calls `session.reload()` before `bindExtensions()`, `session_start` waits until `bindExtensions()`; the working-directory extension still resolves the branch's saved directory through the event bus in the meantime.

SDK sessions do not automatically load the CLI's built-in extensions. To use any of the five replaceable extensions, add the corresponding factories to `DefaultResourceLoader`'s `extensionFactories`:

| CLI extension | SDK factory |
|---|---|
| `builtin:change-working-dir` | `createChangeWorkingDirExtension()` |
| `builtin:background-command` | `createBackgroundCommandExtension()` |
| `builtin:codemode` | `createCodemodeExtension()` |
| `builtin:tool-search` | `createToolSearchExtension()` |
| `builtin:mcp` | `createMcpExtension()` |

The `tools` option filters registered tools without loading extensions. If you explicitly name `codemode`, `tool_search`, `background_command`, `change_dir` or an MCP tool (`mcp__<server>__<tool>` or a resource tool) without loading its extension, Pi returns a warning in `diagnostics`. `createAgentSession()` also prints it with `console.warn`; `createAgentSessionFromServices()` leaves rendering to the host.

`codemode` and `tool_search` start inactive. Enable them with `"defaultTools": ["+codemode", "+tool_search"]` to keep the other defaults, or let MCP activate `codemode` for servers with `codemode` exposure and `tool_search` for those with `deferred` exposure. Call `session.bindExtensions()` so MCP can connect on `session_start`. See [Codemode and MCP](../examples/sdk/14-codemode-mcp.ts).

Import `codemodeRenderers` from the package root to render live or replayed `codemode` calls with `ToolExecutionComponent` or `registerToolRenderer()`, without registering the tool.

See the focused examples for [models](../examples/sdk/02-custom-model.ts), [tools](../examples/sdk/05-tools.ts), [extensions](../examples/sdk/06-extensions.ts), and [full control](../examples/sdk/12-full-control.ts).

### Resolve a model reference without creating a runtime

`resolveModelReference(request, models, usable)` is exported from the package root.
Extensions can pass `ctx.modelRegistry.getAll()` instead of constructing another
`ModelRuntime` or parsing `provider/model:thinking` themselves:

```typescript
import { resolveModelReference } from "@earendil-works/pi-coding-agent";

const models = ctx.modelRegistry.getAll();
const result = resolveModelReference(
  { text: "google/gemini-4-neon:high", thinkingSuffix: "strict", fuzzy: false },
  models,
  (provider) => models.some((model) => model.provider === provider && ctx.modelRegistry.hasConfiguredAuth(model)),
);
```

The result is `resolved`, `ambiguous`, or `not-found`. A resolved result contains
`model` and, when explicitly supplied, `thinkingLevel`; the caller applies them.
Literal model IDs containing colons are matched before thinking suffixes. An
optional `request.provider` constrains selection to that provider. `usable` only
breaks provider ties; this function does not authenticate, refresh catalogs, change
session settings, or synthesize fallback models.

### JSON selection with read

`read` accepts `json: { path?, fields? }` to select part of a JSON or JSONC file before paging and truncation. Selection accepts `//` comments, `/* ... */` comments, and trailing commas regardless of the file extension. The selection is formatted as standard JSON.

```typescript
import { createReadTool } from "@earendil-works/pi-coding-agent";

const read = createReadTool(process.cwd());
const result = await read.execute("summary", {
  path: "report.json",
  json: { path: "/rows", fields: ["name", "status"] },
});
```

- `path` is a JSON Pointer and defaults to the root (`""`). `/rows/0` selects the first array item. In keys, escape `~` as `~0` and `/` as `~1`.
- `fields` keeps the listed immediate keys of the selected object, or of each object in a selected array. Keys such as `"a.b"` are literal names, not paths. Missing keys are omitted; `null`, `false`, and `0` values are kept. Array order and length stay the same, so a row without any listed key becomes `{}`.
- Without `fields`, the whole selected value is returned, including arrays and scalars. `json: {}` pretty-prints the whole file.

Invalid JSON or JSONC, an invalid or missing pointer target, `json` on an image, and `fields` on anything other than an object or an array of objects produce tool errors.

`offset` and `limit` count lines of the pretty-printed selection, and the usual 2000-line and 50KB limits apply. To continue, pass the same `json` options with the returned offset. A paged or truncated result can be a JSON fragment followed by a continuation notice.

The whole file is still read and parsed with `JSON.parse`, so large numbers can lose precision and the last duplicate key wins. Selection is not a query language: it has no filters or computed values.

## Examples

| Example | Purpose |
|---|---|
| [Minimal](../examples/sdk/01-minimal.ts) | Create, prompt, observe, and dispose a session |
| [Custom model](../examples/sdk/02-custom-model.ts) | Select a model and thinking level |
| [System prompt](../examples/sdk/03-custom-prompt.ts) | Replace or append to the system prompt |
| [Skills](../examples/sdk/04-skills.ts) | Discover, filter, and add skills |
| [Tools](../examples/sdk/05-tools.ts) | Select built-in tools and their working directory |
| [Extensions](../examples/sdk/06-extensions.ts) | Load file-based and inline extensions |
| [Context files](../examples/sdk/07-context-files.ts) | Add or replace project instructions |
| [Prompt templates](../examples/sdk/08-prompt-templates.ts) | Add file-style prompt templates |
| [Credentials](../examples/sdk/09-api-keys-and-oauth.ts) | Configure credential and model storage |
| [Settings](../examples/sdk/10-settings.ts) | Supply file-backed or in-memory settings |
| [Sessions](../examples/sdk/11-sessions.ts) | Control session persistence and restoration |
| [Full control](../examples/sdk/12-full-control.ts) | Replace default discovery and state services |
| [Session runtime](../examples/sdk/13-session-runtime.ts) | Replace the active session safely |
| [Codemode and MCP](../examples/sdk/14-codemode-mcp.ts) | Add the `codemode`, `tool_search`, and MCP extensions |

<a id="exports"></a>

## Resources

- [Choose a Model](models.md) covers model selection and compatible endpoints; [Providers](providers.md) covers credentials and provider-specific setup.
- [Configuration](configuration.md) explains normal discovery and settings; [Settings](settings.md) lists every setting.
- [Sessions and Context](sessions.md) explains session behavior; [Session Format](session-format.md) defines persisted entries; [Message Types](message-types.md) defines shared transcript values.
- [Extensions](extensions.md), [Skills](skills.md), and [Prompt Templates](prompt-templates.md) document resources supplied through a `ResourceLoader`.
- [CLI Integration](cli-integration.md) covers print, JSON, and RPC alternatives to an in-process SDK integration.
