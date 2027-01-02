#!/usr/bin/env bash
# Run one selected suite in a fresh checkout on hosted macOS or the isolated Mac VM.
set -euo pipefail

case "${1-}" in
	coding-agent|other|durable|chord|env) suite="$1" ;;
	# Pass the scope job's full-suite decision through the shared runner's suite input.
	coding-agent-full|other-full|durable-full|chord-full) suite="${1%-full}"; PI_MAC_FULL=1 ;;
	*) echo "usage: scripts/ci-mac.sh <coding-agent|other|durable|chord|env> (optional -full suffix for CI suites)" >&2; exit 2 ;;
esac
if [[ "$(node -p '[process.platform, process.arch, process.version].join("-")')" != darwin-arm64-v26.* ]]; then
	echo "Expected Node 26 on Apple Silicon macOS" >&2
	exit 1
fi

if [[ "$suite" == coding-agent || "$suite" == other ]]; then
	missing=()
	command -v fd >/dev/null || missing+=(fd)
	command -v rg >/dev/null || missing+=(ripgrep)
	command -v tmux >/dev/null || missing+=(tmux)
	command -v gtimeout >/dev/null || missing+=(coreutils)
	if (( ${#missing[@]} > 0 )); then
		brew install "${missing[@]}"
	fi
fi

# Align ./test.sh's PI_ENV_DAEMON_CACHE with the shared hosted cache when present
# (falling back to macOS's default cache location) so both build:daemon and tests
# inside ./test.sh reuse the same cached pi-env binary across env and full CI suites.
if [[ -z "${PI_ENV_DAEMON_CACHE:-}" ]]; then
	if [[ -n "${CI_MAC_CACHE_DIR:-}" ]]; then
		export PI_ENV_DAEMON_CACHE="$CI_MAC_CACHE_DIR/pi-env-daemon"
	else
		export PI_ENV_DAEMON_CACHE="$HOME/Library/Caches/pi-env-daemon"
	fi
fi

restore_cached_node_modules() {
	local cache_root="$HOME/.pi-cache"
	local sha_file="$cache_root/package-lock.sha256"
	local runtime_file="$cache_root/runtime.txt"
	local list_file="$cache_root/node_modules.list"
	local trees_root="$cache_root/trees"
	[[ -f "$sha_file" && -f "$runtime_file" && -s "$list_file" && -d "$trees_root" ]] || return 1

	local cached_sha current_sha
	cached_sha="$(awk 'NR == 1 { print $1 }' "$sha_file")"
	current_sha="$(shasum -a 256 package-lock.json | awk '{ print $1 }')"
	[[ -n "$cached_sha" && "$current_sha" == "$cached_sha" ]] || return 1

	local npmrc_sha=none
	if [[ -f .npmrc ]]; then
		npmrc_sha="$(shasum -a 256 .npmrc | awk '{ print $1 }')" || return 1
	fi
	printf '%s %s %s\n' "$(node -v)" "$(uname -m)" "$npmrc_sha" | cmp -s - "$runtime_file" || return 1

	local rel has_root=0
	local trees=()
	while IFS= read -r rel || [[ -n "$rel" ]]; do
		[[ -n "$rel" ]] || continue
		case "$rel" in
			/*|*../*|*/..|..|*/./*|./*|*/.) return 1 ;;
			node_modules) has_root=1 ;;
			*/node_modules) ;;
			*) return 1 ;;
		esac
		[[ -d "$trees_root/$rel" ]] || return 1
		trees+=("$rel")
	done < "$list_file"
	[[ "$has_root" == 1 ]] || return 1

	local restored=()
	local prev
	for rel in "${trees[@]}"; do
		rm -rf -- "$rel"
		if ! mkdir -p -- "$(dirname "$rel")" || ! /bin/cp -cR "$trees_root/$rel" "$rel"; then
			rm -rf -- "$rel"
			if (( ${#restored[@]} > 0 )); then
				for prev in "${restored[@]}"; do
					rm -rf -- "$prev"
				done
			fi
			return 1
		fi
		restored+=("$rel")
	done
	return 0
}

if ! restore_cached_node_modules; then
	npm ci --ignore-scripts
fi

if [[ -z "${PI_MAC_FULL:-}" && "${GITHUB_EVENT_NAME:-}" == "pull_request" ]] && git rev-parse --verify --quiet HEAD^1 >/dev/null 2>&1; then
	runner_scripts=()
	runner_scripts_output="$(node -e 'import("./scripts/ci-scope.mjs").then(({ MAC_RUNNER_SCRIPTS }) => { for (const p of MAC_RUNNER_SCRIPTS) console.log(p); })')"
	while IFS= read -r path; do
		[[ -n "$path" ]] && runner_scripts+=("$path")
	done <<<"$runner_scripts_output"
	if (( ${#runner_scripts[@]} > 0 )) && ! git diff --quiet HEAD^1 HEAD -- "${runner_scripts[@]}"; then
		PI_MAC_FULL=1
	fi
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
			./test.sh -- node node_modules/vitest/dist/cli.js --run \
				--project @earendil-works/pi-coding-agent --project pi-coding-agent-isolated \
				packages/coding-agent/test/fork-update.test.ts \
				packages/coding-agent/test/clipboard.test.ts \
				packages/coding-agent/test/clipboard-command.test.ts \
				packages/coding-agent/test/clipboard-image.test.ts \
				packages/coding-agent/test/clipboard-image-native-errors.test.ts \
				packages/coding-agent/test/clipboard-paste-file-paths.test.ts \
				packages/coding-agent/test/footer-data-provider.test.ts \
				packages/coding-agent/test/footer-data-provider-reftable.test.ts \
				packages/coding-agent/test/footer-data-provider-watch.test.ts \
				packages/coding-agent/test/paths.test.ts \
				packages/coding-agent/test/tools-manager.test.ts \
				packages/coding-agent/test/shell-config-cache.test.ts \
				packages/coding-agent/test/shell-kill-process-tree.test.ts \
				packages/coding-agent/test/shell-path-exists.test.ts
			exec ./test.sh -- node --test scripts/test-runner.test.mjs scripts/workspace-build.test.mjs
		fi

		# Node 26 can default to ~2 GiB on hosted ARM64. Vitest's fork pool needs
		# more space for export-compact.test.ts (MAX_V8_STRING_LENGTH ~512 MiB).
		exec ./test.sh -- env NODE_OPTIONS="--max-old-space-size=4096" scripts/test-suite.sh coding-agent remaining
		;;
	other)
		if [[ "$pr_narrow" == 1 ]]; then
			# env.yml covers pi-env daemon builds and tests on macOS for PRs touching
			# packages/env or durable env paths; keep ci.yml's PR other lane focused on
			# Darwin TUI native/terminal tests without redundant Rust builds.
			exec ./test.sh -- node --test \
				packages/tui/test/native-platform.test.ts \
				packages/tui/test/wheel-scroll.test.ts \
				packages/tui/test/terminal.test.ts \
				packages/tui/test/alt-screen-search.test.ts
		fi
		node scripts/build.mjs ai
		npm run build:daemon --workspace packages/env
		;;
	durable)
		node scripts/build.mjs durable
		;;
	chord)
		node scripts/build.mjs ai chord
		ANALYZE=1 packages/chord/native/darwin/build.sh
		chord_native_out="$(mktemp -d "${TMPDIR:-/tmp}/chord-native-ci.XXXXXX")"
		trap 'rm -rf -- "$chord_native_out"' EXIT
		trap 'exit 130' INT
		trap 'exit 143' TERM
		packages/chord/native/darwin/build.sh "$chord_native_out"
		roam_no_daemons="$chord_native_out/no-daemons"
		mkdir -p "$roam_no_daemons"
		if [[ "$pr_narrow" == 1 ]]; then
			./test.sh -- env CHORD_DARWIN_WATCH_ADDON="$chord_native_out/watch-arm64.node" \
				node node_modules/vitest/dist/cli.js --run \
				--project @earendil-works/chord --project chord-isolated \
				packages/chord/test/node/files/file-watcher.test.ts \
				packages/chord/test/node/files/darwin-paths.test.ts \
				packages/chord/test/node/files/darwin-vnode.test.ts \
				packages/chord/test/node/workers/lock.test.ts \
				packages/chord/test/node/tui/actions.test.ts
		else
			./test.sh -- env CHORD_DARWIN_WATCH_ADDON="$chord_native_out/watch-arm64.node" scripts/test-suite.sh "$suite"
		fi
		./test.sh -- env \
			CHORD_DARWIN_WATCH_ADDON="$chord_native_out/watch-arm64.node" \
			PI_ROAM_PI_ENV_DAEMONS="$roam_no_daemons" \
			npm --prefix apps/roam test -- \
			plugins/shell-env/test/env-watch.test.ts \
			plugins/shell-env/test/server.test.ts \
			plugins/prompt/test/instruction-reader.test.ts \
			plugins/prompt/test/loads.test.ts \
			plugins/prompt/test/shared-project-context.test.ts
		exit 0
		;;
	env)
		(
			cd packages/env/daemon
			CARGO_BUILD_WARNINGS=deny cargo clippy --locked --all-targets --all-features -- -D warnings
			CARGO_BUILD_WARNINGS=deny cargo test --locked
			CARGO_BUILD_WARNINGS=deny CARGO_PROFILE_RELEASE_LTO=off CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 cargo test --release --locked
		)
		npm run build:daemon --workspace packages/env
		node scripts/build.mjs ai durable
		./test.sh -- node node_modules/vitest/dist/cli.js --run \
			--project @earendil-works/pi-durable --project durable-isolated \
			packages/durable/test/env-node.test.ts packages/durable/test/env-node-spill.test.ts \
			packages/durable/test/env-node-conformance.test.ts packages/durable/test/env-node-watch-fallback.test.ts \
			packages/durable/test/env-line-scan.test.ts \
			packages/durable/test/tools.test.ts packages/durable/test/tools-read-differential.test.ts
		(cd packages/env && npx vitest --run)
		exit 0
		;;
esac

./test.sh -- scripts/test-suite.sh "$suite"
