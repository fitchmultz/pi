#!/usr/bin/env bash

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source_file="$script_dir/src/darwin-platform.m"

if [[ -n "${CC:-}" ]]; then
    compiler="$CC"
elif [[ "$(uname -s)" == "Darwin" ]] && command -v xcrun >/dev/null 2>&1; then
    compiler="$(xcrun --find clang)"
else
    compiler="clang"
fi

if ! command -v "$compiler" >/dev/null 2>&1; then
    echo "Darwin C compiler not found: $compiler" >&2
    exit 1
fi

sdk_flags=()
if [[ -n "${SDKROOT:-}" ]]; then
    if [[ ! -d "$SDKROOT" ]]; then
        echo "SDKROOT does not exist: $SDKROOT" >&2
        exit 1
    fi
    sdk_flags=(-isysroot "$SDKROOT" "-F$SDKROOT/System/Library/Frameworks")
elif [[ "$(uname -s)" == "Darwin" ]]; then
    sdkroot="$(xcrun --sdk macosx --show-sdk-path)"
    sdk_flags=(-isysroot "$sdkroot" "-F$sdkroot/System/Library/Frameworks")
fi

temporary_dir="$(mktemp -d "${TMPDIR:-/tmp}/pi-tui-darwin.XXXXXX")"
compiler_pid=
cleanup() {
    local status=$? cleanup_status=0
    trap '' INT TERM
    trap - EXIT
    if [[ -n "$compiler_pid" ]]; then
        kill -TERM -- "-$compiler_pid" 2>/dev/null || kill -TERM "$compiler_pid" 2>/dev/null || :
        wait "$compiler_pid" 2>/dev/null || :
    fi
    rm -rf "$temporary_dir" || cleanup_status=$?
    status=$((status != 0 ? status : cleanup_status))
    trap - INT TERM
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

build() {
    local arch="$1"
    local target="$2"
    local output_dir="$script_dir/prebuilds/darwin-$arch"
    local temporary_output="$temporary_dir/darwin-$arch/darwin-platform.node"

    mkdir -p "$(dirname "$temporary_output")"
    set -m # Keep the compiler, linker and LTO workers in one interruptible group.
    "$compiler" \
        -std=c23 -fobjc-arc -fobjc-arc-exceptions \
        -Wall -Wextra -Werror -Wpedantic -Wswitch-enum -Wformat=2 -Wmissing-prototypes -Wundef \
        -Wconversion -Wsign-conversion -Wshadow \
        -Oz \
        -flto \
        -fvisibility=hidden \
        "--target=$target" \
        "${sdk_flags[@]}" \
        -bundle \
        -undefined dynamic_lookup \
        -Wl,-dead_strip \
        -Wl,-x \
        -framework AppKit \
        -framework CoreGraphics \
        -framework Foundation \
        "$source_file" \
        -o "$temporary_output" &
    compiler_pid=$!
    set +m
    wait "$compiler_pid"
    compiler_pid=

    mkdir -p "$output_dir"
    install -m 755 "$temporary_output" "$output_dir/darwin-platform.node"
    echo "Built $output_dir/darwin-platform.node"
}

build arm64 arm64-apple-macos11.0
