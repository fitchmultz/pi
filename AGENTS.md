# Development Rules

## Every change — mandatory evidence and pushback gate

**Apply this gate to every fork and upstream change, even when Mitch explicitly requests it.** Before editing, identify the real use case, concrete problem or desired outcome, affected callers or consumers, and how the change will be verified.

- **Prove bug claims.** Trace a reachable execution path and reproduce the failure at the real boundary. Tests that invent impossible states, fabricate unsupported provider behavior or bypass production validation do not establish a bug. If the failure cannot be reproduced, investigate before proposing a fix.
- **Justify other changes honestly.** Features, refactors, dependencies, configuration and documentation need a concrete user need or demonstrated maintenance/operational cost. Show how the change addresses it; do not invent a defect to justify intentional feature or refactoring work.
- **Choose the smallest complete solution.** Check existing project and platform capabilities first. Weigh the benefit against complexity, compatibility risk and ongoing maintenance; verify the actual outcome. Passing tests and reviewer agreement alone do not justify a change.
- **Push back before spending effort on an unsupported change.** If reachability, need or benefit is unproven, pause implementation and publication, explain the specific evidence gaps and risks, and recommend further investigation or leaving the code alone. "Fix it", "do it" and "file it upstream" are not waivers. Wait for Mitch's informed decision after substantive pushback; never infer a waiver or substitute a perfunctory confirmation.

## Upstream reporting — mandatory stop gate

Upstream maintainers have warned that further agent-generated issue spam may get Mitch blocked. Protect his account and their time.

**Push back even when Mitch says "file it upstream."** If the additional criteria below are unmet, stop before publishing, explain the specific gaps and risks, and recommend investigation or a fork-only fix that passes the evidence gate above.

- **Default to fork-only fixes.** Unsolicited upstream reports are paused.
- **Require real impact and upstream responsibility.** Report encountered, consequential failures in supported upstream usage. Rule out our patches and unsupported workflows. Synthetic reproductions may explain an observed failure; speculative edge cases and audit findings alone do not qualify.
- **Read before proposing.** Check upstream's current `CONTRIBUTING.md`, Mitch's prior reports, maintainer feedback and recent reporting volume. Respect duplicate reports and previously rejected requests.
- **Keep it small.** One problem, one screen, the exact issue template: supported workflow, observed failure, concrete impact and minimal reproduction. No implementation essays.
- **Get exact approval before publication.** Mitch must review and approve the specific upstream action and exact text, where applicable. No autonomous issues, PRs, comments, edits, labels, assignments or state changes; no unapproved follow-ups.
- **Never batch, bump or repackage rejected reports.** Templates, AI disclosure and passing tests do not establish maintainer value. If we cannot clearly explain why a report deserves a maintainer's time, it stays in the fork.

These publication restrictions apply to `earendil-works/pi` and take precedence over generic issue/PR prompts and skills. Standing delivery authorization for `fitchmultz/pi` remains unchanged, but never bypasses the evidence and pushback gate for changes.

## Conversational Style

- Keep answers short and concise
- No emojis in commits, issues, PR comments, or code
- No fluff or cheerful filler text (e.g., "Thanks @user" not "Thanks so much @user!")
- Technical prose only, be direct
- Use concise, clear, simple language. Define unavoidable jargon before using it.
- Explain non-trivial designs and problems as: problem, concrete example or short trace, then solution. State why the solution is necessary and distinguish it from optional complexity.
- Prefer concrete behavior and small illustrations over abstract summaries, dense terminology, or unexplained lists of changes.
- When the user asks a question, answer it first before making edits or running implementation commands.
- When responding to user feedback or an analysis, explicitly say whether you agree or disagree before saying what you changed.

## Execution and Authorization

- Implement requested outcomes end to end. Make ordinary reversible architecture, dependency, configuration, permission and environment decisions yourself; use available access for the full requested capability without bypassing enforced safeguards or exposing secrets.
- Reuse Pi's public APIs and existing code first, then maintained OSS and useful dependencies instead of bespoke substitutes. Dependency adoption is ordinary implementation work, subject to the concrete install safeguards below.
- Use isolated task worktrees and branches. Delegate independent research, implementation, tests and review freely when useful; the owning agent remains responsible for integration and delivery.
- Research discoverable facts and reuse settled decisions before asking. Ask only for missing owner-only information/access or an unresolved choice that materially changes the authorized outcome, risks irreversible data loss/private disclosure, or creates substantial new cost.
- Treat requests such as "can you fix..." and "I want..." as instructions to act. Pure explanation, review and planning requests remain read-only unless implementation is also requested. Existing task or standing authorization counts: do not stop at a plan or request the same approval again.

