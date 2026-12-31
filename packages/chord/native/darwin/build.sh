#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
output_dir="${1:-$script_dir}"
node_include="${NODE_INCLUDE_DIR:-$(node -p 'require("node:path").resolve(process.execPath, "../../include/node")')}"
compiler="${CC:-$(xcrun --find clang)}"
sdk="${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"
if [[ ! -f "$node_include/node_api.h" || ! -f "$node_include/uv.h" ]]; then
    echo "Node-API and libuv headers not found in $node_include (set NODE_INCLUDE_DIR)" >&2
    exit 1
fi

flags=(
    -std=c23 --target=arm64-apple-macos11.0 -isysroot "$sdk"
    -Wall -Wextra -Werror -Wpedantic -Wswitch-enum -Wformat=2
    -Wmissing-prototypes -Wundef -Wconversion -Wsign-conversion -Wshadow
    -isystem "$node_include" -DNAPI_VERSION=8 -fvisibility=hidden -fstack-protector-strong
)
if [[ "${ANALYZE:-}" == 1 ]]; then
    exec "$compiler" "${flags[@]}" --analyze -Xanalyzer -analyzer-werror \
        "$script_dir/watch.c" -o /dev/null
fi

if [[ -n "${SANITIZE:-}" ]]; then
    flags+=(-O1 -g -fno-omit-frame-pointer -fno-sanitize-recover=all "-fsanitize=$SANITIZE")
else
    flags+=(-Oz -flto "-Wl,-dead_strip" "-Wl,-x")
fi

scratch="$(mktemp -d "${TMPDIR:-/tmp}/chord-vnode.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
name=watch-arm64.node
"$compiler" "${flags[@]}" -bundle -undefined dynamic_lookup "$script_dir/watch.c" -o "$scratch/$name"
# Apple ld ad-hoc signs arm64 Mach-O bundles by default.
mkdir -p "$output_dir"
install -m 755 "$scratch/$name" "$output_dir/$name"
