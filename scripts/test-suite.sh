#!/usr/bin/env bash
# Run one CI lane inside test.sh's isolated environment. Scripts and evals travel with the CLI they test.
set -euo pipefail

suite="${1:?usage: scripts/test-suite.sh <coding-agent|durable|chord|other>}"
vitest=(node node_modules/vitest/dist/cli.js --run)
case "$suite" in
	coding-agent)
		# macOS runs process-heavy tests in their own bounded step on the same runner.
		filters=(restart background-command bash-abort-process-group local-shell-process-groups 11613-bash-timeout-after-shell-exit)
		vitest+=(--project @earendil-works/pi-coding-agent --project pi-coding-agent-isolated)
		if [[ "${2:-}" == processes ]]; then
			exec "${vitest[@]}" --no-file-parallelism --reporter=verbose --reporter=github-actions "${filters[@]}"
		fi
		# Run repository policy, fixture and performance checks once on Linux Node 26.
		# build-check owns documentation links and CI scope, even without a matrix.
		scripts=()
		for file in scripts/*.test.mjs scripts/*.test.ts; do
			case "$file" in
				scripts/check-fork-doc-links.test.mjs|scripts/ci-scope.test.mjs) continue ;;
				scripts/coding-agent-smoke.*|scripts/fork-release-liveness.*|scripts/install-fork.*|\
				scripts/local-package-install.*|scripts/package-artifacts.*|scripts/package-files.*|\
				scripts/profile-coding-agent-node.*|scripts/test-runner.*|scripts/workspace-build.*) ;;
				*) [[ "${2:-}" == 26 && "$(uname -s)" == Linux ]] || continue ;;
			esac
			scripts+=("$file")
		done
		(( ${#scripts[@]} > 0 )) || { echo "No script tests matched" >&2; exit 1; }
		node --test "${scripts[@]}"
		npm run test --workspace packages/evals
		if [[ "${2:-}" == remaining ]]; then
			for filter in "${filters[@]}"; do
				vitest+=(--exclude "**/*${filter}*")
			done
		fi
		exec "${vitest[@]}"
		;;
	durable) exec "${vitest[@]}" --project @earendil-works/pi-durable --project 'durable-*' ;;
	chord) exec "${vitest[@]}" --project @earendil-works/chord --project chord-isolated ;;
	other)
		npm run test --workspace packages/tui
		# Include new Vitest projects automatically, excluding only the lanes above.
		exec "${vitest[@]}" --project '!@earendil-works/pi-coding-agent' --project '!pi-coding-agent-isolated' \
			--project '!@earendil-works/pi-evals' \
			--project '!@earendil-works/pi-durable' --project '!durable-*' \
			--project '!@earendil-works/chord' --project '!chord-isolated'
		;;
	*) echo "unknown suite: $suite" >&2; exit 2 ;;
esac
