#!/usr/bin/env bash
#
# Build pi binaries for all platforms locally.
#
# Usage:
#   ./scripts/build-binaries.sh [--skip-install] [--skip-build] [--offline-model-data] [--no-archive] [--platform <platform>] [--out <dir>]
#
# Options:
#   --skip-install       Skip npm ci
#   --skip-build         Skip the package build
#   --offline-model-data Build with bundled model data instead of refreshing it
#   --no-archive         Skip creating and re-extracting release .tar.gz archives
#   --platform <name>    Build only for specified platform (darwin-arm64, linux-x64, linux-arm64)
#   --out <dir>          Output directory (default: packages/coding-agent/binaries)
#
# Output:
#   packages/coding-agent/binaries/
#     pi-darwin-arm64.tar.gz
#     pi-linux-x64.tar.gz
#     pi-linux-arm64.tar.gz

set -euo pipefail

cd "$(dirname "$0")/.."

SKIP_INSTALL=false
SKIP_BUILD=false
OFFLINE_MODEL_DATA=false
NO_ARCHIVE=false
PLATFORM=""
OUTPUT_DIR=""

while [[ $# -gt 0 ]]; do
    case $1 in
        -h|--help)
            printf '%s\n' \
                'Usage: ./scripts/build-binaries.sh [options]' \
                '--skip-install       Skip npm ci' \
                '--skip-build         Skip the package build' \
                '--offline-model-data Use bundled model data' \
                '--no-archive         Skip creating and re-extracting .tar.gz archives' \
                '--platform <name>    Build darwin-arm64, linux-x64, or linux-arm64' \
                '--out <dir>          Output directory (its contents are replaced)' \
                'Example: ./scripts/build-binaries.sh --platform darwin-arm64 --offline-model-data' \
                'Exit codes: 0 success, 1 invalid options, otherwise the failed command status.'
            exit 0
            ;;
        --skip-install)
            SKIP_INSTALL=true
            shift
            ;;
        --skip-build)
            SKIP_BUILD=true
            shift
            ;;
        --offline-model-data)
            OFFLINE_MODEL_DATA=true
            shift
            ;;
        --no-archive)
            NO_ARCHIVE=true
            shift
            ;;
        --platform)
            [[ $# -ge 2 && -n "$2" ]] || { echo "--platform requires a value" >&2; exit 1; }
            PLATFORM="$2"
            shift 2
            ;;
        --out)
            [[ $# -ge 2 && -n "$2" ]] || { echo "--out requires a value" >&2; exit 1; }
            OUTPUT_DIR="$2"
            shift 2
            ;;
        *)
            echo "Unknown option: $1"
            exit 1
            ;;
    esac
done

# Validate platform if specified
if [[ -n "$PLATFORM" ]]; then
    case "$PLATFORM" in
        darwin-arm64|linux-x64|linux-arm64)
            ;;
        *)
            echo "Invalid platform: $PLATFORM"
            echo "Valid platforms: darwin-arm64, linux-x64, linux-arm64"
            exit 1
            ;;
    esac
fi

if [[ -z "$OUTPUT_DIR" ]]; then
    OUTPUT_DIR="packages/coding-agent/binaries"
