# Linux clipboard helper

Provides asynchronous X11 text and image reads using `libxcb.so.1`, `libXau.so.6` and `libXdmcp.so.6`. On timeout the worker shuts down the X11 socket so a stalled handshake cannot block later reads.

Each architecture (x64 and arm64) ships separate `linux-<arch>-gnu` and `linux-<arch>-musl` addons. Node's [diagnostic report](https://nodejs.org/api/report.html) identifies glibc via `header.glibcVersionRuntime`. Android and Termux use command fallbacks.

Coding-agent falls back to command-line tools when native reads are unavailable. Wayland reads use `wl-paste`; all Linux writes use the existing command-line or terminal clipboard paths.

## Building

Use a C23 compiler (Clang 19+ or GCC 14+), an LTO-capable linker, GNU `readelf` and the XCB, Xau and Xdmcp development headers. Run from the repository root for each target. `CC` can name a cross-compiler wrapper that supplies the target triple and sysroot. The build checks the linked ELF before installing the addon.

```sh
npm --prefix packages/tui run build:native:linux
packages/tui/native/linux/build.sh --verify
```

The shipped builds use Clang 19.1.7 and LLD with Rocky Linux 8.10 (glibc 2.28, the [Node Linux floor](https://github.com/nodejs/node/blob/v26.x/BUILDING.md#supported-platforms)) and Alpine 3.22 (musl 1.2.5) sysroots. Do not build the GNU variants against a newer host libc. The glibc import ceiling is `GLIBC_2.28`; both current binaries require at most `GLIBC_2.17`. Musl targets link to the architecture-specific `libc.musl-*.so.1` without glibc symbols. All arm64 load segments support 64 KiB pages.

Both architectures were tested against those runtime libraries with real Node X11 text and image reads (x64 native, arm64 via QEMU). For a release, repeat those reads on each target and inspect `readelf -W -l -d --version-info` for each `.node`.

## Testing

Install the build dependencies plus the compiler's ASan/UBSan and TSan runtimes, `pkg-config`, `Xvfb`, and `xclip`, then run from `packages/tui`:

```sh
node --test test/native-clipboard-linux.test.ts
```

The suite tests the optimized Node addons and shipped host prebuild on isolated X11 displays. It also runs Clang static analysis when installed. Missing X11 prerequisites skip local tests but fail Linux CI.

Standalone C23 executables run under ASan/UBSan with leak detection and, separately, TSan. They exercise concurrent XDM-authenticated reads, N-API callbacks, worker contention, timeouts, and recovery without loading TSan into uninstrumented V8. Node 26+ also runs the addon suite under ASan/UBSan with leak detection. Node 24 has an [OpenSSL startup leak](https://github.com/nodejs/node/commit/3bdd2a95b2) even with no addon loaded.
