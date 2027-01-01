# Managed restarts

The bundled Node CLI runs Pi inside a worker, with a small launcher outside the agent process. Restart replaces the worker using complete native state tied to the **same saved session file**. It does not replay startup prompts, attachments, completed commands, or provider requests.

Use `/reload` for changed extension source and resources in the current process. Use restart for core/runtime changes or a clean process.

## Request a restart

From a Pi shell tool:

```bash
pi restart --message "Verify the updated tool, then continue the task"
```

The response says **Restart queued**, not ready or successfully activated. Pi waits for final idle: no streaming, running tools or extension commands/handlers, admitted UI/shortcut activity, automatic retry/compaction, queued steering/follow-up messages, or unfinished `agent_settled` handlers and their deferred actions. It runs `session_shutdown` handlers, exits gracefully, then starts the replacement.

In the TUI, `/restart` does the same. Without text, the replacement waits for input. Supplied text starts one turn after startup, labelled `[Restart continuation]`. Its source determines how Pi records it:

- `/restart <text>` in the editor sends your text as a user message.
- `pi restart --message <text>` from a shell sends a visible `restart-continuation` custom message. It supplies context, not user approval. Extensions receive `before_agent_start` with `messageType: "custom"` and `event.message` instead of `event.prompt`.
- When upgrading from a worker that did not record the source, Pi cannot distinguish these two paths. It preserves the text from either one in a visible `restart-continuation` custom message labelled `Source unknown`.

Requests require a saved session. Ephemeral sessions, stale session IDs, invalid runtime/extension paths, and pending input that would be lost are refused. Manual restarts restore the unsent editor draft, including edits made while waiting. Pending input arriving after queueing cancels the restart. An external editor or blocking dialog postpones restart. Interrupting the run, retry, or compaction cancels a pending restart. Normal quit and termination signals never request a replacement.

`pi restart --help` lists options, examples and exit codes. Exit 0 means queued (or help); exit 1 means invalid options, unavailable control endpoint, or a refused request. Outside a managed interactive Pi shell, the command fails with a clear error.

## Extension code that changed on disk

`/new`, `/resume` and `/fork` in the same directory reuse imported extensions when their source selection stays the same. An SDK session that selects the same file under a different source (for example, as an explicit extension instead of a settings package) can import it again without changing the code any existing session runs. `pi update`, a `git pull`, and edits on disk do not update the code in a running session.

A managed interactive session checks its loaded extension code and, unless pinned via `--runtime`, its Pi runtime at startup and after agent runs. It watches for changes on disk between runs. If a watch fails, Pi also checks every minute until the watch recovers. While the loaded code and disk differ, the footer shows:

```text
extensions changed on disk: /restart
```

(Or `pi changed on disk: /restart` when only the Pi runtime changed, and `pi and extensions changed on disk: /restart` when both changed.)

The status is for the user: while the current process keeps running, its system prompt, tools and messages do not change. `/restart` loads the current code on the same session and, for default-tool sessions, recomputes the active tool loadout from current defaults plus session activations and deactivations (leaving unchanged restarts byte-identical while picking up newly direct tools and dropping newly deferred tools). `/reload` also imports the extensions again and clears the extension status, re-evaluating extension ESM and TypeScript modules outside `node_modules` (plus `jiti`-loaded TypeScript extension packages), while modules that Node caches by path keep their first version until a restart: package modules in `node_modules` that Node loads natively, and CommonJS modules (`.cjs` files and CommonJS `.js` files).

What is compared:

| Loaded source | Compared |
| --- | --- |
| Installed Pi runtime (unpinned launcher invocation) | Re-resolved invocation entrypoint worker path, installed `package.json` `version`, and `fork-release.json` `commit` |
| A package from settings that supplied an extension | SHA-256 of package-relative paths and contents of code files, JSON manifests and data, and dependency lockfiles |
| Any other extension file, including `-e` sources | SHA-256 of the entry file |