fi
if [[ "$OUTPUT_DIR" != /* ]]; then
    OUTPUT_DIR="$(pwd)/$OUTPUT_DIR"
fi

if [[ "$SKIP_INSTALL" == "false" ]]; then
    echo "==> Installing dependencies..."
    npm ci --ignore-scripts
else
    echo "==> Skipping npm ci (--skip-install)"
fi

if [[ "$SKIP_BUILD" == "false" ]]; then
    if [[ "$OFFLINE_MODEL_DATA" == "true" ]]; then
        echo "==> Building all packages with bundled model data..."
        npm run build:offline
    else
        echo "==> Generating live model catalog and building all packages..."
        npm run generate:models
        npm run build:offline
    fi
else
    echo "==> Skipping package build (--skip-build)"
fi

echo "==> Building binaries..."
cd packages/coding-agent

# Clean previous builds
rm -rf "$OUTPUT_DIR"

# Determine which platforms to build
if [[ -n "$PLATFORM" ]]; then
    PLATFORMS=("$PLATFORM")
else
    PLATFORMS=(darwin-arm64 linux-x64 linux-arm64)
fi

for platform in "${PLATFORMS[@]}"; do
    mkdir -p "$OUTPUT_DIR/$platform"
    echo "Building for $platform..."
    bun_target="bun-$platform"
    if [[ "$platform" == *-x64 ]]; then
        bun_target="${bun_target}-baseline"
    fi

    # Bun compiled executables only embed worker scripts when they are passed as
    # explicit build entrypoints. Bun places them at their path relative to the
    # common directory of all entrypoints, so the main entry must stay in dist/
    # for the worker specifiers in the runtime to resolve.
    #
    # Disable cwd bunfig.toml autoload so project preload scripts cannot crash the
    # standalone binary before pi starts (see #7684). Disable cwd .env autoload so
    # project env files do not leak into pi's environment (see #10473). Enable
    # package.json autoload so extension dependencies resolve through their
    # package.json main/exports entries instead of only a root index.* (see #12012).
    bun build --compile --no-compile-autoload-bunfig --no-compile-autoload-dotenv --compile-autoload-package-json --target="$bun_target" ./dist/bun/cli.js ./src/utils/image-resize-worker.ts ./src/extensions/codemode/worker.ts --outfile "$OUTPUT_DIR/$platform/pi"
done

echo "==> Creating release archives..."

# Copy shared files to each platform directory
for platform in "${PLATFORMS[@]}"; do
    cp package.json "$OUTPUT_DIR/$platform/"
    cp README.md "$OUTPUT_DIR/$platform/"
    cp CHANGELOG.md FORK_CHANGELOG.md "$OUTPUT_DIR/$platform/"
    cp ../../node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm "$OUTPUT_DIR/$platform/"
    mkdir -p "$OUTPUT_DIR/$platform/theme"
    cp dist/modes/interactive/theme/*.json "$OUTPUT_DIR/$platform/theme/"
    mkdir -p "$OUTPUT_DIR/$platform/assets"
    cp dist/modes/interactive/assets/* "$OUTPUT_DIR/$platform/assets/"
    cp -R dist/core/export-html "$OUTPUT_DIR/$platform/"
    cp -R docs "$OUTPUT_DIR/$platform/"
    cp -R examples "$OUTPUT_DIR/$platform/"

    # Copy the selected architecture's native platform helpers next to the executable.
    native_path="native/${platform%-*}/prebuilds"
    mkdir -p "$OUTPUT_DIR/$platform/$native_path"
    if [[ "$platform" == linux-* ]]; then
        cp -R "../tui/$native_path/$platform-"{gnu,musl} "$OUTPUT_DIR/$platform/$native_path/"
    else
        cp -R "../tui/$native_path/$platform" "$OUTPUT_DIR/$platform/$native_path/"
    fi
done

if [[ "$NO_ARCHIVE" == "false" ]]; then
    # Create archives
    cd "$OUTPUT_DIR"

    cleanup() {
        local status=$?
        trap '' INT TERM
        trap - EXIT
        if [[ -n "$child_pid" ]]; then
            kill -TERM -- "-$child_pid" 2>/dev/null || kill -TERM "$child_pid" 2>/dev/null || :
            wait "$child_pid" 2>/dev/null || :
            child_pid=""
        fi
        if [[ -d pi && ! -e "$platform" ]]; then
            mv pi "$platform" || :
        fi
        if [[ -n "$temporary_archive" ]]; then
            rm -f "$temporary_archive"
        fi
        trap - INT TERM
        exit "$status"
    }

    for platform in "${PLATFORMS[@]}"; do
        # Use a wrapper directory for mise compatibility.
        echo "Creating pi-$platform.tar.gz..."
        (
            set -euo pipefail
            temporary_archive=""
            child_pid=""
            trap cleanup EXIT
            trap 'exit 130' INT
            trap 'exit 143' TERM

            temporary_archive="$(mktemp "./pi-$platform.tar.gz.XXXXXX")"
            mv "$platform" pi
            set -m
            tar -czf "$temporary_archive" pi &
            child_pid=$!
            set +m
            if wait "$child_pid"; then
                child_pid=""
            else
                tar_status=$?
                child_pid=""
                exit "$tar_status"
            fi
            mv pi "$platform"
            chmod '=rw' "$temporary_archive"
            mv "$temporary_archive" "pi-$platform.tar.gz"
            temporary_archive=""
        )
    done

    # Extract archives for easy local testing
    echo "==> Extracting archives for testing..."
    for platform in "${PLATFORMS[@]}"; do
        (
            set -euo pipefail
            rm -rf "$platform"
            tar -xzf "pi-$platform.tar.gz"
            mv pi "$platform"
        )
    done
fi

echo ""
echo "==> Build complete!"
if [[ "$NO_ARCHIVE" == "false" ]]; then
    echo "Archives available in $OUTPUT_DIR/"
    ls -lh -- ./*.tar.gz 2>/dev/null || true
fi
echo ""
echo "Extracted directories for testing:"
for platform in "${PLATFORMS[@]}"; do
    echo "  $OUTPUT_DIR/$platform/pi"
done
