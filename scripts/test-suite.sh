#!/usr/bin/env bash
# Run scripts and evals with the CLI they test. The other suite picks up new workspaces automatically.
set -euo pipefail

suite="${1:?usage: scripts/test-suite.sh <coding-agent|durable|chord|other>}"
if [[ "$suite" == coding-agent ]]; then
	npm run test:scripts
	npm run test --workspace packages/evals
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
