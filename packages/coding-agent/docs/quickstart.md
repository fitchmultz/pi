# Quickstart

Pi runs in your terminal and works with files on your machine. To use it, you need access to a model through a supported provider. This can be a subscription, an API key, or a local model.

This fork supports Apple Silicon macOS and Linux (x64/arm64). For Android, read [Termux Setup](termux.md). Windows and Intel macOS are not supported or tested.

## 1. Install Pi

This checkout is the fitchmultz/pi fork. Use the immutable fork installer below
or the [Termux fork instructions](termux.md#install-the-fork). For the official
distribution, see [Upstream installation](#upstream-installation).

### Fork installation

For the fitchmultz/pi fork, use an immutable release rather than an ordinary npm
package directory. This supports Apple Silicon macOS (arm64), Linux (arm64/x64), and
[Termux](termux.md#install-the-fork) with Node.js 22.23.5+, 24.22.3+, or 26.13.1+ on those release lines,
npm installed alongside Node, Git, bash, tar, gzip, and tmux. These minimums include the
[November 2026 security fixes](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases).

From a fork checkout, install dependencies without lifecycle scripts, hydrate the
model-data snapshot, then build and validate an exact commit:

```bash
git clone https://github.com/fitchmultz/pi.git
cd pi
npm ci --ignore-scripts
npm run hydrate:model-data
selector="$(npm root -g)/@earendil-works/pi-coding-agent"
node scripts/install-fork.mjs --ref HEAD --selector "$selector"
ln -s "$selector/dist/bundle/cli.js" "$(npm prefix -g)/bin/pi"
```

The selector and `pi` link locations must be writable. These commands are for
initial setup with unused locations: the installer refuses to replace a real
package directory, and `ln -s` refuses to overwrite an existing executable.
Do not point `pi` directly at a release; it must follow the package selector.

After setup, update without keeping a checkout and inspect the selected build:

```bash
pi update
pi --build-info
```

Self-update commands recognize the fork receipt and follow fork main. An explicit
`PI_SELF_UPDATE_COMMAND` or `selfUpdateCommand` takes precedence. Use
`pi update --fork` to select the fork updater explicitly.

On a fork installation, `/changelog` lists upstream releases from `CHANGELOG.md`,
then the `[Unreleased]` entries from the coding agent's [FORK_CHANGELOG.md](../FORK_CHANGELOG.md)
under "Fork changes". The first new session after an update to another fork commit shows them
once under "What's New", or as a one-line notice with `collapseChangelog`. Relative
links in these entries open the fork repository at the installed commit.

Before fetching or building, the updater checks remote `main` against the active
release receipt's commit, Node version, platform, and architecture, and skips if
they already match unless `--force` is passed. When a build is needed, it fetches
and pins fork main, hydrates model data in an isolated home, then uses the
installer to build, validate, and atomically select the release under
`~/.local/share/pi-fork/releases`. If `<release>/fork-release.json` is missing
(such as a pre-receipt release or after deleting a damaged receipt),
`pi update --fork` builds and activates a fresh release, whereas an unreadable or
invalid receipt fails closed until repaired or deleted. It does not edit
settings, credentials, extensions, or sessions. Running sessions keep their
runtime until a full relaunch or a [managed restart](restart.md).

After a build and activation, including `--force` rebuilds on the same commit, the
updater runs the installer's `--prune --keep 5` on the same store. This removes
owned releases older than the newest five validated releases. It keeps the selected
release, `<selector>.previous`, legacy releases and releases that `lsof` or `ps` show
in use. Fork CLI and SDK processes keep their release receipt open so `lsof` detects
JavaScript-only runtimes. Relaunch or restart sessions from older releases to gain
this protection. Avoid directly launching an old release while pruning is in progress.
Cleanup requires working `lsof` and `ps` commands. Missing tools or cleanup failures
print a warning without failing the update. Rerun `pi update --fork --force` to
retry cleanup on the same commit, or the next `pi update --fork` that builds a new
commit retries cleanup.

`pi update --fork` accepts upstream catalog removals and prints every removed model
ID. Older fork installations may still refuse them: use the printed
`--activate <identity> --accept-model-removals` command from a current fork checkout,
then relaunch Pi to load the updated updater.

The installer also supports `--stage`, `--activate <identity>`, and
`--rollback <identity>`; pass the same `--selector` and `--releases` for each operation.
The prior package target is preserved as `<selector>.previous`.

Normal install/activation compares frozen provider/model IDs before changing either link.
Catalog losses refuse selection and leave the validated candidate staged. If removals are
intentional, review them and run the printed `--activate <identity> --accept-model-removals`
command from a fork checkout. Explicit `--rollback` skips only the catalog downgrade check;
missing or invalid catalogs otherwise fail closed. Comparison does not regenerate model data.
Run `node scripts/install-fork.mjs --help` for options and pruning safeguards.

Updates, staging, activation, rollback, and pruning share `<selector>.lock`.
Concurrent mutations fail rather than using stale protection snapshots. Locks are
not stolen based on age: after an unclean termination, remove an abandoned lock
directory only after confirming every updater/installer using that selector has
stopped.

Each release store has one owning selector, recorded as a canonical path in
`.owner-selector`. A store without that file (including existing fork stores) is
adopted by the first mutation; its releases are preserved. Other selectors are
refused, even for staging or pruning. Use a separate `--releases` directory for
another selector. `pi update --fork` uses the unchanged default store above and
refuses it if another selector owns it.

Only newly installed releases receive an ownership stamp in their receipt.
Pruning requires that stamp to match the store's owner; existing releases are
never assigned to the first claimant, even when reused or activated.
Legacy releases are kept until removed by hand.

Dependency installs and packing use an isolated environment and an empty temporary
npm global configuration, not the native Node prefix's registry credentials or
ambient provider keys and `NODE_OPTIONS`.

The updater keeps a bare Git repository in `~/.cache/pi-fork/source.git` so later
updates can download just the changes. This must be a private directory owned by
your user account, not a symlink. Each update uses a fresh temporary checkout
with only the installer's dependencies. The full build dependencies are installed
once, in the isolated release build.

The updater and installer also cache dependencies in `~/.cache/pi-fork`; pass the installer
`--cache-dir` to use another directory. The `npm-cache/`, `npm-logs/`, and (on Termux x64)
`termux-compiler/` directories must be private. Existing directories with broader
permissions are rejected without changing them. `npm-cache/` is a shared npm cache, so a
retry reuses packages that match the lockfile's integrity hashes instead of downloading them
again. On Termux x64, `termux-compiler/<key>/tsc` caches a rebuilt TypeScript compiler across
updates and replaces older cached compiler entries after each rebuild. Each update or
install attempt writes debug logs to its own `npm-logs/<attempt>` directory, so
the log path npm prints after a failure stays readable. These logs are not rotated,
so overlapping installs and nested build steps cannot delete each other's logs. A
successful attempt removes its log directory, or warns if it cannot. Failed attempts
keep theirs until you delete them. npm redacts secrets on a best-effort basis, so
check logs for sensitive data before sharing them. Nothing prunes `npm-cache/` or
`npm-logs/` automatically. When no update or installation is running, you can delete
`source.git/`, `npm-logs/`, `termux-compiler/`, or the whole `~/.cache/pi-fork` directory; the next run
recreates it and rebuilds or downloads what it needs.

### Restore the fork after an npm replacement

An explicit npm installation of `@earendil-works/pi-coding-agent` can replace the
fork selector with a real package directory. The immutable releases remain in
`~/.local/share/pi-fork/releases`. Native activation requires a symlink or an unused
selector path, so move the replacement directory aside first.

1. Find the selector and an existing validated release. On Termux, use the selector
   from [Termux setup](termux.md#install-the-fork). For a custom release store, use
   its original path.

   ```bash
   selector="$(npm root -g)/@earendil-works/pi-coding-agent"
   releases="$HOME/.local/share/pi-fork/releases"
   ls -ld "$selector"
   ls "$releases"
   ```

2. Confirm that the selector is now a directory, not a symlink. Set `identity` to
   the directory name of the release you want to restore, then run these commands
   from a fork checkout with dependencies installed:

   ```bash
   identity="<existing-release-identity>"
   backup="$(mktemp -d "${TMPDIR:-/tmp}/pi-upstream-recovery.XXXXXX")"
   mv "$selector" "$backup/package"
   node scripts/install-fork.mjs --activate "$identity" \
     --selector "$selector" --releases "$releases"
   printf 'Replacement package kept at %s\n' "$backup/package"
   readlink "$selector"
   node -p 'JSON.stringify(require(process.argv[1]), null, 2)' \
     "$releases/$identity/fork-release.json"
   ```

3. Verify that the selector points into the chosen release and that the receipt's
   `commit` is the one you intended to restore, then relaunch Pi. Releases that
   support `pi --build-info` also report this receipt and the running package path.
   Keep the replacement package until verification succeeds. Configuration,
   credentials, and sessions stay in `~/.pi/agent/`.

### Upstream installation

The following commands install official upstream Pi rather than this fork.

Install Pi with the installer on macOS, Linux, or Windows:

```bash tab="macOS / Linux"
curl -fsSL https://pi.dev/install.sh | sh
```

```powershell tab="Windows"
powershell -c "irm https://pi.dev/install.ps1 | iex"
```

Both installers pin all dependencies and update Pi with `pi update`. Alternatively,
install Pi from npm, which does not pin transitive dependencies. Use a patched
Node.js release: 22.23.5+ (22.x), 24.22.3+ (24.x), or >=26.13.1:

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

Pi does not require dependency lifecycle scripts for a normal npm installation.

With Nix on macOS or Linux, install the latest release from Pi's flake. Nix builds Pi from source:

```bash
nix profile add github:earendil-works/pi/stable
```

Older Nix versions use `nix profile install` instead. Update with `nix profile upgrade pi`; `pi update` cannot update a Nix installation. To pin a release, use a tag such as `github:earendil-works/pi/v1.0.0`.

Verify the installation:

```bash
pi --version
```

## 2. Start Pi

Change to the folder you want Pi to work with, then start it:

```bash
cd /path/to/folder
pi
```

The working folder helps Pi discover relevant files, instructions, and configuration. Pi also uses it to group saved sessions.

<p align="center"><img src="images/interactive-mode.png" alt="Pi running in a terminal with a conversation, input editor, and status footer" width="750"></p>

The interface shows your conversation, an editor for prompts and commands, and a footer with the current folder, model, and session status. See [Use Pi in the terminal](usage.md) to learn how to add files, run commands, direct ongoing work, and manage results.

## 3. Choose a model

A **model** generates Pi's responses. A **provider** is the service or account Pi uses to access that model.

In Pi, run:

```text
/login
```

Choose a provider, then follow the prompts to use a subscription or store an API key. Run `/model` afterward if you want to select a different available model.

See [Choose a model and provider](models.md) for supported providers, environment-variable authentication, local models, and custom endpoints.

## 4. Give Pi a task

Pi shows each file read, search, command, and edit it performs. It does not ask before every tool call.

Enter a task that matches your work, for example:

```text
Summarize @meeting-notes.md and save the action items to action-items.md.
```

```text
Explain how this repository is structured and how to run its checks.
```

```text
Compare @previous.csv with @current.csv and summarize the important changes.
```

Type `@` in the editor to search for a file instead of entering its full path. When Pi finishes, review its response and any changed files. Use version control or backups for important work. For untrusted or unattended work, use a container or another sandbox. See [Security](security.md).

## Continue later

Pi saves sessions automatically. Exit Pi, then resume the most recent session for the same working folder with:

```bash
pi --continue
```

Use `/resume` to choose another saved session. See [Continue or branch a session](sessions.md) for session naming, branching, compaction, export, and sharing.

## Next steps

- [Use Pi interactively](usage.md) to learn input, commands, shortcuts, and queued messages.
- [Add instructions](configuration.md#context-files) that Pi should follow whenever it works in a folder.
- [Choose a model and provider](models.md).

### Choose how to customize Pi

Start with the least powerful mechanism that meets your need:

| Need | Start with |
|---|---|
| Give Pi persistent instructions for a folder | [`AGENTS.md`](configuration.md#context-files) |
| Reuse a prompt from the `/` menu | [Prompt template](prompt-templates.md) |
| Add task-specific instructions and supporting files | [Skill](skills.md) |
| Add executable tools, commands, or event handlers | [Extension](extensions.md) |
| Build a custom terminal component | [Terminal UI](tui.md) |
| Connect an unsupported model service | [Custom provider](custom-provider.md) |
| Install or distribute several resources | [Pi package](packages.md) |

## Uninstall Pi

If you installed Pi with npm, run:

```bash
npm uninstall -g @earendil-works/pi-coding-agent
```

If you used the installer, run it again and choose **Uninstall Pi**:

```bash
curl -fsSL https://pi.dev/install.sh | sh
```

If you installed Pi with Nix, run:

```bash
nix profile remove pi
```

None of these methods removes configuration, credentials, sessions, or installed Pi packages from `~/.pi/agent/`.
