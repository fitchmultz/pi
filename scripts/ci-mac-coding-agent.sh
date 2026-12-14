#!/usr/bin/env bash
# Run the same coding-agent lane on hosted macOS and the isolated Mac VM.
set -euo pipefail

npm ci --ignore-scripts
(
	# Exercise case-aliased workspace imports without a second build.
	cd "$(dirname "$PWD")/$(basename "$PWD" | tr '[:lower:]' '[:upper:]')"
	node scripts/build.mjs coding-agent
)

./test.sh -- node scripts/smoke-test-background-command-bundle.mjs packages/coding-agent/dist/bundle/cli.js
./test.sh -- gtimeout --kill-after=30s 30m scripts/test-suite.sh coding-agent processes

# Node 26 can default to ~2 GiB on hosted ARM64. Vitest's fork pool needs
# more space for export-compact.test.ts (MAX_V8_STRING_LENGTH ~512 MiB).
./test.sh -- env NODE_OPTIONS="--max-old-space-size=4096" scripts/test-suite.sh coding-agent remaining