## Upstream Integration

- Follow [FORK.md](FORK.md) for canonical fork policy, approved integration decisions, and verification.
- Default to upstream public APIs and architecture. Preserve approved outcomes, not old fork mechanisms: replace equivalent behavior and delete the redundant path.
- Adapt only approved differences that upstream does not cover; do not disable upstream capabilities to preserve fork internals.
- Behavior, cache stability, and safety requirements take precedence over old API or test shapes. Ask only about material unresolved behavior differences; do not reopen settled decisions without new evidence.
- After fork changes merge to `fitchmultz/pi` `main`, update [`skills/pi-development/SKILL.md`](https://github.com/fitchmultz/pi-agent-skills/blob/main/skills/pi-development/SKILL.md) in `fitchmultz/pi-agent-skills` (including `metadata.fork-source` and any affected `references/`) to match the merged revision.

## Code Quality

- For investigations, read relevant sections and complete functions first. Expand to full files when needed to resolve uncertainty. Read files in full before editing them.
- Before recommending a fix design, check how sibling implementations (other adapters, providers, commands) handle the same concern, and follow that pattern. If you deviate, say why.
- No `any` unless absolutely necessary.
- Never tell the members of a typed union apart with `in` (`"report" in entry`): make it a tagged union (a `kind` field) and switch on the tag. `in` is only for values of unknown type at a trust boundary (wire input, files, Node errors), for feature detection, and for stored or frozen wire formats that a version bump would have to change (say so in a comment).
- No runtime checks of values whose types TypeScript already guarantees (no `typeof`/`instanceof`/`Array.isArray`/shape guards on typed parameters, typed callback results or typed declarations). Validate only at decided trust boundaries (wire input, schema-checked arguments and params).
- Never compare values by serializing them (`JSON.stringify`, canonical JSON, a joined text key): it allocates on every comparison, also when nothing changed. Compare by identity where the value is shared, else field by field (a set of names: same size and each name in the other). Where a text key is unavoidable (a `Map` key), build it once and keep it.
- Inline single-line helpers that have only one call site.
- Before adding custom functionality, inspect Pi's APIs and installed dependencies. Trace relevant callers and verify required behavior from source, types, docs, or runtime evidence; resolve discoverable unknowns and state remaining uncertainty rather than guess.
- **No inline imports** (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only.
- In `packages/coding-agent`, resolve package assets through helpers in `src/config.ts`. Do not use `__dirname` directly; the helpers account for source checkouts, npm installations, and standalone binaries.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep instead.
- Use only erasable TypeScript syntax (Node strip-only mode) in code checked by the root config (`packages/*/src`, `packages/*/test`, `packages/coding-agent/examples`): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`, or other constructs needing JS emit. Use explicit fields with constructor assignments.
- Preserve intended functionality, public contracts and data integrity. Remove redundant mechanisms when the authorized replacement covers their behavior; investigate uncertain intent rather than asking by default. Ask only if completing the task requires an unapproved material behavior change.
- Do not add compatibility layers for obsolete interfaces unless requested; preserve contracts required by the authorized outcome.
- Never hardcode key checks (e.g. `matchesKey(keyData, "ctrl+x")`). Add defaults to `TUI_KEYBINDINGS` (`packages/tui`) or `APP_KEYBINDINGS` (`packages/coding-agent`) so they stay configurable.
- Never modify `packages/ai/src/models.generated.ts` directly; update the catalog definitions in `packages/ai/catalog/` instead (see its README), then regenerate. Including the resulting `models.generated.ts` diff is always OK, even if regeneration includes unrelated upstream model metadata changes. The generated model data in `packages/ai/src/providers/data/` is gitignored: never stage it, and don't look for it in git history.

## Chord v2 Code Style

Binding for Chord v2 (`packages/chord/src/`) and its tests, when writing and when reviewing. The model is pi-durable's source.

- Files: one concept per file, named after it; no one-helper files, no grab-bag files. First line: a comment saying what the file is for. Order: imports, exported types, then the public entry point first and its helpers below it in the order they are used; constants right above their first user. A blank line between top-level declarations. Split files by concept, never by size: one concept may take a long file (up to about 1,000 lines is fine); a second concept in a file is the reason to split.
- Functions: every export has a one-line doc comment saying what it does or guarantees. Inline comments explain a non-obvious why (cost, race, decided rule), never what the next line does. Short functions with one job (about 40 lines needs a reason; one `switch` over a tagged union is fine). No boolean flag parameters that switch behaviour: two functions or a tagged value. Never write the same lines twice. Context last: required args, then `context`/`ctx` (always required, as in Durable; optional only on error-reporting paths), then optional args.
- Types and checks: tagged unions for every state and result. Casts only where TypeScript cannot express a decided invariant, each with a short why. Every remaining runtime check names the trust boundary it serves (wire input, schema-checked params and arguments, declaration policy the types cannot express). Same-host values are plain data, immutable by convention: never copied, frozen or walked to enforce it; freeze only Chord-owned metadata when a decision says so. No defensive code against broken adapters, callers or our own modules.
- Cost and memory: no hot-path work a decision did not ask for (walks, copies, compilations, per-call allocations). The function doing counted work counts it through its context; call sites never count for others. Caches are `WeakMap`s keyed by their owner, each with a GC test; no module-level strong caches.
- Names and API: the design's vocabulary (`params`, `binding`, `principal key`), no invented synonyms; decided `ChordError` codes and reasons. Export only what a later layer or app needs. No dev or test modes, no unrequested options.
- Tests: one test file per source file, one `describe` per mechanism, the layer spec's test list case by case; cost guards through the in-memory telemetry adapter; GC tests for every cache and binding. Every slice also adds one or more runnable examples in `packages/chord/test/examples/NN-topic.ts`, one topic each, numbered across slices, written as references for Chord's users (Durable's `test/examples/` format: header with what it shows and how to run it, commented steps, printed results).
- Slices: Chord v2 is built in vertical slices (`packages/chord/docs/slices.md`). Implementers and reviewers read the slice spec, the feature map in `slices.md` and the whole of `packages/chord/docs/design.md` in full, and check the work against all three; slice specs cite design sections for orientation, not as a reading limit.
- Deferred work: anything left to a later slice goes into the section "Carry-over" of `packages/chord/docs/slices.md` under that slice, in the same change; a slice's spec and build include every entry of its section.
- Before reporting: re-read every changed file top to bottom as a stranger would; each file must be understandable without jumping around. Then `npm run check` and the layer's tests.

## Reviews

- When reviewers (subagents or other sessions) report while others are still reviewing, do not summarize or relay their findings piecemeal. Wait until every report is in, then give one report that covers all of them.

## Commands

- After code changes (not docs): `npm run check` (full output, no tail). Fix all errors, warnings, and infos before committing. Does not run tests.
- Builds and tests needed for an authorized implementation are covered by the standing fork delivery authorization below. Choose tests for the changed behavior and affected callers. Use focused tests for isolated changes and broader suites when the integration impact warrants them. Run isolated focused commands through `./test.sh -- <command>`; `./test.sh` and `npm test` run the full offline package suite.
- Tests must catch a credible failure or protect an independently meaningful contract. Remove tests designed to pass regardless of whether the behavior works, including tautologies and self-comparisons. A test that passes before and after a refactor is useful when breaking the behavior would make it fail.
- `apps/p2` is outside the root check and the root tests. After p2 changes also run `cd apps/p2 && npm run check` and the affected p2 tests. Its full suite is `cd apps/p2 && npm test` (TUI tests need Node 26, browser tests need `CHROMIUM_BIN`). On macOS, a tree whose Chrome launchers lack `--use-mock-keychain`, such as an untouched upstream checkout used as a baseline, gets Chrome through a wrapper script that adds the flag: `test.sh`'s isolated home has no keychain, and each launch otherwise opens a Keychain dialog on the desktop.
- Run `npm run build` when tests or other verification need built output in `dist/`, including the full Chord and Durable suites. Chord's subprocess and bundling tests load workspace packages from `dist/`; Durable imports pi-ai's `utils/*`, which have no source export. Use `npm run check` for type checking and linting.
- Never run the full vitest suite directly: it includes e2e tests that activate when endpoint/auth env vars are present. For all non-e2e package tests, run `./test.sh` from the repo root. Otherwise run specific tests from the package root:
  - Vitest: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/specific.test.ts`
  - `packages/tui` (`node:test`): `node --test test/specific.test.ts`
- If you create or modify a test file, run it and iterate on test or implementation until it passes.
- For `packages/coding-agent/test/suite/`, use `test/suite/harness.ts` + the faux provider. No real provider APIs, keys, or paid tokens.
- When regressions tests for fixing a github issue, add a comment with the github issue number next to the test.
- For ad-hoc scripts, `write` them to a temp file (e.g. `/tmp`), run, edit if needed, remove when done. Don't embed multi-line scripts in `bash` commands.
- Never commit without explicit or standing user authorization.

## Dependency and Install Security

- Treat npm dep and lockfile changes as reviewed code. Direct registry deps, including internal workspace deps, stay pinned to exact versions.
- When updating `undici`, you MUST read its changelog/release notes for the target version and evaluate whether any changes may affect functionality before applying the update.
- Hydrate/update locally with `npm install --ignore-scripts`; clean/CI-style with `npm ci --ignore-scripts`. Inspect required lifecycle scripts before running them explicitly. Reviewed scripts needed for an authorized task do not need another approval; do not enable arbitrary dependency scripts wholesale.
- If dep metadata changes, refresh `package-lock.json` with `npm install --package-lock-only --ignore-scripts`.
- If `packages/coding-agent/install-lock/` needs regen, run `node scripts/generate-coding-agent-install-lock.mjs` (verify with `--check` or `npm run check`). Review new dependency lifecycle scripts and add any required explicit allowlist entry in that script as part of the reviewed change.
- Pre-commit blocks lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1`. Set it for reviewed lockfile changes required by the authorized task; keep the lockfile check and other hooks enabled.

## Rule enforcement

Keep this table aligned with executable enforcement, not aspirational rules. When a correction repeats, repair its owner or add a check in the same change. Exceptions to these checks must be on the offending line with a reason, expiry date and named human approval.

| Rule | Enforcement |
| --- | --- |
| Default full-suite tests must not inherit caller credentials or user resources | `npm test` and CI use `test.sh`'s empty-environment allowlist and isolated home; `scripts/test-runner.test.mjs` exercises both entrypoints, cleanup and failure propagation |
| Mocked completions tests use fixed typed models instead of discarded-compat catalog fixtures | `scripts/biome/stable-payload-fixtures.grit`, scoped in `biome.json` to `packages/ai/test/openai-completions-tool-choice.test.ts` and enforced by `npm run check`; native/WASM contract tests in `scripts/biome-check.test.mjs` run through `test.sh` and CI |
| Direct registry dependencies, including workspace packages, use exact versions | `npm run check:pinned-deps`, included in `npm run check` locally, in pre-commit and in CI |
| Published sources declare their runtime dependencies and do not import excluded sources | `npm run check:runtime-deps`; isolated public-package consumer installs in CI |
| Source TypeScript uses erasable syntax and relative `.ts` imports | `erasableSyntaxOnly` in `tsconfig.base.json` and `npm run check:ts-imports`, both enforced by `npm run check` |
| Chat-model checks handle an omitted `type` | `scripts/biome/model-type-comparison.grit`, enforced by `npm run check` |

## Git

Work in an isolated task worktree based on current `fork/main`, not the shared primary checkout. Other sessions may own other worktrees or local changes; preserve them. Coordinate before refreshing shared checkouts or activating a runtime.

Committing:

- Only commit files YOU changed in THIS session.
- Stage explicit paths (`git add <path1> <path2>`); never `git add -A` / `git add .`.
- Before committing, run `git status` and verify you are only staging your files.
- `packages/ai/src/models.generated.ts` may always be included alongside your files.
- Message format: `{feat,fix,docs}[(ai,tui,agent,coding-agent)]: <commit message> (optionally multiple lines)`. Message is informative and concise.

Preserve work and checks:

- Never discard, stash or stage another session's changes. In an isolated task worktree, use targeted Git operations only after inspecting status and preserving any unsaved work; never use broad destructive cleanup on a shared checkout.
- Never use `git add -A`, `git add .` or `git commit --no-verify`.

If rebase conflicts occur:

- In your isolated task branch, inspect both sides and resolve conflicts needed for the task, preserving unrelated work and approved behavior. File ownership alone is not a reason to ask the user.
- If an unresolved conflict requires an owner-only behavior decision, abort the rebase and ask that specific question; continue independent work.
- Never rebase shared fork history or force push. If an already-pushed task branch needs integration, merge `fork/main` instead.

## Issues and PRs

For issue creation or PR submission, read and follow [CONTRIBUTING.md](CONTRIBUTING.md) for contributor versus maintainer scope, the target repository's contributor gate (auto-close workflows, `lgtm`/`lgtmi`), quality bar, and shared verification.

When reviewing PRs:

- Keep the current task checkout intact. Use `gh pr view`, `gh pr diff`, `gh api`, and local `git show`/`git diff` against fetched refs for metadata, commits and patches.
- Fetch/read missing PR file contents into temporary files or use `git show <ref>:<path>`. If executable verification needs a checkout, use a separate isolated worktree; a review request remains read-only with respect to the proposed change.

When creating issues:

- Add `pkg:*` labels for affected packages (`pkg:agent`, `pkg:ai`, `pkg:coding-agent`, `pkg:tui`); use all that apply.

When posting issue/PR comments:

- Write the comment to a temp file and post with `gh issue/pr comment --body-file` (never multi-line markdown via `--body`).
- Keep comments concise, technical, in the user's tone.
- End every AI-posted comment with the AI-generated disclaimer line specified by the originating prompt (e.g. `This comment is AI-generated by `/wr``).

When closing issues via commit:

- Include `fixes #<number>` or `closes #<number>` in the message so merging auto-closes the issue. For multiple issues, repeat the keyword per issue (`closes #1, closes #2`); a shared keyword (`closes #1, #2`) only closes the first.

## Writing p2 plugin code

Before writing or reviewing plugin code in `apps/p2` (server and worker facets, contracts, stores), read [apps/p2/docs/plugin-practices.md](apps/p2/docs/plugin-practices.md) in full and follow it.

## Working on p4

Work on p4 (`apps/p4`: its base, its plugins, its docs) starts by reading [apps/p4/docs/README.md](apps/p4/docs/README.md), then the guides it lists, in its order, in full, and the target API it names. Follow them.

## Working on p3 (Pi Roam) packages

Work on a p3 (Pi Roam) package in `apps/p3` starts by reading [apps/p3/docs/README.md](apps/p3/docs/README.md), then the guides it lists, in its order, in full. Follow them. p3's guides moved to `apps/p4/docs/` with the target API; its README points there.

## Building p2's web UI

For building or changing p2's web UI (`apps/p2`), load and follow [.pi/skills/p2-ui.md](.pi/skills/p2-ui.md).

## Testing pi Interactive Mode with tmux

For testing pi's interactive mode, load and follow [.pi/skills/interactive-testing.md](.pi/skills/interactive-testing.md).

## Changelog

Contributors leave changelogs alone. These procedures apply to authorized maintainers, including fork maintainers.

Location: `packages/*/CHANGELOG.md` (one per package).

Sections under `## [Unreleased]`: `### Breaking Changes` (API changes requiring migration), `### Added`, `### Changed`, `### Fixed`, `### Removed`.

Rules:

- All new entries go under `## [Unreleased]`. Read the full section first and append to existing subsections; never duplicate them.
- Released version sections (e.g. `## [0.12.2]`) are immutable; never modify them.
- Only create entries for work that targets `main`, including pull-request branches.

Attribution (use the issue or PR's repository in the link):

- Internal (from issues): `Fixed foo bar ([#123](https://github.com/earendil-works/pi/issues/123))`
- External contributions: `Added feature X ([#456](https://github.com/earendil-works/pi/pull/456) by [@username](https://github.com/username))`

## Releasing

For release preparation, publishing, verification, or recovery, load and follow [.pi/skills/release.md](.pi/skills/release.md).

## User Override

User instructions, including existing task and standing authorization, govern authorized work. Apply them without reconfirmation; resolve routine ambiguity through repository evidence and ordinary reversible decisions.

### Standing Fork Delivery Authorization

Owner-authorized implementation in `fitchmultz/pi` includes necessary model-data refreshes, local builds, test-artifact regeneration, environment repairs, tests/checks, commits, pushes, PRs, review, CI and merge. Ship through a PR, follow checks to completion, fix failures and actionable review findings (or record evidence-backed rebuttals), and merge through repository rules. Then refresh the canonical local checkout without overwriting unrelated work, install/verify changed resources, and remove only the task's clean worktree and obsolete branch. Planning and review-only requests remain read-only.

For runtime changes, complete staging, verification and activation of the merged fork runtime with rollback preserved; merge alone is not delivery. Follow `FORK.md` for fresh model data, catalog comparison, immutable installation and activation. For guidance-only changes, refresh and verify the actual canonical/installed guidance sources; do not rebuild unchanged core code, activate a runtime or restart unrelated sessions merely for Markdown edits.

With `restartWhenStale: true` in shared Pi settings, idle unpinned Fitch Pi sessions pick up an activated runtime automatically; do not message, kill, or manually restart busy sessions during rollouts. If the current session itself delivered the runtime change and needs to continue under the new runtime, use `pi restart` (which waits for final idle), and verify the running runtime afterward; sessions pinned via `pi restart --runtime <dir>` cut over on a fresh CLI launch or another `--runtime` restart.

Public package releases/publishing, paid provider probes, credential changes, destructive actions affecting user data and material scope expansions require authorization beyond ordinary fork delivery unless the current task already includes them. Use available credentials normally without exposing them; do not confuse credential use with credential changes. Preserve shared-worktree coordination and all verification gates.
