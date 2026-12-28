#!/usr/bin/env bash
# The full suite needs rg (ripgrep) and fd on PATH. The isolated home has no tools and coding-agent tests run offline.
set -euo pipefail

if [[ "${1-}" == --help || "${1-}" == -h ]]; then
	printf '%s\n' 'Usage: ./test.sh [-- <command> [args...]]' 'Example: ./test.sh -- node --test scripts/install-fork.test.mjs' 'Runs offline in an isolated home; exits with the command status.'
	exit 0
fi

# Resolve the actual distribution BEFORE replacing HOME. Version-manager shims
# (notably mise) cannot discover their installation under an isolated home.
real_node="$(node -p 'require("node:fs").realpathSync(process.execPath)')"
node_bin="$(dirname "$real_node")"
real_npm="$("$real_node" -p 'require("node:fs").realpathSync(process.argv[1])' "$node_bin/npm")"
command=()
if [[ $# -gt 0 ]]; then
	if [[ "$1" == -- ]]; then
		if [[ $# -lt 2 ]]; then
			echo "Usage: $0 [--] [<command> [args...]]" >&2
			exit 1
		fi
		shift
	fi
	command=("$@")
fi

# A command supplied instead of the full suite (e.g. CI's Chord tests) has its own prerequisites.
if [[ $# -eq 0 ]] && ! (type -P rg && type -P fd) >/dev/null; then
	echo "./test.sh needs rg (ripgrep) and fd on PATH. Install both or add their directory to PATH." >&2
	exit 1
fi

# Isolate user resources, credentials, temporary files, and tool configuration.
temp_parent="${TMPDIR:-/tmp}"
# macOS's per-user default is too deep for Unix socket fixtures (sun_path holds 104 bytes).
# A directory the caller chose is kept.
if [[ "$(uname -s)" == Darwin && "$temp_parent" == "$(/usr/bin/getconf DARWIN_USER_TEMP_DIR 2>/dev/null)" ]]; then
	temp_parent=/tmp
fi
temp_parent="${temp_parent%/}"
test_root="$(mktemp -d "$temp_parent/pi-test.XXXXXX")"
git_askpass="$(type -P false)"
readonly temp_parent test_root git_askpass
tmux_parent=""
tmux_tmpdir=""

# Mark the generated root so cleanup can verify ownership before deleting it.
touch "$test_root/.pi-test-owned"

remove_tree() {
	if ! rm -rf -- "$1"; then
		printf "Failed to remove %s\n" "$1" >&2
		return 1
	fi
}

# Only remove the marked directory created above, never an unverified path.
finish() {
	local status="$1"
	if [[ "$tmux_tmpdir" == "$tmux_parent"/pi-tmux.?????? ]]; then
		if ! remove_tree "$tmux_tmpdir"; then
			[[ $status -ne 0 ]] || status=1
		fi
	fi
	case "$test_root" in
		"$temp_parent"/pi-test.*)
			if [[ -d "$test_root" && ! -L "$test_root" && -f "$test_root/.pi-test-owned" ]]; then
				if ! remove_tree "$test_root"; then
					[[ $status -ne 0 ]] || status=1
				fi
			else
				printf "Refusing to remove unverified test directory: %s\n" "$test_root" >&2
				[[ $status -ne 0 ]] || status=1
			fi
			;;
		*)
			printf "Refusing to remove unexpected test directory: %s\n" "$test_root" >&2
			[[ $status -ne 0 ]] || status=1
			;;
	esac

	exit "$status"
}

cleanup() {
	local status=$?
	trap - EXIT INT TERM
	finish "$status"
}

on_int() {
	trap - EXIT INT TERM
	finish 130
}

on_term() {
	trap - EXIT INT TERM
	finish 143
}

trap cleanup EXIT
trap on_int INT
trap on_term TERM

mkdir -p "$test_root/home/.config" "$test_root/tmp" "$test_root/cache/npm"
touch "$test_root/npm-userconfig" "$test_root/npm-globalconfig"

tmux_parent=/tmp
if [[ ! -w "$tmux_parent" && "${PREFIX-}" == /* ]]; then
	tmux_parent="$PREFIX/tmp"
fi
readonly tmux_parent
tmux_tmpdir="$test_root/tmp"

# tmux resolves symlinks before binding. Keep a long caller-chosen TMPDIR for other files.
if [[ -w "$tmux_parent" ]] && (
	export LC_ALL=C
	socket="$(cd "$tmux_tmpdir" && pwd -P)/tmux-$UID/default"
	(( ${#socket} >= 96 ))
); then
	tmux_tmpdir="$(mktemp -d "$tmux_parent/pi-tmux.XXXXXX")"
fi
readonly tmux_tmpdir

# Start from an empty environment and allow only required platform and test settings.
test_env=(
	"PATH=$node_bin:$PATH"
	"PWD=$PWD"
	"HOME=$test_root/home"
	"USERPROFILE=$test_root/home"
	"TMPDIR=$test_root/tmp"
	# env -i drops the caller's TMUX. tmux uses its own socket root, not TMPDIR.
	"TMUX_TMPDIR=$tmux_tmpdir"
	"TMP=$test_root/tmp"
	"TEMP=$test_root/tmp"
	"XDG_CONFIG_HOME=$test_root/home/.config"
	"XDG_CACHE_HOME=$test_root/cache"
	"LANG=C"
	"LC_ALL=C"
	"TZ=UTC"
	"GIT_CONFIG_NOSYSTEM=1"
	"GIT_CONFIG_GLOBAL=/dev/null"
	"GIT_TERMINAL_PROMPT=0"
	"GIT_ASKPASS=$git_askpass"
	"GIT_EDITOR=true"
	"GIT_SEQUENCE_EDITOR=true"
	"NPM_CONFIG_USERCONFIG=$test_root/npm-userconfig"
	"NPM_CONFIG_GLOBALCONFIG=$test_root/npm-globalconfig"
	"NPM_CONFIG_CACHE=$test_root/cache/npm"
	"PI_NO_LOCAL_LLM=1"
	"AWS_EC2_METADATA_DISABLED=true"
)

# Native Windows needs these inherited values to launch child processes.
for name in SystemRoot SYSTEMROOT WINDIR COMSPEC PATHEXT; do
	value="${!name-}"
	[[ -z "$value" ]] || test_env+=("$name=$value")
done

# Termux needs its native exec wrapper and shell even inside the isolated home.
if [[ "$($real_node -p 'process.platform')" == android ]]; then
	for name in PREFIX LD_PRELOAD; do
		value="${!name-}"
		[[ -z "$value" ]] || test_env+=("$name=$value")
	done
	if [[ "${PREFIX-}" != /* ]]; then
		echo "Termux requires an absolute PREFIX pointing to its native installation." >&2
		exit 1
	fi
	termux_bash="$PREFIX/bin/bash"
	if [[ ! -x "$termux_bash" ]]; then
		echo "Termux requires executable Bash at $termux_bash; run pkg install bash and check PREFIX." >&2
		exit 1
	fi
	test_env+=("npm_config_script_shell=$termux_bash")
fi

# Trust extra certificates of proxies that inspect HTTPS (corporate proxies, sandboxes).
# Network tests fail with self-signed certificate errors without it.
value="${NODE_EXTRA_CA_CERTS-}"
[[ -z "$value" ]] || test_env+=("NODE_EXTRA_CA_CERTS=$value")

# The pi-env tests build their daemon with cargo, whose toolchains live under the real home.
test_env+=("RUSTUP_HOME=${RUSTUP_HOME:-$HOME/.rustup}" "CARGO_HOME=${CARGO_HOME:-$HOME/.cargo}")
# Their daemon build reuses a build of the same sources from the real home's cache (packages/env/scripts/build-daemon.mjs).
test_env+=("PI_ENV_DAEMON_CACHE=${PI_ENV_DAEMON_CACHE:-$HOME/.cache/pi-env-daemon}")

# Node's compile cache for this run, removed with it: the hundreds of processes the suites start (test workers, the
# servers and workers tests fork) load the same thousands of source files, compiled again by each without it. A cache
# kept across runs would also keep every run's temporary worker bundles. NODE_DISABLE_COMPILE_CACHE=1 turns it off.
if [[ "${NODE_DISABLE_COMPILE_CACHE-}" == 1 ]]; then
	test_env+=("NODE_DISABLE_COMPILE_CACHE=1")
else
	test_env+=("NODE_COMPILE_CACHE=$test_root/cache/node-compile")
fi

# Explicit test inputs only; never inherit provider keys or runtime/session state.
for name in CI GITHUB_ACTIONS PI_TEST_CLI; do
	value="${!name-}"
	[[ -z "$value" ]] || test_env+=("$name=$value")
done
if [[ ${PI_TEST_COMPILED_CLI+x} ]]; then
	test_env+=("PI_TEST_COMPILED_CLI=$PI_TEST_COMPILED_CLI")
fi

echo "Running tests without API keys in isolated home: $test_root/home"
script_dir="$(cd "$(dirname "$0")/scripts" && pwd)"
if [[ -t 0 || -t 1 || -t 2 ]]; then
	stream_mode="tty"
else
	stream_mode="pipe"
fi
if [[ ${#command[@]} -gt 0 ]]; then
	run_mode=focused
else
	run_mode=full
	command=("$real_npm")
fi
exec env -i "${test_env[@]}" NODE_DISABLE_COMPILE_CACHE=1 "$real_node" "$script_dir/test-runner-exec.mjs" \
	"$stream_mode" "$test_root" "$temp_parent" "$tmux_tmpdir" "$tmux_parent" "$run_mode" "${command[@]}"
