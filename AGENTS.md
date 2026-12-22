# Development Rules

## Exploring Fitch Pi

1. Start with [FORK.md](FORK.md#fork-features). Its inventory maps changes from upstream Pi to source files and docs. Paths default to `packages/coding-agent/src/`; start in `core/working-session.ts` for restore, `extensions/restart/` for handoff, or `extensions/background-command/` for detached jobs.
2. For usage and public APIs, see `packages/coding-agent/docs/`: [CLI](packages/coding-agent/docs/cli.md), [SDK](packages/coding-agent/docs/sdk.md), [extensions](packages/coding-agent/docs/extensions.md) and [providers](packages/coding-agent/docs/providers.md). The npm packages are upstream builds.
3. For contributor workflows, use `.pi/skills/` (providers, GitHub, interactive tests, p2 UI, releases) and the rules below. For fork documentation links and anchors, run `node --test scripts/check-fork-doc-links.test.mjs`; for all script checks, run `npm run test:scripts`.

## Every change — mandatory evidence and pushback gate

**Apply this gate to every fork and upstream change, even when Mitch explicitly requests it.** Before editing, identify the concrete problem or user outcome, affected callers, and verification plan:

- **Prove bug claims** at the real execution boundary; synthetic impossible states do not establish a bug.
- **Justify features, refactors, deps, and docs** by concrete user need or demonstrated maintenance cost, choosing the smallest complete solution that reuses existing Pi and platform capabilities.
- **Push back before implementing unproven changes:** if reachability, need, or benefit is unproven, pause, explain the evidence gap, and wait for Mitch's informed decision ("fix it" / "file it upstream" are not automatic waivers).

## Upstream reporting — mandatory stop gate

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
- After merging changes to `fitchmultz/pi` `main`, update [`skills/pi-development/SKILL.md`](https://github.com/fitchmultz/pi-agent-skills/blob/main/skills/pi-development/SKILL.md) in `fitchmultz/pi-agent-skills` (`metadata.fork-source` and affected `references/`).

## Code Quality

- Read relevant sections/functions first and read files in full before editing them. Follow sibling adapter/provider/command patterns unless stating why you deviate.
- No `any` unless unavoidable. Distinguish union variants via tagged `kind` fields (`switch`), never `in` except at untyped trust boundaries or frozen wire formats.
- Validate only at trust boundaries (wire input, files, schemas)—never add defensive runtime `typeof`/`Array.isArray` guards on already-typed TypeScript values, and never compare values via `JSON.stringify` serialization.
- Inline single-line single-caller helpers; top-level imports only (no inline `await import()` or `import("pkg").Type`).
- Upgrade outdated dependencies rather than downgrading code; preserve public contracts without adding unrequested legacy shims.
- Never hardcode key checks (`matchesKey(keyData, "ctrl+x")`): add configurable defaults to `TUI_KEYBINDINGS` (`packages/tui`) or `APP_KEYBINDINGS` (`packages/coding-agent`).
- Never edit `packages/ai/src/models.generated.ts` directly or stage gitignored `packages/ai/src/providers/data/`; edit `packages/ai/catalog/` and regenerate (`models.generated.ts` diffs are always OK to include).

## Chord v2 Code Style

Binding for Chord v2 (`packages/chord/src/`) and its tests, when writing and when reviewing. The model is pi-durable's source.

- Files: one concept per file, named after it; no one-helper files, no grab-bag files. First line: a comment saying what the file is for. Order: imports, exported types, then the public entry point first and its helpers below it in the order they are used; constants right above their first user. A blank line between top-level declarations. Split files by concept, never by size: one concept may take a long file (up to about 1,000 lines is fine); a second concept in a file is the reason to split.
- Functions: every export has a one-line doc comment saying what it does or guarantees. Inline comments explain a non-obvious why (cost, race, decided rule), never what the next line does. Short functions with one job (about 40 lines needs a reason; one `switch` over a tagged union is fine). No boolean flag parameters that switch behaviour: two functions or a tagged value. Never write the same lines twice. Context last: required args, then `context`/`ctx` (always required, as in Durable; optional only on error-reporting paths), then optional args.
- Types and checks: tagged unions for every state and result. Casts only where TypeScript cannot express a decided invariant, each with a short why. Every remaining runtime check names the trust boundary it serves (wire input, schema-checked params and arguments, declaration policy the types cannot express). Same-host values are plain data, immutable by convention: never copied, frozen or walked to enforce it; freeze only Chord-owned metadata when a decision says so. No defensive code against broken adapters, callers or our own modules.
- Cost and memory: no hot-path work a decision did not ask for (walks, copies, compilations, per-call allocations). The function doing counted work counts it through its context; call sites never count for others. Caches are `WeakMap`s keyed by their owner, each with a GC test; no module-level strong caches.
- Names and API: the design's vocabulary (`params`, `binding`, `principal key`), no invented synonyms; decided `ChordError` codes and reasons. Export only what a later layer or app needs. No dev or test modes, no unrequested options.
- Tests: one test file per source file, one `describe` per mechanism, the layer spec's test list case by case (except when one file would be its suite's slowest, holding up the whole run: then its `describe` blocks, or the slow cases of one under the same describe title, may be split into sibling `<source>-<topic>.test.ts` files, the same cases and names, shared helpers in the existing support files); cost guards through the in-memory telemetry adapter; GC tests for every cache and binding. Every slice also adds one or more runnable examples in `packages/chord/test/examples/NN-topic.ts`, one topic each, numbered across slices, written as references for Chord's users (Durable's `test/examples/` format: header with what it shows and how to run it, commented steps, printed results).
- Slices: Chord v2 is built in vertical slices (`packages/chord/docs/slices.md`). Implementers and reviewers read the slice spec, the feature map in `slices.md` and the whole of `packages/chord/docs/design.md` in full, and check the work against all three; slice specs cite design sections for orientation, not as a reading limit.
- Deferred work: anything left to a later slice goes into the section "Carry-over" of `packages/chord/docs/slices.md` under that slice, in the same change; a slice's spec and build include every entry of its section.
- Before reporting: re-read every changed file top to bottom as a stranger would; each file must be understandable without jumping around. Then `npm run check` and the layer's tests.

