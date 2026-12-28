#!/usr/bin/env bash
# Run one CI lane inside test.sh's isolated environment. Scripts and evals travel with the CLI they test.
set -euo pipefail

suite="${1:?usage: scripts/test-suite.sh <coding-agent|durable|chord|other>}"
mode="${2:-}"
vitest=(node node_modules/vitest/dist/cli.js --run)
case "$suite" in
	coding-agent)
		# Linux has a separate process lane; macOS runs it as a bounded step on the same runner.
		filters=(restart background-command bash-abort-process-group local-shell-process-groups 11613-bash-timeout-after-shell-exit)
		vitest+=(--project @earendil-works/pi-coding-agent --project pi-coding-agent-isolated)
		case "$mode" in
			processes) exec "${vitest[@]}" --no-file-parallelism --reporter=verbose --reporter=github-actions "${filters[@]}" ;;
			performance) exec node --test scripts/performance.test.mjs ;;
			vitest|remaining)
				for filter in "${filters[@]}"; do
					vitest+=(--exclude "**/*${filter}*")
				done
				if [[ "$mode" == vitest ]]; then
					exec "${vitest[@]}" --shard "${3:?coding-agent vitest requires a shard}"
				fi
				;;
		esac
		scripts=()
		for file in scripts/*.test.mjs scripts/*.test.ts; do
			# build-check runs these unconditionally, so exclude them from both split and unsplit lanes.
			case "$file" in
				scripts/check-fork-doc-links.test.mjs|scripts/ci-scope.test.mjs) continue ;;
			esac
			if [[ "$mode" == scripts ]]; then
				[[ "$file" == scripts/performance.test.mjs ]] || scripts+=("$file")
				continue
			fi
			# Unsplit runs keep the platform-specific subset.
			case "$file" in
				scripts/coding-agent-smoke.*|scripts/fork-release-liveness.*|scripts/install-fork.*|\
				scripts/local-package-install.*|scripts/package-artifacts.*|scripts/package-files.*|\
				scripts/profile-coding-agent-node.*|scripts/test-runner.*|scripts/workspace-build.*) ;;
				*) [[ "$mode" == 26 && "$(uname -s)" == Linux ]] || continue ;;
			esac
			scripts+=("$file")
		done
		(( ${#scripts[@]} > 0 )) || { echo "No script tests matched" >&2; exit 1; }
		node --test "${scripts[@]}"
		npm run test --workspace packages/evals
		if [[ "$mode" == scripts ]]; then exit 0; fi
		exec "${vitest[@]}"
		;;
	durable)
		if [[ -n "${3:-}" ]]; then vitest+=(--shard "$3"); fi
		exec "${vitest[@]}" --project @earendil-works/pi-durable --project 'durable-*'
		;;
	chord) exec "${vitest[@]}" --project @earendil-works/chord --project chord-isolated ;;
	other)
		if [[ "$mode" != vitest ]]; then npm run test --workspace packages/tui; fi
		if [[ "$mode" == tui ]]; then exit 0; fi
		# Include new Vitest projects automatically, excluding only the lanes above.
		exec "${vitest[@]}" --project '!@earendil-works/pi-coding-agent' --project '!pi-coding-agent-isolated' \
			--project '!@earendil-works/pi-evals' \
			--project '!@earendil-works/pi-durable' --project '!durable-*' \
			--project '!@earendil-works/chord' --project '!chord-isolated'
		;;
	*) echo "unknown suite: $suite" >&2; exit 2 ;;
esac
