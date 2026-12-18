# Run Pi on Android with Termux

Pi runs on Android through [Termux](https://termux.dev/), a terminal emulator and Linux environment. Text input, file tools, and shell commands are supported. Pi can copy text through the terminal's OSC 52 clipboard support. Reading clipboard text requires Termux:API. Clipboard image paste is not supported.

## Before you begin

Install Termux from [GitHub or F-Droid](https://github.com/termux/termux-app#installation). Do not use the deprecated Google Play build.

[Termux:API](https://github.com/termux/termux-api#installation) is optional. Install it when you want Pi's clipboard-paste shortcut, clipboard readback, or shell access to Android device APIs.

## Install Pi

For fitchmultz/pi, follow [Install the fork](#install-the-fork). The steps below
install the official upstream npm package.

1. Update Termux packages:

   ```bash
   pkg update && pkg upgrade
   ```

2. Install Node.js and Git:

   ```bash
   pkg install nodejs git
   ```

3. Install Pi:

   ```bash
   npm install -g --ignore-scripts @earendil-works/pi-coding-agent
   ```

4. Verify the installation:

   ```bash
   pi --version
   ```

5. Open the folder you want to work in and start Pi:

   ```bash
   cd /path/to/working-folder
   pi
   ```

Continue with the main [Quickstart](quickstart.md#3-choose-a-model) to connect a model and run your first task.

### Install the fork

The fork's immutable installer and updater support Termux arm64/x64.
Install the build and validation tools:

```bash
pkg install nodejs git bash tar gzip tmux
```

Use Node.js 22.23.5+ (22.x), 24.22.3+ (24.x), or >=26.13.1 with its adjacent npm.
Update Node.js before running the fork updater; it does not update Node itself.
On arm64, npm installs the lockfile-pinned Android TypeScript compiler. No Go
toolchain is needed.

On x64, TypeScript does not ship an Android binary. Install Go >=1.27 and a C
compiler (`pkg install golang clang`) if Android blocks the pinned Linux
compiler's fanotify probe and no matching cached compiler exists. On that
specific failure the installer checks
`<cache-dir>/termux-compiler/<key>/tsc` (default
`~/.cache/pi-fork/termux-compiler/<key>/tsc`), where `<key>` covers the pinned
source commit, Go version, target OS/CPU, and build steps. On a cache hit it
copies the cached binary into place and still runs the version check. On a miss
it builds the package's pinned source commit for Android without patches, saves the
verified binary atomically to the cache, and removes older cached compiler
entries. You can remove `termux-compiler/` when no update or installation is
running. It never changes the root lockfile or runs dependency lifecycle scripts.

From a fork checkout, with unused selector and executable locations:

```bash
git clone https://github.com/fitchmultz/pi.git
cd pi
npm ci --ignore-scripts
npm run hydrate:model-data
selector="$HOME/.local/share/npm-global/lib/node_modules/@earendil-works/pi-coding-agent"
node scripts/install-fork.mjs --ref HEAD --selector "$selector"
mkdir -p "$HOME/.local/bin"
ln -s "$selector/dist/bundle/cli.js" "$HOME/.local/bin/pi"
export PATH="$HOME/.local/bin:$PATH"
```

Keep `~/.local/bin` on your shell's `PATH`. Do not replace the selector with a real
directory or point `pi` directly at a release. Once installed, run
`pi update` to fetch, pin, build, validate, and select latest fork main
without a local checkout. See [fork installation](quickstart.md#fork-installation)
for staging, rollback, and recovery after an npm replacement. `pi --build-info`
shows the exact fork commit and running package path. `pi update --fork` explicitly
selects the fork updater when a custom self-update command is configured.

Builds, consumer smoke tests, and `test.sh` retain Termux's `PREFIX` and
`LD_PRELOAD` exec wrapper while isolating home/configuration. npm scripts use the
native Termux Bash at `$PREFIX/bin/bash` rather than `/bin/sh` or a shell beside
Node. This also supports version-managed Node installations such as mise; keep
`PREFIX` set to the absolute native Termux installation path. The installer selects the prepared
compiler before `build:offline`; TypeScript API checks also use that compiler.

## Access Android shared storage

Termux cannot access shared Android storage until you grant permission. Run this once:

```bash
termux-setup-storage
```

After approval, Android shared storage is available under `/storage/emulated/0` and through the links Termux creates under `~/storage/`.

Only grant this permission when Pi should be able to access those files. Commands and tools running in Termux use the same storage permissions as the Termux process.

## Use clipboard commands

Pi tries `termux-clipboard-set` to copy text, then falls back to OSC 52 through its own terminal output if that command fails. Copying does not require Termux:API. OSC 52 delivery has no acknowledgement, so paste into another app to verify the copy.

Pi uses `termux-clipboard-get` for its clipboard-paste shortcut. Clipboard readback and direct shell use of the API commands require the Termux:API app and its command-line package:

```bash
pkg install termux-api
```

Verify the integration:

```bash
printf 'Pi clipboard test' | termux-clipboard-set
termux-clipboard-get
```

The second command should print `Pi clipboard test`.

The Termux clipboard API supports text only. Pi's clipboard-paste shortcut inserts that text into the editor but cannot attach clipboard images.

## Add Termux-specific instructions

Pi detects that it is running in Termux, but it cannot infer how you want it to interact with Android. Add only the environment details relevant to your work to `~/.pi/agent/AGENTS.md`:

````markdown
# Termux environment

- Pi runs in Termux on Android.
- Shared Android storage is under `/storage/emulated/0`.
- Open URLs with `termux-open-url "https://example.com"`.
- Open files with `termux-open <path>`.
- Do not access shared storage unless the task requires it.
````

Run `/reload` after changing the file during an active session.

## Troubleshooting

### Clipboard integration fails

Confirm that you installed both components:

1. The Termux:API Android app from the same source as Termux
2. The `termux-api` command-line package

Then run the clipboard verification commands above outside Pi. If they fail there, fix the Termux:API installation before retrying clipboard reads. Pi's copy command can still use OSC 52 without the API.

### Shared storage reports permission denied

Run `termux-setup-storage`, approve the Android permission request, and retry the path under `~/storage/` or `/storage/emulated/0`.

### Pi is not found after installation

Open a new Termux shell and run:

```bash
npm prefix -g
command -v pi
```

Confirm that the global npm binary directory is on `PATH`, then reinstall Pi if the package is missing.
