# Native working sessions

A working session saves the complete private conversation and its accepted pending input. It preserves the original journal header, all branches, the selected leaf (including no selected leaf), both full steering/follow-up queues, next-turn context, model/thinking/scopes, tool restrictions, effective settings and their global/project/overrides layers, unsent prompt options and supported native mode buffers. Declaration-merged extension message roles keep their opaque JSON payloads in queues and journal entries. This is separate from a branch export.

Credentials, executable tools, live promises and process memory are not included. Restore the matching private filesystem and native resources as well. Extensions reconstruct supported state from ordinary custom entries, tool details and their private files.

## SDK

```typescript
import { createAgentSession, writeWorkingSession } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession();
const hold = await session.acquireWorkingSession({ boundary: "settled" });
try {
  hold.assertHeld();
  writeWorkingSession("/private/session/state.json", hold.state);
  // Keep the hold until the consumer has finished copying the matching files.
} finally {
  await hold.release();
}

const { session: restored } = await createAgentSession({
  workingSession: "/private/session/state.json",
});
```

Paths written through `writeWorkingSession` must be absolute, have a canonical parent directory owned by the current user and not writable by others, and name a missing file or an owner-only regular file. The writer publishes atomically after syncing its contents.

Acquisition waits for native admission/preflight, commands, asynchronous notifications, UI callbacks and settlement handlers. A `turn` request can reserve an awaited completed turn before either queue drains. That intermediate cut has `sleepReady: false` because the current agent continuation is still active. A naturally settled session can satisfy either request with a `settled` cut. Pending idle queues are saved directly; acquisition does not drain them.

`hold.blockers` explains independent work that requires live compute. Detached jobs, live MCP requests/authentication, arbitrary dialogs/custom factories, unsent drafts and unsupported custom editor state cannot authorize sleep. Ordinary MCP reconnect and later tool registration are supported. Native completion monitors pause during the hold and resume after release.

Invalidation and release are different. `hold.invalidated` makes the saved cut unusable; `hold.signal` ends only on release, cancellation or preparation failure. Native mutations are refused before changing state while reserved and invalidate the cut synchronously. Release is idempotent. Do not mutate raw Agent state or returned entry objects around the supported APIs.

Native terminal input and mutating RPC commands received during a hold invalidate the cut and wait for release before delivery. Terminal input also resumes when save preparation fails. Read-only RPC queries and display-only extension UI updates, such as status, notifications and widgets, do not invalidate the hold. Interactive UI callbacks and editor mutation remain admitted through the native gate.

SDK hosts with extra memory-owned state bind one `WorkingSessionHost` using `session.bindWorkingSessionHost({ kind, readiness, capture, restore })`. Its readiness callback returns `{ blockers }` when live memory cannot be restored. `capture` must return plain JSON data; `restore` receives it before mode startup. A mode-kind mismatch fails rather than losing buffers.

Capture, restore and `writeWorkingSession` use the same strict v1 codec. File reads, writes, journal comparison and completion digests process bounded chunks, so aggregate history can exceed Node's string limit without changing the format or dropping entries. The synchronous APIs still retain the complete state as objects in memory. Undefined object properties are omitted, but non-finite numbers, functions, symbols, getters, class instances, sparse arrays and cycles are rejected rather than silently dropped or coerced. Failed capture releases admission; an invalid write leaves the existing artifact unchanged.

By default, persisted sessions flush `sessionFile` and record `journal: { bytes, crc32, entryCount, entryIdsSha256 }`. Use `writeWorkingSession` to save the snapshot without duplicating history; restoring it requires the original journal. To capture inline history instead, call `session.acquireWorkingSession({ entries: "inline" })`. In-memory sessions always carry inline `entries`.

## Extension persistence and readiness

```typescript
pi.on("working_session_save", async (event) => {
  await flushPrivateState();
  event.appendEntry("my-extension-state", persistedState);
  event.signal.addEventListener("abort", resumeOwnMonitor, { once: true });
  return { blockers: liveDialog ? ["My extension has a live dialog"] : [] };
});
```

