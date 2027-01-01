# Fitch Pi changelog

## [Unreleased]

### Breaking Changes

- Read the Codemode branch store with `readCodemodeStore(session, conversationId, context, at?)` instead of reading `CodemodeStoreDoc` directly. Existing stored values are still readable.
- Durable Codemode replay version 8 records the store snapshot at the script's start commit. Scripts still in flight under earlier versions cannot resume and must be run again if needed.
- `ExecutionEnv` implementations must expose the target machine's `os` and `arch` using Node names.
- The env conformance suite now checks that aborting POSIX shell commands stops all process-group descendants without letting waiting shells run later steps, and that abort and `cleanup()` also kill a step the shell was starting at that moment: the command's process group must be empty within a second after the command settles. Custom environments may need changes to pass.
- Storage adapters now provide a media store. Stored messages can include deferred media references; call `materializeMessages` when a consumer needs the original bytes.

### Added

- Durable tools can run after their siblings and quietly end a successful batch. Roam's built-in `stay_silent` uses this to skip unnecessary replies on automated wakes without hiding a direct user's answer.
- Roam reads live defaults from `preferences.json` and `pi.json`’s `startApp`, while keeping personal and owner choices. The server machine uses its hostname unless `kinds["pi.environments.this-device"].value.name` sets a label.
- Durable prompt sections receive the resolved model. Compaction supports automatic native summary selection and one reminder near rollover, between working turns.
- Roam validates stream and retry settings and applies HTTP idle limits per session. Set `images.autoResize` to `false` to retain original image dimensions before provider limits are applied.
- Added live steering, persistent reasoning clocks, and separate cache and connection identities. Compaction now supports native summaries, passive reminders, and pruning of search-loaded tools. Prompt sections and tools can inspect the run’s resolved policy.
- `FileInfo.mode` reports Unix permission bits when available.
- `onYield` continuations accept document attachments.
- `onYield` continuations accept inline video and video references.
- Codemode keeps audio attachments when it truncates long text output.
- Host Session, Harness and Conversation commits accept `{ admission: true }` as a third argument to check the assembled batch, including document revisions, before committing. A confirmed refusal throws `StorageCapacityError` without failing the Session; the callback is not replayed. Use only before external effects.
- In code mode, `show(tools.read(...))` prints continuation notices while `await tools.read(...)` still returns the file text. `tools.tool_search({ query, limit?, namespace? })` finds callable tools without loading them for the model. Scripts now get distinct errors for model-only and inactive tools, including after a restart.
- Store large images, audio, videos, and documents outside transcript rows. Read attachments by range, pass them through code mode as handles, and fit them to the target model without changing history. Google Files uploads are reused across session recovery.
- Tools can call `completeWithMedia` with selected stored attachments and a question. It fits the request to the chosen model and reuses Google Files uploads without adding to the conversation.
- Roam streams recordings, pictures, and documents through signed browser URLs. Open multiple media steps together, see PDF page counts when available, seek or change playback speed, paste screenshots into a conversation, and see or cancel uploads while they run.
- In code mode, reopen an attachment with `tools.read({ blobRef: media.handle })` in the same run. Use `saveOutput` for the run output directory or Roam's `tools.save_mcp_output` for an exact destination.
- `@earendil-works/pi-durable/tools` and `@earendil-works/pi-roam/v1/worker` export `withFileMutationQueue` and `withFileMutationQueues` to reserve one or more files atomically alongside `edit` and `write`. Waiting can be cancelled.
- Exported [`estimateContext()`](README.md#compaction) so context meters can share the automatic compaction estimate, and re-exported `getContextToolSupport()`, `projectToolBudget()`, and `matchesContextModel()` for custom meters.
- Selected extensions can keep a run alive after ordinary retries run out through the opt-in `GenerationHooks.onRetryExhausted` hook, scheduling one more attempt at a time on the existing generation with native backoff and preserved turn counters. Conversations without the hook, or with native retries disabled, keep unchanged settlement behavior; see the hook's TSDoc for eligible failure reasons and limits (PIF-480).
- Extensions can atomically update a conversation document when an input or continue is admitted. Sender information can survive a restart even if the input is withdrawn before placement.

### Changed

- Busy conversations now steer incoming input by default. The next eligible steering boundary takes all queued steers in order; explicit follow-ups still wait and run one at a time by default. Sender metadata set at admission stays with the message and is rendered only for the model. Background code mode completions steer as job results (PIF-494).
- `bash` and `powershell` give pure searches 30 seconds by default and cap explicit search timeouts at 60 seconds. Search timeouts suggest narrowing the directory, glob, or pattern instead of retrying a broad scan. Hosts can import the shared classifier and timeout messages through `./tools/search-bounds`.
- Foreground `bash` and `powershell` tools use a default timeout of 120 seconds and a hard maximum of 300 seconds; larger explicit timeouts are rejected before starting a program, and timeout messages say when the default limit was the cause.
- Reduced historical-read work, skipped redundant SQLite writes and avoided repeated copying of partial lines.
- Code mode now shows 6000 estimated output tokens by default and saves the omitted middle as well as the full output. Read `details.omittedOutputPath` to recover just the missing text. Code mode journal version 5 adds the `api()` global, pending namespaces, and removes the saved namespace list. Scripts started under older journal versions cannot resume.
- Only the prompt sections and tools that changed are sent, in one `pi.system` entry, as the coding agent does (tools through pi-ai's `getToolStateChanges()`): a changed section or tool keeps its place, while new sections, sections back after a removal and new tools come after the others. Before, when the result would differ from the extensions' order (a section new before a shown one, a tool installed live and then a restart), preparation removed every section or tool and sent the whole prompt or tool set again (thousands of tokens kept in context, and a full prompt cache miss on providers without mid-conversation system messages). The same sections and tools in another order now send nothing. Between compactions the model may see them in the order they appeared; a compaction's baseline lists them in the extensions' order again ([ERNDL-1609](https://linear.app/earendil/issue/ERNDL-1609))

### Fixed

- Context edits keep the original input sender in model requests and compaction summaries. A replacement cannot claim a different sender.
- SQLite-backed Codemode starts and replays read the store in pages instead of opening a transaction for every key.
- A Codemode key that fits the script's write budget now also fits a SQLite row, even when it contains escape-heavy text.
- Durable Codemode scripts no longer lose valid writes after completing tool effects because the branch passed its old store cap. Disjoint writes survive restarts, and forks keep the values at their cutoff (PIF-493).
- On Apple Silicon macOS, local execution environments subscribe to FSEvents only for requested directories. Kernel watches cover files and keep watches attached when paths are created, replaced, or moved, without polling or subscribing to whole ancestor trees.
- The image processor accepts the same WebAssembly inputs without exposing Photon’s private declarations to applications.
- Avoid inlining stored media over 1 MiB during `materializeHookMessages` and restore deferred media cleanly across hook cloning, reordering, duplication, and metadata edits; report progress callbacks across `MediaBlobStore.putReader` deduplication verification and publish phases.
- Durable recoverable-length compaction now records the shared `formatTruncatedResponseNotice` diagnostic instead of `"Context overflow"` when the turn was truncated short of a context overflow, and Pi Roam transcripts end the turn and render a warning `truncated` notice row for `stopReason: "length"` answers (including truncated tool calls).
- Live steering now runs request hooks and fits attachments before sending. Compaction preserves pending tool media, accounts for replay signatures, falls back to text when native summaries fail, and keeps summaries readable after switching models.
- Background codemode calls keep distinct keys across restarts, and returned inline images display as images after validating their base64 and image format.
- Durable and Roam reject malformed `softReminder.band` settings instead of silently disabling the passive reminder.
- Durable compacts and retries once after context-truncated replies and silent overflows. Roam and Durable reject switching a hosted reasoning window to standard mode until the context is reset.
- Fuzzy edits preserve untouched text on the same line, Unicode boundaries and literal carriage returns. Editing invalid UTF-8 now fails without rewriting the file ([#10655](https://github.com/earendil-works/pi/issues/10655)).
- An aborted or timed-out `NodeExecutionEnv.exec()` shell command on macOS no longer lets a waiting shell go on to its later steps after the current step is killed. A step that the shell was starting when the kill landed, which that kill can miss, is now killed as soon as `NodeExecutionEnv` sees the shell exit; the same applies when `cleanup()` kills the command.
- SQLite refuses oversized input and write admissions without failing the Session. An already queued input or write whose encoded entry cannot fit settles `unanswered` with `input_too_large` (without advancing head or resetting an active `postTools` run), preserving the current answer and allowing valid queued items to continue. Idle `Conversation.submit()` checks admission once per commit. Actual commit and uncertain storage failures remain fatal.
- Fixed a native `NodeExecutionEnv.watch` that falls back to polling while it starts, because the system is out of watches or file descriptors, scanning twice per poll interval and keeping a poll timer for one interval after `stop()`.
- Codemode preserves known recording durations when showing or returning audio, including when large attachments are stored separately (PIF-470).
- Compaction and meters account for edits and the selected API's tool layout, including inline changes. They reuse measurements only when the accounting model matches and the measured prefix still applies. Recorded usage and replay rules are unchanged.
- With all-message steering, Durable includes eligible queued corrections and peer messages in the first request after a blocking summary.
- Durable closes without charging a task restart when shutdown overlaps its reservation. Pending work stays available on reopen, even after repeated graceful shutdowns (PIF-490).
- Durable includes queued all-mode corrections in the first request after a blocking summary even if an older queued write became stale. Writes that can still be placed retain their priority (PSA-330).
- Durable and Roam no longer count unreplayed reasoning from empty length stops toward context pressure. Pending input and tool results stay available to continue, while billed usage stays recorded (PSA-330).
- Composite reads queued before `close()`, including `context()`, `usage()`, and agent resolution, now finish before storage closes even when waiting behind an earlier commit, while reads already past their initial step only finish the lookup in flight.
- Closing during pending task commits or scheduler checks now rejects `waitForTask()` instead of hanging, prevents late task fault reports, and skips interrupted reservation and reconciliation writes so pending work can resume on reopen while in-progress task commits still settle.
