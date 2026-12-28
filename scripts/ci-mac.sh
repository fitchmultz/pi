#!/usr/bin/env bash
# Run one selected suite in a fresh checkout on hosted macOS or the isolated Mac VM.
set -euo pipefail

case "${1-}" in
	coding-agent|other|durable|chord|env) suite="$1" ;;
	*) echo "usage: scripts/ci-mac.sh <coding-agent|other|durable|chord|env>" >&2; exit 2 ;;
esac
if [[ "$(node -p '[process.platform, process.arch, process.version].join("-")')" != darwin-arm64-v26.* ]]; then
	echo "Expected Node 26 on Apple Silicon macOS" >&2
	exit 1
fi

# Align ./test.sh's PI_ENV_DAEMON_CACHE with macOS's default cache location so both
# build:daemon and tests inside ./test.sh reuse the same cached pi-env binary.
export PI_ENV_DAEMON_CACHE="${PI_ENV_DAEMON_CACHE:-$HOME/Library/Caches/pi-env-daemon}"

installed_from_cache=0
if [[ -f "$HOME/.pi-cache/package-lock.sha256" && -d "$HOME/.pi-cache/node_modules" ]]; then
	cached_sha="$(awk 'NR == 1 { print $1 }' "$HOME/.pi-cache/package-lock.sha256")"
	if [[ -n "$cached_sha" && "$(shasum -a 256 package-lock.json | awk '{ print $1 }')" == "$cached_sha" ]]; then
		rm -rf node_modules
		if cp -cR "$HOME/.pi-cache/node_modules" ./node_modules; then
			installed_from_cache=1
		else
			rm -rf node_modules
		fi
	fi
fi
if [[ "$installed_from_cache" != 1 ]]; then
	npm ci --ignore-scripts
fi

pr_narrow=0
if [[ "${GITHUB_EVENT_NAME:-}" == "pull_request" && "${PI_MAC_FULL:-0}" != "1" ]]; then
	pr_narrow=1
fi

case "$suite" in
	coding-agent)
		# Exercise case-aliased workspace imports without a second build.
		(
			cd "$(dirname "$PWD")/$(basename "$PWD" | tr '[:lower:]' '[:upper:]')"
			node scripts/build.mjs coding-agent
		)
		./test.sh -- node scripts/smoke-test-background-command-bundle.mjs packages/coding-agent/dist/bundle/cli.js
		./test.sh -- gtimeout --kill-after=30s 30m scripts/test-suite.sh coding-agent processes
		if [[ "$pr_narrow" == 1 ]]; then
			exec ./test.sh -- node --test scripts/test-runner.test.mjs scripts/workspace-build.test.mjs
		fi

		# Node 26 can default to ~2 GiB on hosted ARM64. Vitest's fork pool needs
		# more space for export-compact.test.ts (MAX_V8_STRING_LENGTH ~512 MiB).
		exec ./test.sh -- env NODE_OPTIONS="--max-old-space-size=4096" scripts/test-suite.sh coding-agent remaining
		;;
	other)
		node scripts/build.mjs ai
		npm run build:daemon --workspace packages/env
		if [[ "$pr_narrow" == 1 ]]; then
			./test.sh -- node --test packages/tui/test/native-platform.test.ts
			exec ./test.sh -- node node_modules/vitest/dist/cli.js --run --project @earendil-works/pi-env
		fi
		;;
	durable)
		node scripts/build.mjs durable
		if [[ "$pr_narrow" == 1 ]]; then
			exec ./test.sh -- node node_modules/vitest/dist/cli.js --run \
				--project @earendil-works/pi-durable --project durable-isolated \
				packages/durable/test/env-node.test.ts packages/durable/test/env-node-spill.test.ts \
				packages/durable/test/env-node-conformance.test.ts packages/durable/test/env-line-scan.test.ts \
				packages/durable/test/tools.test.ts packages/durable/test/tools-read-differential.test.ts
		fi
		;;
	chord)
		node scripts/build.mjs chord
		if [[ "$pr_narrow" == 1 ]]; then
			exec ./test.sh -- node node_modules/vitest/dist/cli.js --run \
				--project @earendil-works/chord --project chord-isolated \
				packages/chord/test/node/files/file-watcher.test.ts \
				packages/chord/test/node/workers/lock.test.ts
		fi
		;;
	env)
		(
			cd packages/env/daemon
			CARGO_BUILD_WARNINGS=deny cargo test --locked
			CARGO_BUILD_WARNINGS=deny CARGO_PROFILE_RELEASE_LTO=off CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 cargo test --release --locked
		)
		npm run build:daemon --workspace packages/env
		node scripts/build.mjs ai
		./test.sh -- node node_modules/vitest/dist/cli.js --run \
			--project @earendil-works/pi-durable --project durable-isolated \
			packages/durable/test/env-node.test.ts packages/durable/test/env-node-spill.test.ts \
			packages/durable/test/env-node-conformance.test.ts packages/durable/test/env-line-scan.test.ts \
			packages/durable/test/tools.test.ts packages/durable/test/tools-read-differential.test.ts
		(cd packages/env && npx vitest --run)
		exit 0
		;;
esac

./test.sh -- scripts/test-suite.sh "$suite"
