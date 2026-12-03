# Upstream integration: 2026-12-03

## Baseline

PEA-241 merges the exact upstream `v1.8.0` tag (`867444aa64f64a5dd69efe74a620530fa5fd37ea`)
into Fitch Pi `7782c6e6b95d2894725465b1b882741482e441a5`, preserving both parents. The common
ancestor was `v1.7.0` (`fb0fe823539f6d04850f6e34748c01f01f212e1f`). The tag brings in
1,368 commits and changes 2,314 paths. This sync does not include later commits from `upstream/main`
or the Google AI Plan draft.

## Incoming changes

- **AI and coding agent:** OpenRouter separates images served through chat completions from those
  served by `POST /images`. Classifier and image requests accept a session ID. Extensions can record
  usage with `pi.appendUsage()`. Two prompts submitted in the same tick use the normal prompt queue.
  Losing the terminal runs session shutdown before exiting with code 129.
- **MCP:** Existing servers still receive `initialize`. Servers using protocol `2026-07-28` support
  `server/discover` and tool-list updates through `subscriptions/listen`. The `mcp.json` schema
  describes both protocols.
- **Chord and apps:** Named ticks grant remote contract members. Upgrade hosts and clients together:
  the link protocol is now version 4. Web and terminal surfaces take a context and expose `close()`.
  p2 renders Mermaid diagrams. p3 takes its upstream migrations, and p4 enters the workspace.
- **Durable and Env:** `FileSystem.flushDir` flushes directory entries. SQLite schema v3 and Store
  schema v2 migrate indexed strings to plain text. Durable adds the separate pi-images processor.
  `pi-env agent` can serve an environment through Radius, and `Connection` can use a supplied transport.

## Conflict decisions and silent overlaps

Git reported 121 conflicting paths. Of the 262 paths changed on both sides, 141 merged without
conflict markers.

| Area | Resolution |
| --- | --- |
| Manifests and locks | Workspace packages use `1.8.0`. Kept higher reviewed external pins, `undici` 8.12.4, and coding-agent's Chord, Durable, and optional Sharp dependencies. Adopted `cross-spawn` 7.1.2, `minimatch` 11.0.9, and pi-schema in coding-agent and MCP. The installer validates workspace versions by membership: the external `@earendil-works/pi-images` is version 0.1.1. The Nix model catalog is byte-identical to the tag. |
| Changelogs | All 11 packages take the released sections from the tag. Fork entries remain under `Unreleased`; the now-released Chord watcher fix is no longer listed there. |
| Sessions and restart | WorkingSession retains whether the saved directory was the cwd's default, and `SessionManager` tracks its explicit `agentDir` so SDK `createAgentSession({ agentDir })` and CLI `--working-session` crash recovery without `PI_CODING_AGENT_DIR` preserve custom agent-directory session routing across `/restart`, `/new`, `/fork`, `/clone`, and `/resume`. Older snapshots still open. Same-tick prompts enter the normal queue without bypassing either the WorkingSession gate or the manual compaction queue. |
| Background commands | `background_command` anchors job storage beside `getSessionFile()` when persisted, so reopening a journal outside the default session directory with `SessionManager.open(path)` still finds its jobs under `v1.8.0`'s default-directory `getSessionDir()` behavior. |
| AI models and requests | DeepSeek Flash accepts system updates in place; V4 Pro uses one leading prompt. Z.AI is unchanged. The fork uses one Responses WebSocket continuation builder for Codex and OpenAI: its saved and current comparison keys ignore `max_output_tokens`, but the next request still sends the new limit. Google's chat models use upstream's type-filtered catalog source alongside the native Google image models, Decisions, Interactions, and the `google-ai-plan` provider based on draft `628d2cca`. Both OpenRouter image routes, `pi-image`, and `google-images` are registered. Cached v1.7.0 OpenRouter entries retain their chat-completions route. |
| Codemode, shell, and exports | Classifier and image calls forward the session ID alongside the fork's caller checks and `models.docs()`. The local shell honors argv, stdin, and `PI_BASH_COMMAND` transports. HTML export substitutes literal strings via callbacks so `$` replacement sequences survive gzip and image deduplication. Skill metadata copies retained strings while keeping the grouped prompt and `skillExposure`. |
| Chord and p2 | Native watcher and base-build process cleanup replace the fork implementations. The linked-plugin regression checks the actual filesystem watch handle. A late worker `ready` resolves its start and records the run report without changing `stopping` to `running`. Kept iterative JSON equality and migrated the job-result producer regression to `defineDocument`. p2's fork tests use named ticks and close the context-bound surfaces. |
| MCP | Both protocol handshakes check that the client is still connecting before announcing success. Concurrent close callers, including calls by close listeners, continue to join the same transport cleanup. |
| TUI and Markdown | Dialog input uses upstream's printable key decoder, shifted deletion bindings, and cursor-at-end and undo behavior. Editing and mouse placement retain the fork's grapheme handling. Quoted blocks use upstream's block text style before the fork adds source-selection annotations. Path links and Markdown render decorators remain. |
| Interactive session and fixtures | `/tree` uses the selected navigation target. Terminal loss performs cleanup without writing to the lost terminal. The fork keeps managed restart, compact view, and windowed transcript rendering. Git branch polling uses upstream's WSL detection. SDK examples, session fixtures, and provider tests retain the fork's session configuration and supported model IDs. |
| Durable and Env | Kept Durable's input-size admission, stored-claim filter, and codemode output paths alongside the new storage formats and nested truncation diagnostics. Env retains its macOS process-group cancellation and its full output-drain grace period after backpressure clears. |

