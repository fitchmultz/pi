# Contributing to pi

This guide exists to save both sides time.

## Scope

The contributor gate applies wherever its workflows are enabled, including upstream `earendil-works/pi` and fork `fitchmultz/pi`. Each repository reads its own `.github/APPROVED_CONTRIBUTORS` from its default branch; approval in one does not grant approval in the other. Non-bot collaborators with `admin`, `maintain`, or `write` access bypass the gate. Task authorization alone does not grant repository access. Shared development, verification, and issue/PR procedures still apply.

## Philosophy

First things first: **pi's core is minimal**.

If your feature does not belong in the core, it should be an extension. PRs that bloat the core will likely be rejected.

Pi's core exists to be minimal and to be extensible so that it can be influenced and manipulated by extensions.  Hook points for extensions should also be well considered to avoid unmaintainable bloat and complex interactions. Upstream contributors should discuss material core/API proposals with upstream maintainers; owner-authorized fork work follows the settled architecture in [FORK.md](FORK.md) without reopening routine implementation decisions.

## The One Rule

**You must understand your code.** If you cannot explain what your changes do and how they interact with the rest of the system, your PR will be closed.

Using AI to write code is fine. Submitting AI-generated slop without understanding it is not.

If you use an agent, run it from the `pi` root directory. Follow [AGENTS.override.md](AGENTS.override.md) for this fork, and also follow [AGENTS.md](AGENTS.md) when touching upstream-owned packages or preparing upstream work. Pi loads the override in place of the upstream file.

## Contribution Gate

Issues and PRs from contributors without the required approval or repository access are auto-closed by default. The workflows also exempt their explicitly trusted bots.

Issues submitted Friday through Sunday are not guaranteed to be reviewed.  If something is urgent, ask on Discord: https://discord.com/invite/3cU7Bz4UPx

Maintainers review auto-closed issues daily and reopen worthwhile ones. Issues that do not meet the quality bar below will not be reopened or receive a reply.

Approval happens through maintainer replies on issues:

- `lgtmi`: your future issues will not be auto-closed
- `lgtm`: your future issues and PRs will not be auto-closed

The command must be at the start of the reply (optionally after one or more `@username` mentions) or at the end. `lgtmi` does not grant rights to submit PRs. Only `lgtm` grants rights to submit PRs.

## Quality Bar For Issues

If you open an issue, you must use one of the two GitHub issue templates.

If you open an issue, keep it short, concrete, and worth reading.

- Keep it concise. If it does not fit on one screen, it is too long.
- Write in your own voice (do not use an LLM to generate text, if you must, follow up with a clearly AI labeled comment).
- State the bug or request clearly.
- Explain why it matters.
- If you want to implement the change yourself, say so.

If the issue is real and written well, a maintainer may reopen it or reply with `lgtmi` or `lgtm` in the command position described above.

## Blocking

If you ignore this document twice, or if you spam the tracker with agent-generated issues, your GitHub account will be permanently blocked.

If you send a large volume of issues through automation, your GitHub account will be permanently blocked. No taksies backsies.

## Before Submitting a PR

Unless you have `admin`, `maintain`, or `write` access to the target repository, do not open a PR until a maintainer of that repository has approved you using `lgtm` in the command position described above.

Before submitting a code-changing PR to this fork:

```bash
npm run check
./test.sh -- <focused test command>
```

Choose tests for the changed behavior and affected callers. Use the full offline suite (`./test.sh`) when the integration impact warrants it. The selected checks must pass; record what ran and any verification gaps. For upstream submissions, follow upstream's current requirements.

Tests must catch credible failures or protect independently meaningful contracts. Remove tests that pass regardless of whether the behavior works. Passing before and after a refactor is useful when the test would fail if that behavior broke.

For guidance-only or other docs-only changes, inspect the complete diff and validate affected links, commands and policy consistency; do not rebuild unchanged runtime code or add source-string tests. Required hooks, CI checks and repository review rules still apply.

Contributors must not edit `CHANGELOG.md` or `FORK_CHANGELOG.md`. Authorized maintainers follow the [fork changelog procedures](AGENTS.override.md#changelog).

If you are adding a new provider to `packages/ai`, follow the [provider checklist](.pi/skills/add-llm-provider.md), including its required test matrix.

## Questions?

Ask on [Discord](https://discord.com/invite/nKXTsAcmbT).

## FAQ

### Why are new issues and PRs auto-closed?

pi receives more issues than the maintainers can responsibly review in real time. Many reports do not meet the quality bar in this guide or do not follow CONTRIBUTING.md. Some are slung at the repository mindlessly via an agent instead of being reviewed and shaped by the person submitting them. Auto-closing creates a buffer so maintainers can review the tracker on their own schedule and reopen the issues that meet the quality bar.

### Why are weekend issues lower priority?

We triage the tracker during working hours. That means more issues can accumulate over the weekend. Anything submitted Friday through Sunday may be missed or given lower priority in the Monday review queue. If a problem is urgent, ask on Discord and include the short version, a repro, and the relevant logs.

### Why do some issues get no reply?

A reply is maintenance work too. Low-signal issues, unclear reports, duplicates, and issues that do not follow this guide may be closed without discussion. This keeps time available for reproducible bugs, thoughtful requests, and contributors who have done the work to make their report actionable.

### Why not let AI triage everything?

AI can help group duplicates, summarize reports, and spot missing information. It is not trusted to make final maintainer decisions. Polished AI-generated issues can still be wrong, misleading, or expensive to investigate. Human review remains the final gate.

### Is this hostile to contributors?

No. It is a guardrail against burnout and tracker spam. Short, concrete, reproducible issues are welcome. Thoughtful contributions are welcome. Automated slop, entitlement, and large volumes of low-effort reports are not.

## Where can I learn about plans?

Earendil uses RFCs to discuss larger changes.  Not all of them are public, but
quite a few are.  They can be found at [rfc.earendil.com](https://rfc.earendil.com/keyword/pi).
