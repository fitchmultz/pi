#!/usr/bin/env bash
# Run one selected suite in a fresh checkout on hosted macOS or the isolated Mac VM.
set -euo pipefail

case "${1-}" in
	coding-agent|other|durable|chord) suite="$1" ;;
	*) echo "usage: scripts/ci-mac.sh <coding-agent|other|durable|chord>" >&2; exit 2 ;;
esac
if [[ "$(node -p '[process.platform, process.arch, process.version].join("-")')" != darwin-arm64-v26.* ]]; then
	echo "Expected Node 26 on Apple Silicon macOS" >&2
	exit 1
fi

npm ci --ignore-scripts
case "$suite" in
	coding-agent)
		# Exercise case-aliased workspace imports without a second build.
		(
			cd "$(dirname "$PWD")/$(basename "$PWD" | tr '[:lower:]' '[:upper:]')"
			node scripts/build.mjs coding-agent
		)
		./test.sh -- node scripts/smoke-test-background-command-bundle.mjs packages/coding-agent/dist/bundle/cli.js
		./test.sh -- gtimeout --kill-after=30s 30m scripts/test-suite.sh coding-agent processes

		# Node 26 can default to ~2 GiB on hosted ARM64. Vitest's fork pool needs
		# more space for export-compact.test.ts (MAX_V8_STRING_LENGTH ~512 MiB).
		exec ./test.sh -- env NODE_OPTIONS="--max-old-space-size=4096" scripts/test-suite.sh coding-agent remaining
		;;
	other)
		npm run build
		npm run build:daemon --workspace packages/env
		;;
	*) node scripts/build.mjs "$suite" ;;
esac

./test.sh -- scripts/test-suite.sh "$suite"