An uncommitted edit to a package helper can trigger a restart even if the version and commit stay the same. A commit that changes only a README or skill Markdown does not. The [runtime record](session-format.md#runtime-record-piruntime) keeps the package version and commit for provenance. Only `getStaleSources()` reports the package code hashes.

The package check covers JavaScript, TypeScript, native modules and WebAssembly. It skips declaration files, common root development configs, and directory links outside the package. It skips `.git`, `node_modules`, `skills`, `test`, `tests` and `__tests__` directories unless they contain an extension entry point.

Other changes that do not trigger a restart:

- A changed file that an extension outside a package imports, when its entry file is unchanged.
- An unpinned runtime update after pinning via `pi restart --runtime <dir>` from a shell tool (another `pi restart --runtime <dir>` updates the pin, and only a full CLI launch resumes tracking the original invocation path).

Print, JSON, RPC and SDK sessions show no status. An SDK host can ask its session; see [Stale extension code](sdk.md#stale-extension-code).

### Restart automatically

With [`restartWhenStale`](settings.md#updates-and-warnings) set to `true`, a managed interactive session does the `/restart` itself. The setting is off by default.

```json
{
  "restartWhenStale": true
}
```

The session restarts when all of the following are true:

- The changed code has been the same on disk for 30 seconds. Each further change starts the 30 seconds again.
- No changed package has an unfinished `pi update`. An update of a git package is unfinished from the moment before its commit moves until its files are cleaned and its dependencies are installed.
- The session is at final idle, as for `/restart`.
- The editor is empty and no input is pending.
- The session has no background work that would be lost on restart: no in-process background tool run and no extension `background_work` item without `survivesRestart: true`. Detached `background_command` jobs report `survivesRestart: true`, keep running across worker replacement, and do not postpone the automatic restart.

If one of them is not true, nothing happens and nothing is shown except the footer status. The session looks again every 30 seconds and after every agent run. A draft is never discarded and a running agent is never interrupted.

The restart is the same managed restart as `/restart` without text: the same saved session, no continuation message and no model request. The session shows `Extensions changed on disk; restarting Pi on the same saved session.` (or `Pi changed on disk; ...` / `Pi and extensions changed on disk; ...`) before the worker is replaced. [Startup recovery](#startup-recovery) applies if the replacement does not start.

A restarted worker compares against the code it imported, so it restarts again only after the disk changes again. The 30 seconds cover an update made by hand, such as `git pull` and then `npm install` in a package checkout. If the install takes longer, the session can restart before the install is finished; `/restart` afterwards loads the finished package.

## Stage changes without overwriting the working version

```bash
pi restart -e /staged/my-tool-v2.ts -e /path/to/keep.ts \
  --message "Confirm the updated tool and continue"
```

Supplying `-e` / `--extension` **replaces the explicit CLI extension list**. Include every explicit extension you want to keep. Omitting it preserves that list. Local paths resolve from the requesting shell's working directory; `builtin:<name>` is also accepted. Discovery, tool-selection and trust flags are retained; restart does not enable discovery or silently approve a project.

For runtime changes:

```bash
pi restart --runtime /staged/pi-coding-agent \
  --message "Validate the new runtime and continue"
```

The package directory must contain `dist/bundle/cli-worker.js`. `--runtime` pins that exact worker for later restarts. Another `--runtime` changes the pin; a full CLI launch returns to following the original invocation path.

Without a pin, each restart re-resolves the original invocation path, including the npm-global package symlink. A concrete release path or source entrypoint stays at that location. There is no managed-installer version-pointer protocol.

**Keep the working runtime, dependencies and extension files intact.** Activate separate staged paths. Rollback selects the previous worker and arguments; it cannot undo file edits, restore Git state, or reverse external side effects.

## Startup recovery

Readiness is signalled only after TUI initialization. If the selected worker cannot start, exits before readiness (even with exit 0), or goes 60 seconds without reaching a later startup step, the launcher starts the **exact previous worker and arguments once**, resuming the same saved session with the previous explicit extensions and pin policy. Repeated or out-of-order progress messages do not extend the deadline.

Models removed from the saved cycling list are omitted during restoration; the selected model must still exist. The startup failure is shown as a warning. When a message was supplied, a separate `restart-failure` custom message reports the failure in the same turn. Without a message, no model turn starts. If recovery also fails, Pi stops; it never loops. After a failed startup rollback, automatic restarts (`restartWhenStale`) suppress re-attempting that same failed runtime while keeping the footer indicator and manual `/restart`, resuming automatic restarts only if the target runtime changes again.

For each failed attempt, Pi reports the last startup step the worker reached, if available. For example, `Last startup step: starting extensions and discovering resources.` means the worker reported that step but did not report the next one.

When recovery also fails before readiness, the launcher keeps the complete private state file and prints its exact path. It does not pick another model, relax validation, or fall back to journal-only resume. If the saved model is no longer registered, the startup error names the configuration layer that excludes it; see [Unavailable model diagnostics](models.md#a-saved-or-selected-model-is-unavailable). Fix the cause, then resume the exact state:

```bash
pi --working-session "/tmp/pi-restart-state-XXXXXX/working-session.json"
```

That launch treats the file as user-supplied and leaves it in place; delete the file and its directory after recovery. Stopping Pi with a signal during startup removes the file as usual. The launcher only removes its own native `pi-restart-state-*` artifact; a path supplied by the user is never removed.

Quitting an unready replacement with Ctrl+D, `/quit` or `ctx.shutdown()` is an intentional exit: the launcher exits instead of rolling back, even if shutdown handlers are still running when the startup deadline passes.

Readiness is not proof that every provider or tool works. Validate candidates first. Failures after readiness are not automatically rolled back or replayed, because work may already have had side effects.

## Work that outlives a worker

Extensions that own processes beyond one worker, such as background agents, can use `ctx.managedHost` (present only under a launcher that supports it):

- `ctx.managedHost.owner.pid` is the launcher, which survives restart and rollback. Use it as the liveness owner instead of `process.pid`.
- `ctx.managedHost.ready` resolves `true` once the launcher accepts readiness and retires rollback, or `false` if this worker shuts down first. Adopt inherited work and publish results only after it resolves `true`. Do not await it in `session_start`; readiness follows that handler.
- `session_shutdown` with reason `quit` carries `disposition`: `handoff` (a ready worker committed a restart), `provisional` (an unready replacement is retiring and rollback may follow) or `release` (the parent is exiting). Keep owned work for `handoff` and `provisional`; stop it for `release`.

`managedHost` and `disposition` are absent in SDK, print and RPC modes; keep process-lifetime behavior there.

## Complete native state

Managed restart requires a Fitch Pi 1.10.0 or newer launcher and target runtime. Session history remains the authority. Every restart requires an existing private artifact in the complete [native working-session format](working-session.md) to preserve the selected leaf, all branches, effective settings and tool selection policy (recomputing default-tool sessions from current defaults plus saved session activations/deactivations, and preserving explicit tool allowlists verbatim). Because restarts stay on the same host and require a saved session file, the restart state file attests the flushed journal's exact byte length, CRC-32, entry count, and entry-ID digest (`journal: { bytes, crc32, entryCount, entryIdsSha256 }`) instead of copying gigabytes of journal entries and historical base64 images into temporary storage; the replacement worker verifies and restores the journal in one pass with historical images deferred on disk. Journal entries of types the native format does not model, such as legacy fork `context_window` boundaries, are carried as opaque records. If the final capture fails after shutdown, Pi prints the failure and the resume command and exits with status 1. Missing, journal-only or incompatible handoffs are refused; there is no journal-resume fallback. Original CLI options are retained except session-selection flags, consumed startup prompts/attachments, and `--model`/`--provider`/`--thinking`. With `--api-key`, the launch model is kept because the key applies to it; the key is never serialized. Extensions persist their own state with ordinary session entries and shutdown handlers. Restart still waits for runnable queues to drain and refuses pending next-turn context. It does not transfer arbitrary callback memory, migrate the runtime or replay completed effects.

Managed restarts refresh global and trusted project `settings.json` layers from disk before discovery and extension factories while preserving transient in-memory overrides (`applyOverrides`), so settings-file edits and removals take effect across `pi restart`, `/restart`, and `restartWhenStale` (falling back to the saved layer if a settings file cannot be parsed). Explicit `--working-session` and SDK restores continue to restore the captured settings verbatim. Each restart creates a private state file in its own temporary directory, independently of journal-directory permissions. It remains available through startup rollback; the launcher removes the file and empty directory after a replacement becomes ready or the launch ends, except when both the replacement and its recovery fail before readiness (see [Startup recovery](#startup-recovery)). A user-supplied `--working-session` file remains untouched.

## Scope and development

Print, JSON and RPC modes do not expose the interactive control endpoint. SDK hosts and standalone binaries retain their existing lifecycle. Managed control remains available with `-ne`, which still disables ordinary extension discovery.

While managed control is active, restart guidance is a prompt section named `restart`. Each run sets it in `before_agent_start`, so Pi records it in the session like any other section and it stays in place across idle or deferred custom-message wakeups, tool batches, reloads and saved-session resume. A process that runs the same session without managed control, such as print mode or a child session started from a copy of the session, sends the same leading system message and records the removal of the section as a later system message. The provider's cached prefix and the thinking blocks bound to it stay valid. This holds for a model that accepts system messages during the conversation. For any other model Pi folds every later system message into the leading one, so there the leading text changes with the removal, as it does with every other change that such a process records. Forced prompts still receive the guidance once, without persisting or restoring the forced text on later runs.

A session window recorded before the section was saved has no `restart` in its leading system message, and its requests carried the guidance there unrecorded. Pi keeps adding it to that message until the window's next compaction records the section.

The local socket lives inside a private temporary directory. It is recreated on reload/session replacement and removed on shutdown. Long Unix socket paths fall back to a short temporary root: `$PREFIX/tmp` on Termux (or the Node runtime's sibling `tmp` when `PREFIX` is unset), `/tmp` elsewhere. If control cannot initialize on a fresh launch, Pi warns and remains usable without restart; a replacement launch fails so its parent can roll back. It is not a security boundary against other code running as the same user. Extensions remain trusted code; see [Security](security.md).

The launcher stays loaded across worker replacements. Launcher changes require a full CLI launch. In source development, `src/cli-launcher.ts` starts `src/cli-worker.ts`, which enables the [Node.js compile cache](environment-variables.md#nodejs-compile-cache) before loading `src/cli.ts`. The bundled equivalents are `dist/bundle/cli.js`, `cli-worker.js` and `cli-runtime.js`. The installer helper `getRestartRuntimeWorker` remains exported from `dist/cli/launcher.js`.

## Validation

The source-level guidance regression needs no build or installed CLI. From the repository root:

```bash
./test.sh -- bash -c 'cd packages/coding-agent && node ../../node_modules/vitest/dist/cli.js --run test/restart-guidance.test.ts --maxWorkers=1'
```

It uses the actual restart factory, native SDK harness, fork IPC and private control socket, with a faux provider. It also covers the stale-code footer status and the automatic restart, with a package that changes on disk and a fake clock for the waits. GLM, Responses and Codex payloads are captured before transport to verify unchanged leading instructions and submitted prefixes; this is not a measured provider cache-hit guarantee. It also checks forced-run scope and unrelated system content/tool updates. It does not replace the process-replacement terminal smoke test.

After building the runtime packages, from `packages/coding-agent`:

```bash
node ../../node_modules/vitest/dist/cli.js --run \
  test/restart-launcher.test.ts test/restart-tui --maxWorkers=1
```

The terminal test requires tmux, uses a private socket and isolated HOME, and makes no network or paid provider calls. Set `PI_TEST_CLI=/installed/release/dist/bundle/cli.js` to test an installed release. Tests verify actual process replacement, same-session resume, continuation exactly once, no replay of completed side effects, explicit extension replacement, and one-shot startup rollback.
