# Background commands

`background_command` starts detached local shell jobs, reports their status and cancels them. Jobs and raw logs survive Pi exit/restart. Resume discovers existing work; it never restarts the command. Foreground `bash` and `powershell` calls default to 120 seconds and reject explicit timeouts above 300 seconds, so use `background_command` for longer work.

The CLI loads `builtin:background-command`. SDK hosts opt in with `createBackgroundCommandExtension()` in `DefaultResourceLoader.extensionFactories`, then call `session.bindExtensions({})`. The tool is active by default, subject to explicit allowlists, exclusions and saved selections. See [SDK](sdk.md#background-commands).

## Start, inspect and cancel

Use it for long tests, builds and watches; do not add `&` or repeatedly poll for completion.

```json
{"action":"start","command":"npm run check","timeout":600}
{"action":"status","activeOnly":true}
{"action":"status","id":"<job-id>"}
{"action":"cancel","id":"<job-id>"}
```

| Parameter | Behavior |
| --- | --- |
| `action` | Required: `start`, `status` or `cancel` |
| `command` | Required nonempty shell command for `start` |
| `cwd` | Start directory: absolute, `~` or relative to the effective shell directory. Omit it or pass JSON `null` to use that directory. |
| `timeout` | Start timeout in seconds; no default. Must be finite and positive, at most 2147483.647 |
| `id` | Job ID from this session; required for `cancel`, optional for `status`. `status` also treats the string `"null"` as omitted. |
| `activeOnly` | Status lists only: include starting/running jobs; default `false` |
| `offset` | Nonnegative integer offset after filtering; default `0` |

The model's `start` receipt includes the job ID and `logFile` without repeating the command. The expanded card, `codemode` result and status by ID still include the full command. In `codemode`, `tools.background_command(args)` returns that JSON text; parse it with `JSON.parse(...)` to read fields.

Status with an ID returns a readable output tail capped at 16KB/100 lines. Without an ID, it lists at most 20 jobs newest first, with `total` and `nextOffset`. Read the returned absolute `logFile` for full output. Status is a snapshot, not a wait.

If `status` or `cancel` cannot find the ID in this session, run `status` without an ID to list this session's jobs.

Jobs report `starting`, `running`, `succeeded`, `failed`, `cancelled`, `timed_out` or `unknown`. A missing or inaccessible worker reports `unknown`. A damaged or unreadable record reports its error on lookup by ID and appears as `unknown` in the job list. Pi does not rerun the command in either case. Cancellation can return `cancelRequested: true` while the worker is still stopping.

## Cards in the terminal

The footer shows the active job count (for example, `BG: 2`) and clears it when the last job finishes.

Until it is expanded, the tool card shows the first 10 rows of the command and one status line. A completion notice shows a summary row and the last 5 rows of the notice, which is where the output of a failed job ends. Each card names the expand key when it hides text. Ctrl+O (`app.tools.expand`) or a click shows the whole command, the job record and the whole notice. An error result is always shown in full.

In [compact view](settings.md#compact-view), the tool card takes at most two rows and the notice one summary row.

## Completion and lifetime

Completion notices enter after the entire foreground tool batch, during idle or after resume. They include the job ID, status, exit code when available, command preview and `logFile`. Success omits output; other outcomes include up to 2KB/20 lines if available. Pi reports timeout and cancellation reasons in `error` without appending them to the command's output.

After starting a job, do not sleep in `bash` or poll its log. Do independent work, or end the turn when nothing else is left: the completion notice wakes the session, and ending the turn does not end the task. A steering message enters only after the current tool calls return, so a session that sleeps in `bash` cannot be steered until the sleep ends. To look at progress once, call `status` with the job ID.

Persisted notices and terminal status results acknowledge jobs across reload/resume. A successful foreground `codemode` script also acknowledges a job when it shows the complete, unchanged `status` or `cancel` reply for that job ID after the job finishes. Reading a result without showing it, printing a summary, or cutting off part of the reply leaves the automatic notice in place.

One process at a time owns delivery for a shared session. Pi releases the filesystem lease once no active or unacknowledged jobs remain. After a delivery-owner crash, the lease normally expires in about 10 seconds before another process can take over.

Cancelling the agent leaves jobs running. Pi records their completions without waking the model, even if you cancel as a turn ends or while Pi waits to retry. This also applies after reopening the session. New user input or a run started by another extension enables wake-ups again.

Cancelling the job stops its shell process tree. `waitForIdle()` does not wait for detached jobs. Session shutdown stops monitoring without stopping jobs. The monitor listens for new jobs and state changes. It runs a periodic recovery check while there is active or unacknowledged work, or while a required filesystem watch is unavailable.

An SDK host can wait for them: `session.getBackgroundWork()` lists every job whose completion notice this process still owes the session. A job is listed from its start, while it runs and after it finishes, until its notice is in the session entries. A job whose final status the model read with `status` is not listed, because no notice follows. Each item's `cancel()` requests cancellation like the tool's `cancel` action; the cancelled job stays listed until its notice records the outcome. The list is empty when this process sends no notices: after session shutdown or a monitoring failure, and while another process owns delivery for the shared session. See [Background work](sdk.md#background-work) for the host loop.

Print/JSON invocations can exit before completion. Use `bash` when the same invocation must wait for and report the result. Otherwise report the job as pending with its ID and log path, and resume the saved session later. An in-memory session retains job files but has no conversation to resume automatically. The tool says so in a guideline and in each `start` result of a print or JSON invocation.

A host that keeps each run open until `getBackgroundWork()` is empty creates the extension with `createBackgroundCommandExtension({ hostWaits: true })`. The tool then has neither that guideline nor that `start` guidance, since the run does not end before the job's completion. The option changes no behavior: the host does the waiting.

An SDK host that exclusively owns a session and starts its jobs only through this extension can also pass `sessionOwnership: "exclusive"`. The monitor still discovers existing jobs on bind and tracks unfinished or unacknowledged work, but it does not keep an idle filesystem watch for jobs started by another owner. Leave ownership unset when another process can start jobs in the same session.

## Storage and execution policy

Each job stores its record, atomic state and unchanged raw log beside the session journal (or in the OS temp directory for an in-memory session):

```text
<journalDir>/background-commands/<sessionId>/<jobId>/
```

Pi removes `output.log` on a later session bind or job check when the job has a recorded, acknowledged outcome and both the completion and the log's last write are at least 14 days old. Active, unacknowledged and unknown jobs keep their logs. The job record and state remain available through `status`, and log cleanup never modifies session journals.

The detached worker executes the shell and writes job files, never the session journal. It uses effective `shellPath`, `shellCommandPrefix`, shell environment and current [session metadata](environment-variables.md#shell-tool-session-environment). Jobs require live compute and therefore block native working-session sleep readiness while unfinished; see [Native working sessions](working-session.md).

This is a separate native local execution tool. It does not use custom `BashOperations` backends or Bash cwd hooks. Overriding or excluding `bash` alone does not intercept it. Permission guards must also handle `background_command` with `action: "start"`; see [Security](security.md). The SSH example blocks starts while remote execution is active, leaving status/cancellation available. The plan-mode example hides the entire tool until plan mode is disabled.

For `pi-change-working-dir`, the synchronous `pi-change-working-dir:resolve-execution-cwd` event supplies the base for relative `cwd`. It is captured before worker admission; later directory changes affect later calls only. Owner errors or invalid replies refuse the start, as does an identifiable owner tool or `/cwd` command that fails to answer. Update that extension and restart rather than silently falling back. With no identifiable owner and no reply, the session cwd is used.