Save handlers are strict: errors fail acquisition. The event's `appendEntry` is the only mutation capability allowed during preparation and expires when that handler returns. Ordinary extension mutation APIs remain guarded even while an asynchronous save handler yields. `event.invalidate(reason)` invalidates the cut without releasing the lifetime. Persisted extensions need no separate state database.

Unresolved settings load or write failures refuse acquisition even after their diagnostics have been displayed. A successful write repairs its scope; an explicit successful reload adopts the persisted settings and clears that scope's failure.

## Restore

`pi --working-session /private/session/state.json` validates the artifact and matching journal before session, resource, model or extension-start construction. A malformed artifact is refused with the path of the first field that failed, for example `Invalid native working session at entries[12].message.content[0].type`. A different or newer journal is refused without repair or overwrite. Missing journals are materialized from the exact saved entries.
Journal-backed artifacts (`journal: { bytes, crc32, entryCount, entryIdsSha256 }`) require `sessionFile` to exist and match the recorded byte length, CRC-32, entry count, entry-ID digest, header, entry schema, and `leafId`, loading historical images lazily from `sessionFile` and verifying descriptor identity when opening the restored manager.

A [managed restart](restart.md#request-a-restart) with a continuation records `restartMessageSource` (`user` or `shell`) in the snapshot. The launcher passes the text separately. Restoring the snapshot alone never replays it. If an older worker omitted the source, the replacement delivers the text once as a visible custom message labelled `Source unknown`.

`DefaultResourceLoader` supports complete persistence. Custom SDK loaders need not implement `getWorkingSessionResources()` for ordinary session creation, prompting or reload. Complete capture and explicit restore require that method and a loader that honors `reload({ workingSession })` under the saved settings. Unsupported persistence fails clearly; Pi never substitutes an empty resource manifest.

SDK and service-created sessions with persistence support capture their agent directory, explicit resource selections and current trust/offline policy automatically. A directly constructed `AgentSession` also needs an explicit `workingSessionLaunch` owner. A v1 artifact without `launch` can be restored only by an SDK host supplying a persistence-capable `resourceLoader` and explicit `agentDir`; CLI/service restoration does not infer its resources. Native TUI state also preserves the effective regular/fullscreen renderer and restores it before constructing the interface. SDK and CLI restoration apply saved project trust, offline policy and settings before discovery and extension factories, including when the host supplies native services. The artifact's `settings` is the exact effective configuration (global, project, and transient overrides merged in that order); `settingsLayers.global` and `settingsLayers.project` preserve global-only preferences and relative resource origins, and optional `settingsLayers.overrides` records transient `applyOverrides` values so managed restarts can refresh global and trusted project files from disk while re-applying overrides. Restoration changes settings in memory, never overwrites settings files. Persisted setters still write only the changed fields; ordinary `/reload` reads the current files. Required saved extension-load or provider-registration failures abort restoration.

The selected model and tool policy are retained, including wildcard allow/exclude patterns, `--tools +name/-name` modifiers used on reload, and disabled builtins such as `--no-mcp`. Explicit tool allowlists (`--tools` without `+`/`-` modifiers and `allowedTools` patterns) restore their saved `activeTools` verbatim. Default-tool sessions (`usesDefaultTools: true`) recompute `(currentDefaults \ deactivatedTools) ∪ activatedTools ∪ pendingTools`, preserving saved `activeTools` order for surviving tools and keeping the base prompt byte-identical when the resolved loadout is unchanged while admitting newly direct tools and dropping newly deferred defaults across restarts. An unavailable tool named by `defaultTools`, or an unavailable MCP default, stays pending only while the current settings still expect it to be active. A saved deactivation survives another save while the tool is temporarily unavailable. Restoring requires the tool policy saved by Fitch Pi 1.10.0 or newer. Current launch options do not replace the saved selection policy. Missing selected models fail. Missing models in the saved cycling list are omitted without changing the selected model or the remaining entries' order and thinking levels. Restore never selects a different default provider.

After CLI restore, `/new`, `/resume`, and `/fork` reuse the original tool options, not the previous session's live selection. For example, if you launched with `--tools read,bash` and turned off `bash`, `/reload` keeps it off while `/new` starts with both tools. Newly registered tools matching an allowlist can still activate on reload.

Extensions can read `ctx.getPendingTools?.()` in `session_start` or `before_agent_start` to find selected tools that are unregistered or registered by an extension with `hidden` exposure. User settings can hide registered tools without making them pending. Pi saves the pending list with the working session and activates a pending tool when it registers with non-hidden exposure and the current tool policy allows it. See [active tool selection](extensions.md#pigetactivetools--pigetalltools--pisetactivetoolsnames) for how to drop pending names.

`ctx.getPendingMcpTools?.()` returns only pending MCP tools after a working-session restore. If any are still pending after `before_agent_start`, Pi warns once outside model context and continues with the available tools. Other pending tools do not hold up the run or trigger this warning.

Restoration waits for new native input. It does not replay a provider action, tool batch, retry, consumed startup prompt or old low-level loop. Accepted native TUI/print buffers remain paused until an explicit new submission. CLI `--api-key` stays transient and is never serialized.

Pi adds `restoredFromWorkingSession: true` to the initial [`session_start`](extensions.md#session_start) event without changing its reason or other SDK-supplied fields. Ordinary journal resume, `/new` and `/reload` do not set it.

## Conditional local control

The CLI enables a private Unix-socket bridge only when `PI_WORKING_SESSION_SOCKET` is set.

Before loading resources or extension factories, the worker consumes `PI_WORKING_SESSION_SOCKET`, `PI_WORKING_SESSION_EXIT_PATH`, `PI_WORKING_SESSION_LAUNCH` and `PI_WORKING_SESSION_WORKER` into its private control state. Factory-spawned processes and shell tools therefore do not pass the primary launch's transport to nested Pi sessions. The launcher retains its own environment for replacement workers and final receipts. The separate `PI_RESTART_SOCKET` still lets shell tools request a managed restart.

One JSONL connection owns one acquisition:

```json
{"action":"acquire","path":"/private/session/state.json","boundary":"settled"}
```

A successful reply contains `ok`, `path`, actual `boundary`, `token`, worker `pid`, worker incarnation `worker`, launcher nonce `launch`, `guardPath`, `sleepReady` and `blockers`. Release uses `{"action":"release","token":"..."}`. EOF releases ownership. A mismatched token cannot release another hold. Invalidation sends `{"invalidated":true,"token":"...","reason":"..."}` but keeps ownership until release.

The transient `${PI_WORKING_SESSION_SOCKET}.guard` is synchronously published before the grant and invalidated before incompatible admission returns. Its fields are `version: 1`, `token`, `pid`, `worker`, `launch`, `valid` and optional `reason`. A filesystem-freezing consumer must read this guard **after every writer is frozen**, require the exact granted token/worker/launch/PID and `valid: true`, and keep writers frozen through its sleep commit and teardown. Buffered socket notifications alone are insufficient. The guard is not archive or restore authority.

The bridge owns no archive, polling policy, leases or sleep controller. It follows the runtime's current session, and its socket/guard are removed on orderly worker shutdown.

## Completed exit

`PI_WORKING_SESSION_EXIT_PATH` enables strict final serialization to `${exitPath}.state`. The worker joins its agent, runs shutdown persistence, performs the strict native save and sends a digest-bound completion to the native launcher. Independent unfinished work or failed persistence produces no successful receipt.

An unready session cannot produce completion evidence and does not wait for readiness during quit. Launches without an exit path retain ordinary native shutdown error reporting and cleanup.

The launcher clears any prior receipt at launch and attests only its current ready worker after the final normal zero exit, with no replacement or rollback remaining. The owner-only receipt contains `version: 1`, state `path`, SHA-256 `digest`, `sessionId`, worker `pid`, `worker`, `launch`, `launcherPid` and `launcher` (the same launch nonce). Metadata commands, crashes, stale workers, incomplete finalization and mismatching artifacts produce no receipt.

An outer workspace wrapper must wait for the entire native launcher and verify this receipt, state digest/session identity and its own process/pane identities. A worker exit code or old state file alone does not establish a completed native exit.