## Retired fork deltas

- Upstream now owns dialog printable decoding, DeepSeek Flash's in-place prompt updates, the Chord
  plugin watcher's close guard, and waiting for base-build process output to close. Z.AI keeps its
  separate prompt policy. A worker whose `ready` crosses `stop` still needs the fork's `stopping` guard.
- Env uses upstream's transport lifecycle. A transport can deliver its first bytes before the
  connection installs it as the current session, so the fork's previous identity-only check would
  discard those bytes. The close, framing, and no-replay regression cases remain.

## Verification

On Apple Silicon macOS:

- Both `npm install --package-lock-only --ignore-scripts` and `npm install --ignore-scripts` passed.
  The installer lock regenerated and passed `--check`. The released-changelog check matched `v1.8.0`.
- `npm run hydrate:model-data` produced 1,670 tool-capable models, including four `google-ai-plan`
  chat models and three native Google image models. The 11 runtime workspaces built from those
  hydrated values. The Env daemon also built with its locked Rust dependencies.
- `npm run check` and `npm --prefix apps/p2 run check` passed. Zero unmerged index entries remained.
  `git diff --check` on the working tree and the staged delta against the tag passed. Comparing
  against the fork parent also reports space-before-tab indentation in two unchanged upstream
  Markdown files (`apps/p4/docs/things-decisions.md` and `packages/chord/docs/plugin-authoring.md`).
- Focused `./test.sh` runs passed **1,560 tests in 43 files**. Twelve Linux-only Chord tests and
  one Termux installer test were skipped on macOS. The full matrix is left to CI.

| Area | Passed | Coverage |
| --- | ---: | --- |
| AI | 363 | Codex and OpenAI WebSocket requests, provider catalogs, image model routing, Gemini stop reasons and signatures, Z.AI, retries |
| Coding agent | 464 | WorkingSession and file operations, prompt queue, `/tree`, runtime shutdown, Codemode, shell transport, cache warming, model selection, remote catalog, compact exports, subagent extension |
| TUI | 192 | Input, Markdown, mouse editing and selection |
| Chord | 173 | Worker stop/ready, watcher close, base processes, job result versions, iterative JSON equality |
| Durable | 183 | SQLite and StoreStorage migrations, stored claims, input admission, codemode diagnostics |
| MCP and Env | 124 | Stateless negotiation, HTTP subscriptions, joined transport close, daemon connections and remote operations |
| p2 | 29 | Cache warming, terminal and Chromium Mermaid, and two Chromium outbox regressions |
| Fork installer | 32 | Installer and update fixtures; no installed fork was activated |

**Node 24 finding:** on Node 24.23.0, one Durable cost assertion saw five extra SQLite
recompilations. The exact `v1.8.0` tag failed the same assertion with the same count. The five
queries reused their prepared statements, but Node's SQLite recompiled them when binding indexed
parameters. All 183 Durable tests passed unchanged on Node 26.14.0, which includes
[the Node fix](https://github.com/nodejs/node/pull/66983). No SQL or assertion was changed.
