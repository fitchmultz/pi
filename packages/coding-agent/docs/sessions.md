# Sessions and Context

Pi saves a conversation as a session. The active branch of that session supplies conversation history for the next model request. Use session commands to continue work, explore another branch, or reduce the amount of history sent to the model.

## Continue or switch sessions

Pi saves sessions automatically unless you start it with `--no-session`.

```bash
pi --continue
pi --resume
```

`--continue` opens the most recent session for the current directory. `--resume` opens the session picker. In interactive mode, `/resume` opens the same picker and `/new` starts a new session.

The directory where a session starts determines its project configuration, trust and default session storage. Use `/cwd` or `change_dir` to change the active execution directory on the current branch without moving the session.

| Entry point | Working directory |
|---|---|
| `--continue` | The current directory |
| `--resume`, `/resume`, `--session`, `/import` | The session's working directory, which can differ from the current directory |
| `--fork`, or a `--session` ID from another directory that you choose to fork | The current directory, in a new session |

If a session's working directory no longer exists, for example after the project folder was renamed, interactive mode asks how to open it:

- **Continue** runs the session in the current directory. Pi does not store that choice, so it asks again the next time you open the session.
- **Fork** copies the session into the current directory as a new session with a new ID, like `--fork`. The original stays unchanged. The copy is stored like other new sessions for the current directory.
- **Cancel** leaves the current session open, or exits at startup.

Other modes exit with an error.

Use `/name` or `--name` to assign a recognizable session name. Run `/session` to verify the current session file, ID, message count, token usage, and cost.

The session picker lets you search, rename, and delete sessions. It can also show paths, change sorting, and limit results to named sessions. See [Keybindings](keybindings.md#sessions) for its shortcuts.

## Choose how to branch

Pi stores entries as a tree, so returning to an earlier point does not erase the branch you leave.

| Action | Result | Use it when |
|---|---|---|
| `/tree` | Moves within the current session file | Related alternatives should stay together |
| `/fork` | Creates a new session from an earlier user message | The alternative should become separate work |
| `/clone` | Copies the active branch into a new session | You want a separate copy of the current state |

In `/tree`, select a user message to put its text back in the editor. Edit and submit it to create another branch. Selecting an assistant response or another entry continues after that entry with an empty editor.

When you leave a branch, Pi can summarize it and attach that summary to the branch you enter. This preserves relevant work from the abandoned path without including every message from it.

For the persisted tree and entry types, see [Session Format](session-format.md).

## Manage conversation context

The model receives the active branch, not every branch in the session file. Pi combines that history with the system prompt, discovered context files, available tools, and loaded skill descriptions. [How Pi Works](how-pi-works.md#context) describes how those inputs are assembled.

The footer shows current context usage. When the active context approaches the model's limit, Pi normally compacts older history automatically. Compaction adds a summary and keeps recent messages for the model. It does not delete the original session entries, and earlier turns stay in the interactive transcript so you can scroll back through them.

Run `/compact` to compact manually. You can add instructions when the summary should preserve a particular topic or decision. Configure automatic compaction and retained history through [Settings](settings.md#compaction).

Compaction can fail if the provider is unavailable or cannot accept the summarization request. Correct the provider problem and run `/compact` again. Disabling automatic compaction does not disable the manual command.

See [Compaction Reference](compaction.md) for thresholds, retained boundaries, branch-summary behavior, and extension hooks.

## Control session storage

By default, Pi stores sessions under `~/.pi/agent/sessions/`, grouped by working directory. Use `--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, or the `sessionDir` setting to choose another location. The CLI option has highest precedence.

Without one of these, a session opened by path or with another working directory still saves new sessions (`/new`, `/fork`, `/clone`) in the default folder of its working directory, not in the folder the opened file is in.

Use `--no-session` for an ephemeral run. An ephemeral session cannot be resumed after Pi exits.

## Export or share a session

Use `/export` to write the current session as HTML (default), JSON (`.json`), or JSONL (`.jsonl`), with optional `.gz` or `.zst` compression (for example `/export session.json.zst` or `/export session.html.gz`) and opt-in `--max-size <size>` when fitting an upload cap. HTML exports are lossless by default, deduplicate images into a single-encoded table, and gzip-compress transcript data for offline decompression in the browser. `/import` accepts `.jsonl`, `.json`, and `.gz`/`.zst` compressed session exports. Use `/share` to upload a session and get a viewer link. By default, Pi uses a Radius artifact when Radius authentication is configured; otherwise, it uses a private GitHub gist. Set [`sessionShareDestination`](settings.md#sessions-and-context) to `gist` or `radius` to force one destination.

Exports reject a symlink as the output file, including a dangling link; name the intended file explicitly instead. Directories and special files are also rejected. Importing compressed or JSON exports requires hard-link support in the session directory so a failed import cannot leave a partial journal or overwrite an existing one.

Review exported or shared sessions first. They can contain prompts, model responses, tool arguments, command output, file contents, and extension messages.

## Report a bug

Run `/bug [description]` to prepare a private report for the Pi developers. You can include the session transcript, omit it, or ask the current model to summarize the problem. Review any transcript or generated summary because it can contain sensitive conversation data.

The report includes environment and provider configuration without credential values, plus recorded error diagnostics. Upload it through `radius.pi.dev` or export the same report as a zip to inspect and share yourself. Uploads do not require a login; Radius authentication attributes the report to your account so the developers can follow up. If an upload fails, Pi offers to export the zip.
