# fitchmultz/pi — personal Pi fork

Personal fork of [earendil-works/pi](https://github.com/earendil-works/pi), synchronized through upstream `main` (`b4d20f0f1a3696a6e450ff460fdc62f7d7a1d67d`, post-`v1.8.0`). Everything not listed below follows upstream behavior and public APIs; integration history lives in `git log` and package `CHANGELOG.md` files.

Supported and tested desktop platforms are **Apple Silicon macOS** and **Linux (`x64`/`arm64`)**, plus **Android/Termux** device support. Windows and Intel macOS are not supported or tested.

## Fork features

Default source paths below are relative to `packages/coding-agent/src/` unless a package path is given.

| Feature | Owner | Docs |
| --- | --- | --- |
| Bedrock Converse combines adjacent same-role messages, keeping block order and trailing cache points | `packages/ai/src/api/bedrock-converse-stream.ts` | — |
| Foreground `bash`/`powershell` default 300 s timeout when `timeout` is omitted | `core/tools/{bash,local-shell}.ts` | [Background commands](packages/coding-agent/docs/background-command.md) |
| Managed restart (`pi restart`, `/restart`): journal-attested working-session handoff, 60 s readiness + one-shot rollback, `managedHost`/`disposition`, disk settings refresh, and `httpProxy` env sync | `cli/{launcher,restart-protocol}.ts`, `extensions/restart/`, `core/{working-session,settings-manager,http-dispatcher}.ts` | [Restart](packages/coding-agent/docs/restart.md) |
| Detached `background_command`: durable jobs/logs across exit/restart and automatic completion delivery | `extensions/background-command/`, `config.ts` | [Background commands](packages/coding-agent/docs/background-command.md) |
| Opt-in `codemode` background scripts (`background: true` receipt + deferred completion/store writes) | `extensions/codemode/`, `core/{agent-session,nested-tool-calls}.ts`, `packages/codemode/src/source.ts` | [Codemode](packages/coding-agent/docs/codemode.md#background-scripts) |
| Background work report (`AgentSession.getBackgroundWork()`, `background_work` event, `survivesRestart`) | `core/{background-work,agent-session}.ts`, `extensions/background-command/` | [SDK](packages/coding-agent/docs/sdk.md#background-work) |
| Idle-only context boundaries (`ctx.compact({ boundary })`, `AgentSession.compactBoundary()`): save an extension-supplied summary without a model call or stopping background work | `core/agent-session.ts`, `core/extensions/types.ts` | [Extensions](packages/coding-agent/docs/extensions.md#ctxcompact) |
| `read` JSON/JSONC selection, multi-page continuation offsets (up to 5 pages), and graceful past-EOF tail note | `core/tools/{read,read-json}.ts` | [SDK](packages/coding-agent/docs/sdk.md#json-selection-with-read), [Codemode](packages/coding-agent/docs/codemode.md#call-tools) |
| Missing-path hint (`read`, `grep`, `ls`, `find` report nearest existing parent + 12 closest entries) | `core/tools/missing-path.ts` | [Extensions](packages/coding-agent/docs/extensions.md#remote-execution) |
| Codemode `show(...calls)`, 1 MiB unpaged nested `read`, `tools.tool_search()` alias, 6000-token output cap + omitted-middle file, and exact unavailable-tool diagnostics alongside upstream `api()` / `<codemode>` discovery | `packages/codemode/src/runtime/prelude-source.ts`, `extensions/codemode/` | [Codemode](packages/coding-agent/docs/codemode.md#show-several-results) |
| Release-independent `<docs>` path (`getStablePackageDir()`, `models.docs()`) and static `<host>` prompt section | `config.ts`, `core/system-prompt.ts`, `extensions/codemode/` | [Codemode](packages/coding-agent/docs/codemode.md#models) |
| Compact activity view (`/compact-view`, `/cv`, `"hybrid"`) and shared `SummaryMessageComponent` | `modes/interactive/{interactive-mode,components/activity}.ts` | [Settings](packages/coding-agent/docs/settings.md#compact-view) |
| Immutable fork installer/updater (`pi update --fork`, `--build-info`, `<selector>.lock`, catalog-loss guard) and in-app `[Unreleased]` fork changelog | `utils/{fork-update,fork-release-store,changelog}.ts`, `scripts/install-fork.mjs` | [Install and activate](#install-and-activate), [Quickstart](packages/coding-agent/docs/quickstart.md#fork-installation) |
| Termux support: cached `tsc` rebuilds, `$PREFIX/bin/bash` lookup, short socket paths, OSC 52 clipboard fallback | `scripts/install-fork.mjs`, `cli/restart-protocol.ts`, `utils/{clipboard,termux}.ts` | [Termux](packages/coding-agent/docs/termux.md) |
| Complete native working sessions (`--working-session`, strict `@earendil-works/chord/json` v1 snapshots, socket bridge, attested exit receipts) | `core/working-session.ts`, `cli/working-session-control.ts`, `packages/chord/src/json.ts` | [Working sessions](packages/coding-agent/docs/working-session.md) |
| Provider credential isolation, ephemeral auth fallback (`refresh: "always"`), `modelOverrides.*.hidden`, `classifierOverrides`, unavailability diagnostics, `preferLocalLoopback`, and `supportsPromptProgress` | `core/{model-runtime,model-config,provider-composer,model-unavailability,local-loopback-url,prompt-progress}.ts` | [Custom providers](packages/coding-agent/docs/custom-provider.md), [Models](packages/coding-agent/docs/models.md), [Models configuration](packages/coding-agent/docs/models-configuration.md) |
| Public `model-resolver` re-export, bundled `./sdk` entrypoint (`dist/bundle/index.js`), CLI fast-path launcher + lazy virtual modules, and `PI_EXTENSION_PERFORMANCE=1` warnings | `index.ts`, `cli-launcher.ts`, `core/extensions/{loader,virtual-modules,runner}.ts` | [SDK](packages/coding-agent/docs/sdk.md#bundled-entrypoint), [Extensions](packages/coding-agent/docs/extensions.md#opt-in-performance-warnings) |
| Provider & catalog additions: Cloudflare `/anthropic` & `/openai` parity + `gpt-6-luna` Decisions, OpenAI 12h cache/warming + Responses WebSocket mode, Anthropic `thinking.display: "omitted"` + `fallback` stream blocks, Z.AI GLM-5.3+ Responses + plan-limit non-retry, Google `google-decisions` / `google-interactions` / `google-ai-plan` / `google-images` (`Nano Banana`), Gemini 4 resilience/continuation/schema-bound stripping, and offline snapshot-backed `sources.snapshot.json.br` catalog builds | `packages/ai/src/api/`, `packages/ai/catalog/`, `core/{remote-catalog-provider,http-dispatcher}.ts` | [Providers](packages/coding-agent/docs/providers.md), [Models](packages/coding-agent/docs/models.md#describe-model-input-and-caching), [Models configuration](packages/coding-agent/docs/models-configuration.md#google-interactions) |
| TUI & MCP UX: wrapped OSC 8 path hyperlinks, `registerMarkdownRenderDecorator()`, source-aware fullscreen selection (`alignSourceText`), wheel/click fullscreen pickers, automatic slash-arg autocomplete, and awaitable `McpClient.close()` | `packages/tui/src/`, `packages/mcp/src/client.ts` | [Terminal setup](packages/coding-agent/docs/terminal-setup.md#copy-part-of-a-response), [Extensions](packages/coding-agent/docs/extensions.md#piregistermarkdownrenderdecoratorcreatedecorator) |
| Runtime provenance & stale-source detection (`pi.runtime` entry, `getStaleSources()`, `restartWhenStale`) | `core/{runtime-record,loaded-sources}.ts`, `extensions/restart/index.ts` | [Restart](packages/coding-agent/docs/restart.md#extension-code-that-changed-on-disk), [Session format](packages/coding-agent/docs/session-format.md#runtime-record-piruntime) |
| `tool_search` match quality & cache-preserving inline `codemode` declarations, `toolExposure` / `ToolDefinition.callers`, compact `<available_skills>` + `skillExposure`, break-only `inputLimits` + lossless WebP ingest, compressed `.html`/`.json`/`.jsonl` (`.gz`/`.zst`, `--max-size`) session exports, default `.git` exclusion in `grep`/`find`, and unlisted package reporting/removal | `extensions/tool-search/`, `core/{request-image-budget,session-export,skills,package-manager,tools/path-utils}.ts`, `utils/image-lossless.ts` | [CLI](packages/coding-agent/docs/cli.md#tool-search), [Settings](packages/coding-agent/docs/settings.md#tool-exposure), [Models configuration](packages/coding-agent/docs/models-configuration.md#input-limits), [Packages](packages/coding-agent/docs/packages.md#install-and-manage-packages) |

### Retained correctness deltas

Keep these active fixes until upstream ships equivalent behavior:

- **Session, lifecycle & tools:** 500 ms bounded ordinary quit turn settlement (`QUIT_TURN_SETTLE_MS` in `core/agent-session-runtime.ts`); prompt overlap queueing into active runs (`core/agent-session.ts`); extension abort signal visibility through pre-settlement; chronological active-branch interactive transcript with fullscreen progressive windowing and un-recreated orphaned tool calls (`modes/interactive/interactive-mode.ts`); wrapped 10-row fallback/unregistered tool cards and expanded/finished HTML export tool cards (`modes/interactive/components/tool-execution.ts`, `core/export-html/tool-renderer.ts`); persistent `-name` tool exclusions across late registration/reload and instruction-deferral mention tracking (`core/agent-session.ts`); structured `createAgentSession({ tools })` diagnostics for unloaded built-in extension tools (`core/sdk.ts`); working-session cycling-model pruning (`core/sdk.ts`); journal rewrite/rollback after failed/conflicting writes, fork legacy migration before header swap, atomic credential/settings writes, and HTML-export journal alias guard (`core/session-manager.ts`, `utils/atomic-file.ts`, `core/export-html/index.ts`); UTF-8/fuzzy-span edit preservation (`packages/durable/src/tools/edit-diff.ts`); piped stdin/`@file` separator normalization (`cli/initial-message.ts`); git footer race guard (`core/footer-data-provider.ts`); custom UI early-completion disposal and mount-time draft capture (`modes/interactive/interactive-mode.ts`).
- **Process, Env, Codemode, MCP, Chord & Durable:** macOS `SIGSTOP`-before-`SIGKILL` and post-exit second process-group kill (`core/tools/local-shell.ts`, `packages/durable/src/env/node.ts`, `packages/env/daemon/src/sys/unix.rs`); Env daemon `Gate::extend_grace()` timestamp ordering (`packages/env/daemon/src/output.rs`) and SSH `known_hosts` path serialization (`packages/env/src/ssh.ts`); `CodemodeSandbox` deleted-`cwd` worker-launch recovery and `__proto__`-safe store keys (`packages/codemode/src/runtime/{host,execution}.ts`); MCP close-during-init rejection and disconnect-error / shutdown transport guards (`packages/mcp/src/client.ts`, `extensions/mcp/runtime.ts`); Durable non-fatal oversized batch/input admission (`input_too_large`) and single watch-fallback poll timer (`packages/durable/src/`); Chord worker `stopping` state guard, `keyed-slot` commit-behind-load visibility, and version-stamped `chord.job-run.2` job results (`packages/chord/src/`); `apps/p2` socket close-handshake guard, startup failure/signal teardown, live-only TUI worker swap, terminal viewer pre-bind/reconnect cleanup, voice stop/startup barriers, page-lifetime chat outbox, and Radius backpressure pause (`apps/p2/`).
- **Providers, caching, compaction, schema & TUI:** `agentLoop` stream settlement on thrown setup errors (`packages/agent/src/agent-loop.ts`); compaction `systemMessage` + `toolUpdate` cache preservation, idle search-tool pruning on compaction/rollover, Claude `providerSummary` signed-thinking retention, and forked `cacheSessionId` reuse (`core/{agent-session,session-manager}.ts`, `packages/ai/src/utils/transcript.ts`); high-water-mark thinking/reasoning drop notices and ancestry-aware cache overlap stats (`core/cache-stats.ts`, `modes/interactive/interactive-mode.ts`); request-level `isProviderLimitError()` non-retry, fractional zero-delay clamp, Gemini retryable finish-reason / failed-Interactions classification, WHATWG trailing incomplete SSE frame discard, Mistral post-header deadline cleanup, and terminal response error/usage preservation (`packages/ai/src/utils/{provider-retry,retry}.ts`, `packages/ai/src/api/`); Anthropic case-insensitive header merge + `authorization: null` gateway pass-through + request-wide strict-tool budgeting (`20` tools / `16` unions), broad `compat.supportsTemperature` enforcement (`"effort-none"` on OpenAI Completions/Responses/Azure, Codex `temperature` omission, Claude Fable/Mythos/Opus 4.7+/Sonnet 5/Haiku 5.5 + gateway rules, Gemini 4/3.6+ default omission, Bedrock/Mistral/OpenRouter support, and Azure/Cloudflare `enableOpenAiNoneEffort`), Gemini 3+ `skip_thought_signature_validator` on unsigned tool calls, Gemini 4 Neon `["\nuser\n"]` stop sequence, confirmed-tier Gemini Flex/Priority & OpenAI Ultrafast/Codex Fast pricing (plus Codex `service_tier_not_allowed` fallback), Kimi K3 cache-write pricing, Radius finite-rate check, `!command` auth refresh on 401/403, linear scoped `ModelRuntime` refresh, OAuth callback cleanup, DNS root-dot `NO_PROXY`, and catalog source single connection retry (`packages/ai/`, `core/model-runtime.ts`); Pass-1 union optional-null dropping in `packages/schema/src/coerce.ts`; Biome WASM `package.json` manifest preloading (`scripts/biome-check.mjs`); TUI stop/start render-callback Reset, fullscreen drag/selection release over overlays, cell-size housekeeping priority, aborted autocomplete rejection handling, grapheme/mouse dialog input, Marked 18 Setext/entity/CJK guards, Highlight.js v10 aliases, and wrap trailing-style blank-row suppression (`packages/tui/src/`, `utils/syntax-highlight.ts`).

### Internal state ownership

Single-phase state machines replace overlapping flags across `callback-server.ts` (OAuth), `cli/launcher.ts` (worker attempts), `core/cache-warmer.ts` (cycles), `packages/tui/src/terminal.ts` (keyboard mode), `core/working-session.ts` (save reservation), `core/agent-session.ts` (background tool delivery), `modes/rpc/rpc-mode.ts` (RPC shutdown), `packages/tui/src/tui-alt-screen.ts` (active pointer gesture), provider stream block owners (`anthropic-messages.ts`, `bedrock-converse-stream.ts`, `openai-completions.ts`, `openai-codex-responses.ts`, `openai-responses-websocket.ts`), `packages/agent/src/agent-loop.ts` (turn boundary), `core/tools/output-accumulator.ts` (spill state), `utils/fork-release-store.ts` (`<selector>.lock`), `packages/chord/src/jobs/` (tagged run phases), and `apps/p2/` (`reconnect.ts`, `login/logins.ts`). Preserve single-owner tagged unions when merging upstream changes.

### Performance deltas

Measured workloads and reproduction commands live in [Performance reproduction](docs/performance.md) and [Transport compression](docs/compression.md):

- **Sessions & journals:** single-pass chunked journal line scanning, deduplicated `details.truncation.content` and referenced compaction prompts (`core/journal-entries.ts`), SHA-256 disk image blobs (`> 32 KiB`) with `{ images: "defer" }` lazy hydration (`core/journal-images.ts`), header-only `--session`/`--fork` prefix scans, scalar context-usage caching, incremental active-branch ancestry, and lazy empty-draft boundary previews (`core/{session-manager,agent-session}.ts`, `core/extensions/runner.ts`).
- **Transport, tools & runtime:** lossless gzip on `api.anthropic.com/v1/messages` and canonical-endpoint zstd on Codex SSE ([docs/compression.md](docs/compression.md)); single-pass tool-declaration normalization and span JSON repair (`packages/ai/src/utils/`); 1 MiB bounded Bash spill-write backpressure (`core/tools/local-shell.ts`, [measurement](docs/performance.md#bash-output-spill-2026-11-10)); skipped disk reads for acknowledged terminal `background_command` jobs; `lineFragments` SSE buffering (`packages/mcp/`); Durable revision binary search and SQLite stored-claim filtering; Rust Env daemon scratch length/frame reuse; V8 compile cache + 8 MiB worker nursery semi-space + split launcher/worker bundles (`cli/launcher.ts`, `scripts/build-coding-agent-bundle.mjs`); parallel workspace builds and batched npm/Nix tarballs (`scripts/{build,package-artifacts,pack-nix-packages}.mjs`).
- **TUI & images:** streamed long-token wrapping, unchanged-frame and unchanged-Markdown-block skips, unstyled `Box` row reuse, header-only image dimension parsing, `sharp` fast-path + `BoundedDiskCache` Photon fallback, `CHILD_LAYOUT` viewport-gated offscreen image encoding, and `<= 768 KiB` batched Kitty tmux DCS envelopes (`packages/tui/src/`, `utils/display-image-*.ts`).

## Conventions

- Implement fork features as builtin extensions in `packages/coding-agent/src/extensions/<name>/` first; patch core only when no public seam exists and record the delta above.
- Default to upstream architecture: when upstream covers an approved outcome, delete the redundant fork path.
- Direct registry and workspace dependencies are pinned to exact versions (`npm run check:pinned-deps`); `.npmrc` sets `save-exact=true`, `min-release-age=2`, and `min-release-age-exclude[]=@earendil-works/*`.
- Whenever fork changes merge to `main`, update [`skills/pi-development/SKILL.md`](https://github.com/fitchmultz/pi-agent-skills/blob/main/skills/pi-development/SKILL.md) in `fitchmultz/pi-agent-skills` (`metadata.fork-source` and affected `references/`).

## Remotes and history

- Verify remotes with `git remote -v`: `origin` is `fitchmultz/pi`; `upstream` is `earendil-works/pi` (fetch-only).
- Merge upstream into isolated branches off `origin/main`; never rebase or force-push fork history.

## Updating from upstream

```sh
git fetch origin
git -c fetch.pruneTags=false fetch upstream --tags
wt switch --create sync/upstream-<tag> --base origin/main --no-cd
cd ~/Projects/worktrees/pi-fork/sync-upstream-<tag>
git merge <tag>                  # preserve active fork deltas above; retire newly upstreamed paths
npm ci --ignore-scripts
npm run hydrate:model-data
npm run check
./test.sh                        # or focused `./test.sh -- <command>` for small catch-ups
```

Open a PR to `fitchmultz/pi`, pass CI (`scripts/ci-scope.mjs` gates macOS restart/background jobs), merge, fast-forward canonical `main`, roll out per [Install and activate](#install-and-activate), and remove the clean worktree.

## Install and activate

For guidance-only changes, fast-forward canonical checkouts without rebuilding or restarting unchanged runtime code. When runtime code or bundled assets change, stage and activate an immutable release under `~/.local/share/pi-fork/releases/` (selector symlink default `~/.local/share/npm-global/lib/node_modules/@earendil-works/pi-coding-agent`, guarded by `<selector>.lock`):

```sh
npm ci --ignore-scripts
npm run hydrate:model-data
node scripts/install-fork.mjs --stage                 # archive + install-lock + SDK/CLI/tmux restart smoke
node scripts/install-fork.mjs --activate <identity>   # keeps previous target at <selector>.previous
node scripts/install-fork.mjs --rollback <identity>   # recovery bypasses catalog-removal refusal
node scripts/install-fork.mjs --prune --keep 5
```

- **Catalog safety:** `--activate` compares frozen `<commit>-<catalog sha256>-node<ver>-<platform>-<arch>` model IDs against the current release and refuses silent model removals unless `--accept-model-removals` is passed; `pi update` / `pi update --fork` fetches `fitchmultz/pi` `main`, logs routine removals, activates, and prunes to 5 releases while respecting open `fork-release.json` `lsof`/`ps` liveness. See [Fork installation](packages/coding-agent/docs/quickstart.md#fork-installation) and [npm replacement recovery](packages/coding-agent/docs/quickstart.md#restore-the-fork-after-an-npm-replacement).
- **Session cutover:** with `restartWhenStale: true`, idle unpinned managed sessions auto-restart after 30 quiet seconds; never kill or manually restart busy sessions. Launcher edits require a full CLI relaunch; `--runtime <dir>` pins a session until relaunch or another `--runtime` ([restart.md](packages/coding-agent/docs/restart.md)).

## Testing

- `npm run check` runs read-only Biome (native + Termux WASM parity + GritQL plugins), pinned/runtime dep checks, relative `.ts` import checks, entry-graph budgets, install-lock verification, TypeScript (`tsc --noEmit`), and browser smoke. `npm run test:scripts` runs repository script/policy contract suites.
- `./test.sh` (`npm test`) runs offline package suites in an isolated HOME (`/tmp` socket-safe root on macOS); pass `./test.sh -- <command>` for focused runs.
- `packages/env` daemon suites require `npm run build:daemon --workspace packages/env`; standalone Bun binary regressions (`compiled-extension-packages.test.ts`) run when `PI_TEST_COMPILED_CLI=/path/to/pi` is set (`--compile-autoload-package-json --no-compile-autoload-bunfig --no-compile-autoload-dotenv`).