## Reviews

- When reviewers (subagents or other sessions) report while others are still reviewing, do not summarize or relay their findings piecemeal. Wait until every report is in, then give one report that covers all of them.

## Commands

- After code changes (not docs): `npm run check` (full output, no tail). Fix all errors, warnings, and infos before committing.
- Shared test workers (coding-agent, Chord, Durable): their test files share worker processes (`isolate: false`), so a module is loaded once per worker, not once per file. A test file leaves nothing behind for the files after it: use `vi.stubEnv`, `vi.stubGlobal` and `vi.spyOn` (undone after each test), never assign `process.env` directly; don't count calls on a module object other files also use (`vi.spyOn(lockfile, "lock")` then `toHaveBeenCalledTimes`): filter the calls by your own arguments. `vitest.shared-setup.ts` puts back the environment, working directory and real timers after each file. A support module (a module test files import) is evaluated once per worker, so a top-level `afterEach`/`afterAll` in it attaches to the first file that imports it only: register its hooks with `vitest.support-hooks.ts` (`afterEachTest`, `afterEachFile`, `beforeEachFile`) instead. A patch of a shared class's method must end with its test or suite (Chord: `patchMethod` and `instancesOf` in `test/support.ts`). Chord closes the hosts a file left open after it (`test/file-hosts-setup.ts`); a call a test leaves pending gets a handler (`.catch(() => {})`), else its rejection at that close fails the run.
- Isolated test files: a file runs in a fresh module graph (the package's `*-isolated` project) when it calls `vi.mock`/`vi.doMock` (found automatically, `vitest.base.ts` `isolatedTestFiles`) or needs module state no other file touched (a module-level cache, counter or registry seeded on first use): mark it with a line `// vitest: isolated (<why>)` after its head comment. Prefer making the test independent of module state; mark it only when that isn't possible. A test that passes alone but fails in the full run is almost always a leak from an earlier file in the same worker, or a dependency on fresh module state.
- `./test.sh` needs `rg` (ripgrep) and `fd` on `PATH`. Its isolated home has no tools and coding-agent tests run offline. If Pi already installed both, run `PATH="$PATH:$HOME/.pi/agent/bin" ./test.sh`.
- Run focused tests through `./test.sh -- <command>` (or `./test.sh` / `npm test` for the full offline suite); never invoke bare `vitest` across all tests (e2e suites activate when auth env vars are set). Specific package runs:
  - Vitest: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/specific.test.ts`
  - `packages/tui` (`node:test`): `node --test test/specific.test.ts`
- `apps/p2` is checked separately: `cd apps/p2 && npm run check` and `npm test` (Node 26 for TUI, `CHROMIUM_BIN` for browser, `--use-mock-keychain` on macOS). Build the `pi-env` daemon (`npm --prefix packages/env run build:daemon`) before running `p2` or its `@` file completion tests, and after changes to `packages/env/daemon`.
- Run `npm run build` when tests load `dist/` (full Chord and Durable suites). In `packages/coding-agent/test/suite/`, use `test/suite/harness.ts` + faux provider (no paid APIs). Tag issue regression tests with the issue number, write ad-hoc scripts to `/tmp` (remove when done), and ensure every test fails when the protected behavior breaks.
- Pi Roam's test files (`apps/roam`, stand-ins included) run only through its runner: `cd apps/roam && npm test -- <files>` (`--name <pattern>` for some cases, `--node-arg <arg>` for a Node argument such as a loader hook), never `node --test <file>` and never with your own `TMPDIR`. The runner gives every run a temporary folder of its own; in a system temporary folder with many entries every plugin build a test makes takes seconds instead of milliseconds, since esbuild lists each ancestor folder in full (`apps/roam/docs/testing.md`, "Running the suite").

## Dependency and Install Security

- Install/hydrate with `--ignore-scripts` (`npm install --ignore-scripts`, `npm ci --ignore-scripts`, `npm install --package-lock-only --ignore-scripts`). Review `undici` release notes before upgrading, and review new dependency lifecycle scripts before allowlisting them in `scripts/generate-coding-agent-install-lock.mjs`.
- Set `PI_ALLOW_LOCKFILE_CHANGE=1` only when committing reviewed lockfile changes.

## Rule enforcement

Keep this table aligned with executable checks. Exceptions require an inline comment with reason, expiry date, and named human approval.

| Rule | Enforcement |
| --- | --- |
| Default full-suite tests isolate HOME and credentials | `test.sh` + `scripts/test-runner.test.mjs` |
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

## Writing p2 plugin code

Before writing or reviewing plugin code in `apps/p2` (server and worker facets, contracts, stores), read [apps/p2/docs/plugin-practices.md](apps/p2/docs/plugin-practices.md) in full and follow it.

## Working on Pi Roam

Work on Pi Roam (`apps/roam`: its base, its plugins, its docs) starts by reading [apps/roam/docs/README.md](apps/roam/docs/README.md), then the reading path it gives for your role, in order, in full. Follow them.

## Building p2's web UI

For building or changing p2's web UI (`apps/p2`), load and follow [.pi/skills/p2-ui.md](.pi/skills/p2-ui.md).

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
