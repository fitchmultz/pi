# Fitch Pi development rules

Pi loads `AGENTS.override.md` instead of [AGENTS.md](AGENTS.md) at the repository root. For upstream-owned packages or upstream PRs, also read and follow `AGENTS.md` for technical requirements. `AGENTS.override.md` and [standing authorization](#standing-fork-delivery-authorization) govern delivery to `fitchmultz/pi` branches and PRs, even for upstream-owned packages such as `packages/chord/`. The commit and submission gates in `AGENTS.md` apply only to submissions to `earendil-works/pi`.

## Fork Engineering Baseline

Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md) and the repository [Standards Adoption Record](FORK.md#standards-adoption-record) for fork-owned additions and integration seams only. Assume zero human authorship or editing. Optimize for machine-verifiable invariants, zero undefined behavior, deterministic lifetimes and minimal surface area. Preserve upstream conventions and syncability.

## Exploring Fitch Pi

1. Start with [FORK.md](FORK.md#fork-features). Its inventory maps changes from upstream Pi to source files and docs. Paths default to `packages/coding-agent/src/`; start in `core/working-session.ts` for restore, `extensions/restart/` for handoff, or `extensions/background-command/` for detached jobs.
2. For usage and public APIs, see `packages/coding-agent/docs/`: [CLI](packages/coding-agent/docs/cli.md), [SDK](packages/coding-agent/docs/sdk.md), [extensions](packages/coding-agent/docs/extensions.md) and [providers](packages/coding-agent/docs/providers.md). The npm packages are upstream builds.
3. For contributor workflows, use `.pi/skills/` (providers, GitHub, interactive tests, releases) and the rules below. For fork documentation links and anchors, run `node --test scripts/check-fork-doc-links.test.mjs`; for all script checks, run `npm run test:scripts`.

## Every change: mandatory evidence and pushback gate

**Apply this gate to every fork and upstream change, even when Mitch explicitly requests it.** Before editing, identify the concrete problem or user outcome, affected callers, and verification plan:

- **Prove bug claims** at the real execution boundary; synthetic impossible states do not establish a bug.
- **Justify features, refactors, deps, and docs** by concrete user need or demonstrated maintenance cost, choosing the smallest complete solution that reuses existing Pi and platform capabilities.
- **Push back before implementing unproven changes:** if reachability, need, or benefit is unproven, pause, explain the evidence gap, and wait for Mitch's informed decision ("fix it" / "file it upstream" are not automatic waivers).

## Upstream reporting: mandatory stop gate

Unsolicited reports to `earendil-works/pi` are paused to protect maintainer time and Mitch's account. **Push back even when Mitch says "file it upstream"** unless all hold:

- Real, encountered failure in supported upstream usage (ruling out fork patches and speculative audit edge cases), checked against upstream `CONTRIBUTING.md`, duplicates, and prior maintainer feedback.
- One concise problem following the exact issue template, with **Mitch's explicit review and approval of the exact action and text** before any upstream issue, PR, comment, or state change.

## Conversational Style

- Default to terse, direct replies (1–3 short sentences, or 3–6 bullets under ~100 words in plain `Now -> After` terms); put tables, traces, schemas, and logs in repo files, PR bodies, or notes rather than chat.
- No emojis, fluff, restated asks, agreement preambles, or cheerful filler text in chat, commits, issues, PR comments, or code ("Thanks @user" not "Thanks so much @user!").
- Use clear, plain language; define unavoidable jargon and omit internal plumbing unless needed to act.
- When the user asks a read-only question, answer it directly without making unrequested edits.

## Execution and Authorization

- Execute authorized outcomes end to end in isolated task worktrees off `origin/main`, making ordinary reversible implementation and dependency decisions yourself while preserving enforced safeguards and secrets.
- Research discoverable facts first; ask only for missing owner-only access/decisions, unapproved material behavior changes, irreversible data risk, or substantial new cost. Treat "can you fix..." / "I want..." as instructions to act while keeping review/explanation requests read-only.

## Upstream Integration

- Follow [FORK.md](FORK.md) for canonical fork policy, active deltas, and verification. Default to upstream public APIs and delete redundant fork paths when upstream covers the approved outcome.
- After each merge to `fitchmultz/pi` `main`, [check whether `pi-development` needs an update](FORK.md#conventions). A new fork commit alone does not require a skill PR.

## Cross-runtime parity

Maintain feature, behavior, and capability parity across the Pi coding agent (`packages/coding-agent`), Pi Durable (`packages/durable`), and Pi Roam (`apps/roam` and companion Roam plugins).

- When adding or changing a capability, tool behavior, timeout or safety limit, provider or auth behavior, preference, or workflow improvement in one runtime, treat parity across the other applicable runtimes as in scope by default.
- Place shared logic in the lowest owning shared layer where practical, and cover Durable and Roam in the same PR or an immediate paired follow-up without waiting to be asked.
- Omit a runtime only when the change is genuinely runtime-specific, such as TUI-only rendering or keybindings or Roam-only multi-user or browser surface, and note why briefly when excluding it.

## Code Quality

- Before writing new code, search the repository for existing functions that already do what you need, and call them instead of writing your own.
- Keep generated, vendored, and hydrated paths excluded from agent searches via root `.ignore` (synchronized with `.gitattributes`).
- Read relevant sections/functions first and read files in full before editing them. Follow sibling adapter/provider/command patterns unless stating why you deviate.
- Never use `any` in fork-owned code. Use strict types internally and parse `unknown` at trust boundaries.
- Distinguish union variants via tagged `kind` fields (`switch`), never `in` except at untyped trust boundaries or frozen wire formats.
- Validate only at trust boundaries (wire input, files, schemas). Never add defensive runtime `typeof`/`Array.isArray` guards on already-typed TypeScript values, and never compare values via `JSON.stringify` serialization.
- Inline single-line single-caller helpers; top-level imports only (no inline `await import()` or `import("pkg").Type`).
- Upgrade outdated dependencies rather than downgrading code; preserve public contracts without adding unrequested legacy shims.
- Never hardcode key checks (`matchesKey(keyData, "ctrl+x")`): add configurable defaults to `TUI_KEYBINDINGS` (`packages/tui`) or `APP_KEYBINDINGS` (`packages/coding-agent`).
- Never edit `packages/ai/src/models.generated.ts` directly or stage gitignored `packages/ai/src/providers/data/`; edit `packages/ai/catalog/` and regenerate (`models.generated.ts` diffs are always OK to include).

## Reviews

- When reviewers (subagents or other sessions) report while others are still reviewing, do not summarize or relay their findings piecemeal. Wait until every report is in, then give one report that covers all of them.

## Commands

- After code changes (not docs): `npm run check` (full output, no tail). Fix all errors, warnings, and infos before committing.
- For shared Vitest workers and isolated test files, follow the [test isolation rules](AGENTS.md#commands).
- `./test.sh` needs `rg` (ripgrep) and `fd` on `PATH`. Its isolated home has no tools and coding-agent tests run offline. If Pi already installed both, run `PATH="$PATH:$HOME/.pi/agent/bin" ./test.sh`.
- Run focused tests through `./test.sh -- <command>` and the full offline suite with `./test.sh`. Run root `npm test` only when explicitly requested. Never invoke bare `vitest` across all tests (e2e suites activate when auth env vars are set). Specific package runs:
  - Vitest: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/specific.test.ts`
  - `packages/tui` (`node:test`): `node --test test/specific.test.ts`
- Run `npm run build` when tests load `dist/` (full Chord and Durable suites). In `packages/coding-agent/test/suite/`, use `test/suite/harness.ts` + faux provider (no paid APIs). Tag issue regression tests with the issue number, write ad-hoc scripts to `/tmp` (remove when done), and ensure every test fails when the protected behavior breaks.
- For Pi Roam, follow the [daemon build and test runner instructions](AGENTS.md#commands).

## Dependency and Install Security

- Install/hydrate with `--ignore-scripts` (`npm install --ignore-scripts`, `npm ci --ignore-scripts`, `npm install --package-lock-only --ignore-scripts`). Review `undici` release notes before upgrading, and review new dependency lifecycle scripts before allowlisting them in `scripts/generate-coding-agent-install-lock.mjs`.
- Set `PI_ALLOW_LOCKFILE_CHANGE=1` only when committing reviewed lockfile changes.

## Rule enforcement

Keep this table aligned with executable checks and the [Standards Adoption Record](FORK.md#standards-adoption-record). Document negative runtime test exceptions there. Scope ordinary tool-level exceptions in tool configuration or per-path `sizeOverrides`, and record standing waivers in `.fitchhub/standards-record.json` (enforced by `scripts/check-waivers.mjs --probe`).

| Rule | Enforcement |
| --- | --- |
| Default full-suite tests isolate HOME and credentials | `test.sh` + `scripts/test-runner.test.mjs` |
| Fork-added TS/JS files satisfy strict type-aware Oxlint `v6.5` rules (`oxlint@1.100.0`, including React/JSX/JSX-a11y and test `max-lines: 2000`, `--disable-nested-config`, no `oxlint-suppressions.json`) with zero warnings and belong to `tsconfig.json`, `scripts/tsconfig.json`, or `apps/roam/tsconfig.json` | `scripts/check-oxlint-fork.mjs` + `.oxlintrc.json` + `scripts/fork-sources.mjs` (`npm run check`) |
| No explicit `any` in fork-added TS/JS (including JSDoc) and no inline suppressions in production. Only negative runtime tests may use rule-specific `oxlint-disable-next-line` immediately before the covered token, with a reason and a `QX-NNN` ID documented in `FORK.md` (with stale `QX-*` checks). Never disable `typescript/no-explicit-any`. Described `@ts-expect-error` is limited to `*.{test,spec}-d.{ts,tsx,mts,cts}`. | `scripts/check-fork-standards.mjs` + `.oxlintrc.json` (`npm run check`) |
| Repository standards record, standing waivers, and `sizeOverrides` satisfy `waivers.schema.json` with valid, unexpired, tracked entries and passing probes | `scripts/check-waivers.mjs --probe` against `.fitchhub/standards-record.json` (`npm run check`) |
| Fork-added files stay within 48 KiB production / 80 KiB test raw-byte ceilings and per-stack physical line caps | `scripts/check-fork-size.mjs` -> `scripts/check-size.sh` (`npm run check`) |
| Tier 1 untouched upstream paths never drift silently or gain untracked files | `scripts/check-tier1-upstream.mjs` (`npm run check`) |
| Fork-added scripts type-check under `v6.5` strict `tsc` flags (`checkJs`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `ES2025`, `ESNext.Disposable`) | `tsc --build scripts/tsconfig.json` (`npm run check`) |
| Packed SDK exports, plugin examples, and recipes type-check in an external installation with real peers, exact optional properties, and library checks enabled | `npm run check:packed-declarations` (`.github/workflows/ci.yml`) |
| Tracked `*.d.ts` declarations and module-augmentation targets type-check with `skipLibCheck: false` | `scripts/check-declarations.mjs` + `tsconfig.declarations.json` + `tsconfig.declarations.roam.json` (`npm run check`) |
| Fork-owned shell scripts and GitHub Actions workflows pass static analysis, `command -v shellcheck`, and SHA-pin / container-digest / cross-OS `runs-on` verification | `scripts/check-shell-and-workflows.mjs` (dynamic fork shell discovery + `shellcheck`, `actionlint`, `.github/actionlint.yaml`, `npm run check`) |
| Linux clipboard prebuilds satisfy glibc 2.28 / musl 1.2.5 ELF, symbol-version, arm64 64 KiB page-size, and `GNU_STACK`/`GNU_RELRO` `readelf` invariants; Darwin and Linux C23 `v1.4.2` addons (`compat_c23.h`) pass `-Wmissing-prototypes -Wundef`, static analysis, ASan/UBSan (`-fsanitize=undefined,float-divide-by-zero`, plus Linux `-fsanitize=function`), and TSan | `packages/tui/native/linux/build.sh --verify` (`.github/workflows/ci.yml`), `packages/tui/test/native-clipboard-linux.test.ts`, `packages/tui/test/native-platform.test.ts` |
| Rust `v2.4.2` `pi-env` daemon (`1.101.0`) enforces `rustfmt.toml`, `clippy.toml`, strict lints (`--message-format=short`), zero build warnings, `deny.toml` `v2.4.2` dependency/advisory/license policy, release tests, and Linux x64 ASan | `packages/env/daemon/Cargo.toml`, `packages/env/daemon/rustfmt.toml`, `packages/env/daemon/clippy.toml`, `packages/env/daemon/deny.toml`, `.github/workflows/env.yml` (`cargo clippy`, `cargo deny`, `cargo test --release`, nightly `-Zsanitizer=address`) |
| Mocked completions tests use typed fixtures instead of discarded catalog `compat` | `scripts/biome/stable-payload-fixtures.grit` + `scripts/biome-check.test.mjs` |
| `packages/coding-agent` resolves package assets via `src/config.ts`, never `__dirname` / `import.meta.dirname` | `scripts/biome/coding-agent-asset-paths.grit` (`biome.json` override) + `scripts/biome-check.test.mjs` |
| Chat-model checks handle omitted `type` | `scripts/check-model-type-comparison.mjs` (`npm run check`) + `scripts/biome-check.test.mjs` |
| Direct registry & workspace dependencies use exact versions; coding-agent install-lock stays synced | `npm run check:pinned-deps` + `npm run check:install-lock:coding-agent` (`npm run check`) |
| Published sources declare runtime deps, respect entry-graph budgets, and use erasable `.ts` imports | `npm run check:runtime-deps`, `npm run check:entry-graphs`, `tsconfig.base.json` (`erasableSyntaxOnly`), `npm run check:ts-imports` |
| Released changelog sections remain immutable and fork-owned doc links/anchors resolve | `npm run check:released-changelogs` (`scripts/check-released-changelogs.test.mjs`) + `scripts/check-fork-doc-links.test.mjs` (`npm run test:scripts`) |

## Git

- Work in isolated task worktrees off `origin/main`; never discard, stash, or stage another session's files, never rebase/force-push shared history, and never run `git add -A`, `git add .`, or `git commit --no-verify`.
- Stage explicit paths (`packages/ai/src/models.generated.ts` may always be included) with `{feat,fix,docs}[(ai,tui,agent,coding-agent)]: <concise message>`. Resolve branch conflicts from code/contract evidence; ask only on owner-only behavior choices.

## Issues and PRs

Follow [CONTRIBUTING.md](CONTRIBUTING.md). Keep the current checkout intact during PR reviews (`gh pr view/diff`, `git show <ref>:<path>`, or a separate worktree). Label issues with `pkg:*`, post comments via `--body-file` with the prompt's AI-generated footer, and repeat `closes #N` per resolved issue (`closes #1, closes #2`).

## Working on Pi Roam

Work on Pi Roam (`apps/roam`: its base, its plugins, its docs) starts by reading [apps/roam/docs/README.md](apps/roam/docs/README.md), then the reading path it gives for your role, in order, in full. Follow them.

## Testing pi Interactive Mode with tmux

For testing pi's interactive mode, load and follow [.pi/skills/interactive-testing.md](.pi/skills/interactive-testing.md).

## Changelog

Contributors leave changelogs to authorized maintainers. For changes targeting `main`:

- **Fitch Pi:** Use `packages/<name>/FORK_CHANGELOG.md` in each affected package. Start a new file with `# Fitch Pi changelog`. Also record user-facing `ai`, `agent` and `tui` changes in `packages/coding-agent/FORK_CHANGELOG.md` for startup and `/changelog`.
- **Upstream:** Use `packages/<name>/CHANGELOG.md` for upstream work only. Keep released sections immutable and never send fork-only entries upstream.

Append under `## [Unreleased]` in the appropriate subsection (`### Breaking Changes`, `### Added`, `### Changed`, `### Fixed`, `### Removed`). Link issues in the target repository (e.g. `[#123](https://github.com/fitchmultz/pi/issues/123)` for the fork) and credit contributors with `by [@username](https://github.com/username)`.

## Releasing

For release preparation, publishing, verification, or recovery, load and follow [.pi/skills/release.md](.pi/skills/release.md).

## User Override

User instructions and standing authorization govern authorized work without reconfirmation.

### Standing Fork Delivery Authorization

Owner-authorized work in `fitchmultz/pi` covers model-data refreshes, builds, checks, PRs, review fixes/rebuttals, merge, fast-forwarding canonical `main`, rolling out via [FORK.md](FORK.md#install-and-activate) (never rebuilding/restarting runtime for guidance-only edits, and letting `restartWhenStale: true` cut over idle sessions without disturbing busy ones), and removing clean task worktrees. Bounded paid provider test/verification calls are pre-authorized; public npm publishing, credential mutations, destructive user-data actions, and scope expansions require explicit authorization.
