#!/usr/bin/env bash

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
compiler="${CC:-cc}"

if [[ "$(uname -s)" != "Linux" ]]; then
    echo "Linux native helpers must be built on Linux" >&2
    exit 1
fi

# Check the actual linked object, including symbol versions and program headers.
verify_elf() {
    local file=$1 arch=$2 libc=$3 report machine musl
    report="$(LC_ALL=C readelf -W -h -l -d --version-info "$file")"
    case "$arch" in
        arm64) machine=AArch64; musl=aarch64 ;;
        x64) machine="Advanced Micro Devices X86-64"; musl=x86_64 ;;
    esac
    if ! awk -v machine="$machine" -v libc="$libc" -v musl="libc.musl-$musl.so.1" '
        function valid_alignment(hex,    align) {
            # A power of two has one set bit. Check before conversion to avoid rounding ELF64 values.
            if (!sub(/^0[xX]0*/, "", hex) || length(hex) > 16 || hex !~ /^[1248]0*$/) return 0
            align = substr(hex, 1, 1) * 16 ^ (length(hex) - 1)
            return align >= 65536 && align % 65536 == 0
        }
        /Machine:/ && index($0, machine) { correct_machine = 1 }
        $1 == "INTERP" { bad = 1 }
        $1 == "GNU_STACK" {
            stacks++
            if (NF != 8 || $7 != "RW") bad = 1
        }
        $1 == "GNU_RELRO" { relro = 1 }
        $1 == "LOAD" {
            loads++
            if (machine == "AArch64" && !valid_alignment($NF)) bad = 1
        }
        /NEEDED/ {
            if ($NF == "[libc.so.6]") gnu_needed = 1
            if (index($NF, "[libc.musl-")) {
                if ($NF != "[" musl "]") bad = 1
                musl_needed = 1
            }
        }
        /GLIBC_/ {
            for (i = 1; i <= NF; i++) {
                if ($i !~ /^GLIBC_/) continue
                versions++
                if ($i !~ /^GLIBC_2\.[0-9]+(\.[0-9]+)?$/) bad = 1
                split($i, version, ".")
                if (version[2] + 0 > 28 || (version[2] + 0 == 28 && version[3] + 0 > 0)) bad = 1
            }
        }
        END {
            if (!correct_machine || !loads || stacks != 1 || !relro || bad) exit 1
            if (libc == "gnu") exit !(gnu_needed && versions && !musl_needed)
            exit !(musl_needed && !versions && !gnu_needed)
        }
    ' <<< "$report"; then
        printf 'Invalid Linux %s-%s prebuild: %s\n%s\n' "$arch" "$libc" "$file" "$report" >&2
        return 1
    fi
    printf 'Verified %s (%s-%s)\n' "$file" "$arch" "$libc"
}

if [[ "${1:-}" == --verify ]]; then
    for arch in x64 arm64; do
        for libc in gnu musl; do
            verify_elf "$script_dir/prebuilds/linux-$arch-$libc/linux-platform-x11.node" "$arch" "$libc"
        done
    done
    exit 0
fi

if ! command -v "$compiler" >/dev/null 2>&1; then
    echo "Linux C compiler not found: $compiler" >&2
    exit 1
fi
# Ask the target compiler, not the build host: CC may be a cross-compiler.
defines="$("$compiler" -std=c23 -dM -E -x c - <<< '#include <features.h>')"
case "$defines" in
    *"define __x86_64__ "*) arch=x64 ;;
    *"define __aarch64__ "*) arch=arm64 ;;
    *) echo "Unsupported Linux compiler target" >&2; exit 1 ;;
esac
libc=musl
if [[ "$defines" == *"define __GLIBC__ "* ]]; then libc=gnu; fi
build_dir="$(mktemp -d "${TMPDIR:-/tmp}/pi-tui-linux.XXXXXX")"
compiler_pid=
cleanup() {
    local status=$? cleanup_status=0
    trap '' INT TERM
    trap - EXIT
    if [[ -n "$compiler_pid" ]]; then
        kill -TERM -- "-$compiler_pid" 2>/dev/null || kill -TERM "$compiler_pid" 2>/dev/null || :
        wait "$compiler_pid" 2>/dev/null || :
    fi
    rm -rf "$build_dir" || cleanup_status=$?
    status=$((status != 0 ? status : cleanup_status))
    trap - INT TERM
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf '{ global: napi_register_module_v1; local: *; };\n' > "$build_dir/exports.map"
common_flags=(
    -std=c23
    -D_GNU_SOURCE # glibc 2.28 hides RTLD_DEFAULT in strict POSIX mode.
    -Wall
    -Wextra
    -Werror
    -Wpedantic
    -Wswitch-enum
    -Wformat=2
    -Wmissing-prototypes
    -Wundef
    -Wconversion
    -Wsign-conversion
    -Wshadow
    -Os
    -flto
    -fPIC
    -pthread
    -fvisibility=hidden
    -fstack-protector-strong
    -shared
    "-Wl,--version-script=$build_dir/exports.map"
    "-Wl,-z,defs"
    "-Wl,-O2"
    "-Wl,--gc-sections"
    # A timed-out private thread may outlive the Node environment that loaded us.
    "-Wl,-z,nodelete"
    "-Wl,-z,noexecstack"
    "-Wl,-z,relro"
    "-Wl,-z,now"
    "-Wl,-s"
)
if [[ "$arch" == arm64 ]]; then
    common_flags+=("-Wl,-z,max-page-size=65536" -mno-outline-atomics)
fi

x11_output="$build_dir/linux-platform-x11.node"
set -m # Keep the compiler, linker and LTO workers in one interruptible group.
"$compiler" "${common_flags[@]}" \
    "$script_dir/src/linux-platform-x11.c" \
    -lpthread -ldl -lxcb -lXau -lXdmcp \
    -o "$x11_output" &
compiler_pid=$!
set +m
wait "$compiler_pid"
compiler_pid=

verify_elf "$x11_output" "$arch" "$libc"
output_dir="$script_dir/prebuilds/linux-$arch-$libc"
mkdir -p "$output_dir"
install -m 0644 "$x11_output" "$output_dir/linux-platform-x11.node"
printf 'Built %s\n' "$output_dir/linux-platform-x11.node"
