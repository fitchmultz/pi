#!/usr/bin/env bash
# Run scripts and evals with the CLI they test. The other suite picks up new workspaces automatically.
set -euo pipefail

suite="${1:?usage: scripts/test-suite.sh <coding-agent|durable|chord|other>}"
if [[ "$suite" == coding-agent ]]; then
	# macOS runs process-heavy tests in their own bounded step on the same runner.
	filters=(restart background-command bash-abort-process-group 11613-bash-timeout-after-shell-exit)
	if [[ "${2:-}" == processes ]]; then
		exec npm run test --workspace packages/coding-agent -- --no-file-parallelism --reporter=verbose --reporter=github-actions "${filters[@]}"
	fi
	npm run test:scripts
	npm run test --workspace packages/evals
	if [[ "${2:-}" == remaining ]]; then
		exclude=()
		for filter in "${filters[@]}"; do
			exclude+=(--exclude "**/*${filter}*")
		done
		exec npm run test --workspace packages/coding-agent -- "${exclude[@]}"
	fi
fi
if [[ "$suite" != other ]]; then
	exec npm run test --workspace "packages/$suite"
fi
args=()
for dir in packages/*/; do
	case "$dir" in packages/coding-agent/ | packages/evals/ | packages/durable/ | packages/chord/) continue ;; esac
	args+=(--workspace "${dir%/}")
done
npm run test --if-present "${args[@]}"
