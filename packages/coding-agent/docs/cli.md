<a id="cli-and-modes-reference"></a>

# Command Line

This page documents Pi's built-in command-line commands and options. Run `pi --help` or append `--help` to a command for the exact interface in your installed version. The top-level help also includes options registered by loaded extensions.

```sh
pi [options] [--] [@files...] [messages...]
pi install <source> [options]
pi remove <source> [options]
pi uninstall <source> [options]
pi update [target...] [options]
pi list
pi config [options]
pi auth login <provider> [--api-key] [--no-browser]
pi auth logout <provider>
pi auth <check|print-api-key|print-bearer-token> [options]
pi mcp <add|remove|list|login|logout> [options]
pi restart [--message <text>] [-e <extension> ...] [--runtime <package-dir>]
```

<a id="modes"></a>

## Invocation and output

```sh
pi
pi --print "Summarize this repository"
git diff | pi --print "Review this change"
pi --mode json "Inspect this repository" > events.jsonl
```

With terminal stdin and stdout, Pi opens the terminal UI unless `--print`, `--mode json`, or `--mode rpc` selects another interface. When either stream is redirected and neither JSON nor RPC mode is selected, Pi uses print mode. See [CLI Integration](cli-integration.md) for choosing between interactive, print, JSON, RPC, and SDK integration.

| Input | Behavior |
|---|---|
| `message` | Provide an initial prompt |
| `@path` | Include a text file, [document](usage.md#ask-about-documents), image, [audio recording](usage.md#ask-about-audio) or [video](usage.md#ask-about-video) in the first prompt |
| Piped stdin | Prepend its contents to the first prompt |
| `--` | Stop option parsing so a prompt can begin with `-` |

Pi resolves `@path` from the current working directory. The working directory also controls project configuration, resource discovery, and session grouping.

`--print` controls whether Pi runs once and exits. `--mode` selects the output interface. `--mode text` does not force one-shot execution when stdin and stdout are terminals; use `--print` for that behavior.

| Option | Behavior |
|---|---|
| `-p`, `--print` | Run the supplied prompts, write the final assistant text to stdout, then exit |
| `--mode text` | Select text output; still open the terminal UI when stdin and stdout are terminals |
| `--mode json` | Run the supplied prompts, write JSONL events to stdout, then exit |
| `--mode rpc` | Read JSONL commands from stdin and write responses and events to stdout until shutdown |
| `--export <input> [output]` | Export a session file (`.jsonl`, `.json`, or `.gz`/`.zst` compressed) to HTML (default), JSON, or JSONL (optionally `.gz`/`.zst` compressed) and exit; derive the destination when `output` is omitted |
| `--max-size <size>` | With `--export`, keep the export lossless if it already fits; otherwise progressively shrink the largest images to fit `<size>` (e.g. `10MB`, `5MiB`) |

RPC mode rejects `@file` arguments. JSON and RPC modes reserve stdout for protocol records. See [JSON Event Stream](json.md) and [RPC Protocol](rpc.md).

<a id="model-options"></a>

## Models

```sh
pi --model openai/gpt-6.3-astra:high
```

See [Choose a Model](models.md) for model selection and [Providers](providers.md) for credentials.

- `--provider <name>`<br>
  Restricts `--model` lookup to one provider. It requires `--model`.
- `--model <pattern>`<br>
  Selects by exact ID or fuzzy ID/name match. It accepts `provider/id` and an optional `:<thinking>` suffix. If several providers match, Pi prefers the one with credentials, otherwise it asks for `--provider`.
- `--api-key <key>`<br>
  Uses a non-persistent API-key override. It requires a model selected through `--model` or `--models`. It does not choose between providers that offer the same model.
- `--thinking <level>`<br>
  Sets `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. It overrides a `--model` suffix and is clamped to the model's capabilities.
- `--persistent`<br>
  Enables [Persistent reasoning](#persistent-reasoning) for the initial session on a supported model. It does not change defaults.
- `--models <patterns>`<br>
  Sets a comma-separated scope for startup and cycling. It accepts exact IDs, fuzzy matches, case-insensitive globs, and optional `:<thinking>` suffixes. A model offered by several providers is added for each, with a warning.
- `--list-models [search]`<br>
  Lists available models and their document, image, audio and video input support, optionally filtered by a fuzzy search, then exits.

### Persistent reasoning

Start with `pi --model openai/gpt-6.3-astra --persistent` or use `/persistent [on|off|status|renew]`. With no argument the command toggles the mode. Fixed thinking is paused; changing it sets the fallback. The choice follows the selected branch through resume, fork and restart. `/new` starts off.

Fresh public Responses windows use a hosted `clock` and a 24-hour UTC deadline. Keep `clock` allowed for this route. After a final answer, a new user turn starts another 24 hours. `/persistent renew` requests a fresh deadline on the next request. Ordinary compaction can retain a hosted window: use `/new` or reset the entire context before switching back to fixed thinking.

Codex, ChatGPT sign-in and conversations that already have fixed-effort replies use a client deadline. Pi refreshes its 24-hour budget after 12 hours on the next request. The local `clock` can read UTC or sleep when allowed by your tool selection. Switching to an unsupported model turns Persistent off; returning to a retained hosted window restores it.

<a id="session-options"></a>

## Sessions

```sh
pi --continue
```

See [Sessions and Context](sessions.md) for resuming, forking, naming, and storing sessions.

- `-c`, `--continue`<br>
  Continues the most recent session for the current directory.
- `-r`, `--resume`<br>
  Opens the session selector and resumes the chosen session in its working directory. Press Tab to include sessions from other directories.
- `--session <path|id>`<br>
  Opens a session by file path or full/partial ID, and resumes it in its working directory. If the ID only matches sessions stored for another directory, Pi offers to fork it into the current directory instead.
- `--session-id <id>`<br>
  Opens the current directory's existing session with the ID, or creates it otherwise. IDs accept letters, numbers, `.`, `_`, and `-`.
- `--fork <path|id>`<br>
  Forks a session, chosen by file path or full/partial ID, into a new session in the current directory.
- `--working-session <path>`<br>
  Restore a private native working-session snapshot and wait for new input. See [Native Working Sessions](working-session.md).
- `--session-dir <dir>`<br>
  Overrides storage and lookup. It takes precedence over `PI_CODING_AGENT_SESSION_DIR` and the `sessionDir` setting.
- `--agent-dir <dir>`<br>
  Uses `<dir>` as the config directory (settings, auth, models, resources, and the default session storage) instead of `~/.pi/agent`. It takes precedence over `PI_CODING_AGENT_DIR` and is passed on to processes Pi starts. Works with subcommands too, such as `pi --agent-dir <dir> install <source>`.
- `--no-session`<br>
  Uses an in-memory session that is not persisted.
- `-n`, `--name <name>`<br>
  Sets the session display name.

Constraints:

- Session IDs must start and end with a letter or number.
- `--fork` cannot be combined with `--session`, `--continue`, `--resume`, or `--no-session`.
- `--session-id` cannot be combined with `--session`, `--continue`, or `--resume`. Combine it with `--fork` to choose the new ID.

<a id="tool-options"></a>

## Tools

```sh
pi --tools read,grep,find,ls --print "Review this project"
```

See [Settings](settings.md#tools) for configuring the default tool selection.

- `-t`, `--tools <list>`<br>
  Replaces the default selection with a comma-separated allowlist of built-in, extension, or custom tools. Entries are tool names or patterns where `*` matches any characters. MCP tools are kept unless an entry starts with `mcp__` (see [MCP tools](#mcp-tools)). A list of only `+name` and `-name` entries is not an allowlist; it changes the default selection instead.
- `-xt`, `--exclude-tools <list>`<br>
  Disables comma-separated tool names or patterns after all other selection options, MCP tools included.
- `-nbt`, `--no-builtin-tools`<br>
  Disables default built-in tools while retaining extension and custom tools.
- `-nt`, `--no-tools`<br>
  Starts with all built-in, extension, custom, and MCP tools disabled.

The default core tools are `read`, `bash`, `edit` and `write`. Built-in extensions also enable `change_dir` and `background_command`. Use `defaultTools` to change this selection.

`--tools` with plain names replaces the whole selection, so name every tool you want. Like `defaultTools`, it also accepts a list of only `+name` and `-name` entries, which adds tools to or removes them from the default selection: `pi --tools +codemode,-write` keeps the other default tools, enables `codemode`, and disables `write`. These entries take exact tool names, not `*` patterns; use `--exclude-tools` to disable tools by pattern. Plain names and `+name`/`-name` entries cannot be mixed. `/reload` enables tools newly added to `defaultTools`, but a tool removed with `-name` stays removed.

`--tools` cannot activate a tool whose [`callers` list](extensions.md#tool-exposure) excludes the model.

<a id="mcp-tools"></a>

`--tools` selects the tools declared to the model. It does not remove MCP tools, whose reach is set by their [exposure](mcp.md#control-tool-exposure): `pi --tools read,codemode` keeps every MCP tool callable from codemode scripts. An MCP tool that no entry names or matches is never declared directly, whatever its exposure; only `tool_search`, if listed, can load it, and it loads only tools with `codemode` or `deferred` exposure. This also holds after `/tree`, `/reload` and a resumed session. Once an entry starts with `mcp__`, `--tools` filters MCP tools too, so this keeps only the tools of the `radius` server:

```sh
pi --tools read,bash,codemode,'mcp__radius__*'
```

The MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`) count as MCP tools. To remove MCP tools, use `--exclude-tools 'mcp__*'` or [`--no-mcp`](#resource-options).

| Built-in | Purpose |
|---|---|
| `read` | Read text, images, audio, video and documents, or [select JSON before truncation](sdk.md#json-selection-with-read) |
| `bash` | Run shell commands |
| `powershell` | Run PowerShell commands on Windows |
| `edit` | Apply exact text replacements to an existing file |
| `write` | Create or overwrite a file |
| `grep` | Search file contents |
| `find` | Find paths using glob patterns |
| `ls` | List directory contents |

`change_dir` changes the working directory for subsequent file, shell, search, edit, and cooperating extension calls on the current session branch (paired with `/cwd`), and `background_command` starts, inspects, and cancels [durable background shell commands](sdk.md#background-commands). Explicit tool allowlists, saved selections, exclusions, and `-change_dir` or `-background_command` entries in `--tools` or `defaultTools` still apply; `--no-extensions` disables them, and `--no-builtin-tools` does not disable extension tools. `codemode` and `tool_search` are off by default; the MCP extension turns them on when an MCP server needs them (see [MCP](mcp.md#control-tool-exposure)). To enable them yourself, name them in `--tools` or `defaultTools`.

| Built-in extension | Purpose |
|---|---|
| `change_dir` | Switch the active working directory on the current session branch without changing project settings or session identity |
| `background_command` | Start, inspect, and cancel durable background shell commands that survive Pi exit and report completion later |
| `codemode` | Run JavaScript that calls the other tools, for example in parallel with `Promise.allSettled`; only the script's output reaches the model |
| `tool_search` | Find tools to load for the next model call or use through `codemode` |

### Enable codemode

To turn on `codemode` for every session, add it to the default tools in `~/.pi/agent/settings.json` or a project's `.pi/settings.json`:

```json
{
  "defaultTools": ["+codemode"]
}
```

This keeps `read`, `bash`, `edit`, and `write` and adds `codemode`. For one invocation, add it with `--tools`:

```sh
pi --tools +codemode
```

Codemode is useful without MCP: scripts can run several tool calls in parallel, filter large output before it reaches the model, call decision models such as TypeSafe's Jev through `models.classify()` (see [Use decision models](models.md#use-decision-models)), and generate images through `models.generateImages()` (see [Use image models](models.md#use-image-models)).

### How codemode works

Scripts run in a QuickJS sandbox and reach the other tools through `tools.<name>(args)`. [Codemode](codemode.md) describes the script API, how tools are listed and found, the `store()` and `models` globals, and the limits.

### Tool search

`tool_search` is off by default; enable it with `"defaultTools": ["+tool_search"]` or `--tools`. It searches eligible tools with `codemode` or `deferred` exposure, plus script-only tools when `codemode` is declared to the model. It uses the same ranking as `searchTools()` and returns up to `limit` matches (default 8). It loads matches for direct model calls by default, recording them in the session until a compaction or context rollover prunes idle ones back to deferred (see [Compaction](compaction.md#how-it-works)).

The tool's [`callers` list](extensions.md#tool-exposure) determines which routes are available. A match restricted to model calls is loaded on any model. A match restricted to scripts returns an inline TypeScript declaration and a call example (`return await tools.<name>({ ... })`) if `codemode` is declared to the model. Otherwise, searching for that tool by name reports it as unavailable. When both routes are available, `tool_search` prefers inline declarations on models that would have to rewrite the top-level tool list, such as Gemini 4 Carbon on GenerateContent or models on Bedrock. Gemini 4 Neon on Interactions can load tools for direct calls while keeping the cached tool list unchanged.

Use one to three words, such as `ledger balance`, to discover tools. Searching for a full MCP tool name alone, such as `mcp__ledger_east__balance`, only loads that tool. If its server has not registered it yet, Pi reports the name as unavailable instead of loading a similar tool from another server.

For other searches, a tool is a good match when one of these holds:

- The query names it. The whole query is its name, or the part of its name after a `__` separator, with `_` or spaces between the parts: `linear_list_teams` and `linear list teams` name `mcp__linear__list_teams`. One word of a longer query names a tool when it is written as a name: with an underscore, or as `+word`.
- Every word of the query is in the tool's name, its description and parameters, or its server's name.
- More than half of the words are, and one or more of them is in the tool's name or its server's name. The shared `mcp__` prefix alone does not count as that name match.

Pi uses Porter stemming for words of four or more ASCII letters and treats `evaluate` as `eval`. Each stem counts once toward a match: `list` and `listing` together give one match, not two. Stemming does not change exact name lookups or `+word` filters.

The description and instructions of an MCP server rank its tools but do not make one a good match, because every tool of the server shares them. A query that only names tools loads only those tools.

A `+word` is a requirement: only tools whose name or server name contains the word are matches. `+linear create issue` searches the `linear` server's tools only. The description of the `query` parameter tells the model so, because a query without it can load the tools of two servers that offer the same tools, such as two Slack workspaces.

The result tells the model what to do next:

| Case | Result |
| --- | --- |
| Good matches | `Loaded 2 tools. They are available from your next call:` followed by each loaded tool’s name and first sentence (up to 600 characters). The next request includes the full tool declaration. For script matches, the result shows an inline declaration and says to call it through `codemode`. |
| No good match | Lists up to `limit` closest matches and suggests an exact search for the first inactive tool, for example `tool_search({ query: "metrics_query" })`. If all are active, says `Closest matches (all already declared):` instead. |
| A good match, or a tool the query names, is already declared | `<name> is already declared; call directly.` The search does not load the next best tool instead. |
| The query names a registered tool that `tool_search` does not search, for example a `hidden` tool or a deselected built-in tool | `<name> is not available in this session; tool_search cannot load it.` |
| The query names something that no tool name and no server name contains, and nothing was loaded | `No tool or server in this session has <name> in its name.` |
| Nothing shares a word with the query | `No matching tools found.` |

Words that name a tool or a server in these messages are the `+words`, the words with an underscore, and a query of one word.

If the model calls an undeclared tool directly, Pi suggests an available `tool_search` or `codemode` call without loading or executing the tool. If a search already loaded it earlier in the same batch, Pi tells the model to call it on the next turn.

<a id="resource-options"></a>

## Resources

```sh
pi --extension ./review.ts
```

See [Configuration](configuration.md) for conventional directories and project trust, [Settings](settings.md#resources) for configured paths, and [Pi Packages](packages.md) for package sources.

- `-e`, `--extension <path>`<br>
  Loads an extension file or directory, or a built-in extension such as `builtin:mcp`, and is repeatable.
- `-ne`, `--no-extensions`<br>
  Disables discovered, configured, and built-in extensions. Explicit `-e` paths still load, so `pi -ne -e builtin:mcp` keeps only the built-in MCP support.
- `--no-mcp`<br>
  Disables the built-in MCP support for this run: no servers connect, and there are no MCP tools or `/mcp`. It does not affect an extension that replaces the built-in MCP support.
- `--skill <path>`<br>
  Loads a skill file or directory and is repeatable.
- `-ns`, `--no-skills`<br>
  Disables discovered and configured skills. Explicit `--skill` paths still load.
- `--prompt-template <path>`<br>
  Loads a prompt-template file or directory and is repeatable.
- `-np`, `--no-prompt-templates`<br>
  Disables discovered and configured templates. Explicit `--prompt-template` paths still load.
- `--theme <path>`<br>
  Loads a theme file or directory and is repeatable.
- `--use-theme <name[/name]>`<br>
  Selects the initial interactive theme for this run.
- `--no-themes`<br>
  Disables discovered and configured themes. Explicit `--theme` paths still load.
- `-nc`, `--no-context-files`<br>
  Disables `AGENTS.md` and `CLAUDE.md` discovery.

Resource paths apply only to the current process. Relative paths resolve from the current working directory.

<a id="prompt-and-display-options"></a>

## Prompts and process

```sh
pi --append-system-prompt ./instructions.md
```

See [Configuration](configuration.md) for saved configuration, [Security](security.md#understand-project-trust) for project trust, and [Environment Variables](environment-variables.md) for process controls.

- `--system-prompt <text|path>`<br>
  Replaces the default system prompt with text or the contents of an existing file.
- `--append-system-prompt <text|path>`<br>
  Appends text or an existing file to the system prompt and is repeatable.
- `--tui-mode <mode>`<br>
  Uses `fullscreen` (default) or `regular` terminal mode.
- `--verbose`<br>
  Shows verbose interactive startup information, overriding `quietStartup`.
- `-a`, `--approve`<br>
  Trusts project-local configuration and resources for this process.
- `-na`, `--no-approve`<br>
  Ignores trust-gated project-local configuration and resources for this process.
- `--offline`<br>
  Disables automatic network activity, including model catalog refreshes. Equivalent to `PI_OFFLINE=1`.
- `-h`, `--help`<br>
  Shows help, including flags registered by loaded extensions, then exits.
- `-v`, `--version`<br>
  Shows the Pi version, then exits.
- `--build-info`<br>
  Prints JSON describing the running package, Node runtime, and fork build receipt, then exits.
  `package` contains `name`, `version`, and the resolved package `path`.
  `runtime` contains the current `node` version, `platform`, and `arch`.
  `fork` contains the existing installer receipt, or `null` outside an immutable fork release.
  Its `commit`, `catalogSha256`, and `archiveSha256` identify the frozen build;
  its `node` and `npm` fields describe the build tools. This command does not start a session.

Extensions may register additional long-form options. Unknown short options are rejected.

## Restart Pi

From a managed interactive Pi shell tool, `pi restart` queues a restart on the same saved session. It waits for final idle, including settled handlers and their deferred messages. `--message` sends a shell continuation once as a visible custom message. Use `/restart <text>` in the editor to send a user message instead. `-e` replaces the explicit extension list; `--runtime` pins a package containing `dist/bundle/cli-worker.js`.

Run `pi restart --help` for examples and exit codes. Outside a managed interactive session it fails. See [Managed restarts](restart.md) for draft protection, staging, rollback and upgrading sessions started by an older fork launcher.

## Package commands

```sh
pi install npm:@scope/package
```

See [Pi Packages](packages.md) for source formats, filtering, installation, and project scope.

### Common tasks

| Task | Command |
|---|---|
| Install a package | `pi install <source>` |
| List configured packages and unlisted package directories on disk | `pi list` |
| Remove a configured or unlisted package and its settings entry | `pi remove <source>` |
| Configure which package resources load | `pi config` |

Add `--local` or `-l` to `install`, `remove`, `uninstall`, or `config` to use project settings instead of global settings.

### Update Pi or packages

Running `pi update` without a target updates Pi itself. On an immutable fork
installation, it updates from fork main through the existing fork updater. This
also applies to `--self`, positional `self` or `pi`, and the Pi update in `--all`.
An explicitly configured custom updater takes precedence.

| Task | Command |
|---|---|
| Update Pi | `pi update` |
| Build, validate, and select latest fitchmultz/pi main | `pi update --fork` |
| Update all installed packages | `pi update --extensions` |
| Update specific installed packages | `pi update <source> [source...]` |
| Refresh model catalogs | `pi update --models` |
| Update Pi and all installed packages | `pi update --all` |

For example, `pi update git:github.com/user/repo npm:@foo/bar` updates only those
packages. Sources match by package identity: a ref on the command line does not
override the configured ref or change settings. If a target fails, Pi finishes the
other requested updates, reports each outcome, and exits nonzero.

On an immutable fork installation, the fork updater checks remote `main` against
the active release receipt (`commit`, Node version, platform, and architecture)
before downloading or building and skips when they match. Add `--force` to
reinstall an ordinary package-manager installation or force a fork rebuild and
re-hydration on the same commit. If `<release>/fork-release.json` is unreadable
or invalid, updates fail closed; repair or delete that receipt file, then run
`pi update --fork`.

`--fork` explicitly selects the fork updater for
[immutable fork installations](quickstart.md#fork-installation), including when
a custom updater is configured. The fork updater requires Apple Silicon macOS (arm64), Linux (arm64/x64), or Termux,
patched Node.js 22.23.5+ (22.x), 24.22.3+ (24.x), or >=26.13.1 (not Bun) with
adjacent npm, Git, bash, tar, gzip, tmux, and network access. Update Node.js before
running the fork updater; it does not update Node itself. macOS/Linux use the
active npm global prefix; Termux uses
`~/.local/share/npm-global/lib/node_modules/@earendil-works/pi-coding-agent` and
`~/.local/bin/pi`. Ordinary npm directories, Windows, and other install layouts
are refused before downloading.

The fetched commit is pinned before building. Builds use an isolated home, and
selection changes only after validation succeeds. Extensions, settings,
credentials, and running sessions are unchanged. Relaunch Pi or use a managed
restart to load the selected release. `--fork` cannot combine with another update
target, a source, or `--extension`. Exit status is `0` on success/help
and `1` for invalid options or a failed update.

`pi update` cannot update Pi when another package manager provides it, such as Nix. Update Pi with that package manager, for example `nix profile upgrade pi`. Package and model catalog updates still work.

#### Custom update command

If a wrapper or another package manager provides Pi, set `PI_SELF_UPDATE_COMMAND` so `pi update` runs its update command:

```sh
export PI_SELF_UPDATE_COMMAND="mise use -g npm:{packageName}@{version}"
```

The custom command takes precedence over automatic fork detection. `pi update` runs
it only when pi.dev has a newer release, replacing `{packageName}`, `{version}`,
and `{installSpec}` (`{packageName}@{version}`) with that release. The value is split
on spaces. For arguments with spaces, use the `selfUpdateCommand` setting in
`~/.pi/agent/settings.json` instead, an argv array such as `["nix", "profile", "upgrade", "pi"]`.

### Aliases and command options

- `pi uninstall <source>` is an alias for `pi remove <source>`.
- `pi update --self`, `pi update self`, and `pi update pi` are aliases for `pi update`.
- `pi update --extension <source>` is an alias for `pi update <source>`.
- `-a`, `--approve` trusts project-local files for one command. `-na`, `--no-approve` ignores trust-gated project-local files.
- Append `-h` or `--help` to a command for its exact usage and option constraints.

## Credential commands

`pi auth login <provider>` logs in to a provider in the terminal and exits, without starting a session. It signs in with an account and opens the browser, like `/login <provider>`. Providers without account sign-in ask for an API key. Logging in to Radius also adds the Radius MCP server to `~/.pi/agent/mcp.json` when no global server uses that login yet. It requires an interactive terminal.

| Option | Description |
|---|---|
| `--api-key` | Save an API key instead of signing in with an account; the key is read without echoing it |
| `--no-browser` | Do not open a browser; use the provider's other sign-in method, such as a device code, for example over SSH. Asks when there are several. Not allowed with `--api-key` |

`pi auth logout <provider>` removes the credentials that `pi auth login` or `/login` stored, like `/logout`. Environment variables and `models.json` config are unchanged. It exits with status `0` when nothing is stored, so it is safe to repeat.

```sh
pi auth login radius
pi auth logout radius
pi auth check --provider openai --json
```

The other authentication commands require `--provider <provider>` or `--model <model>`. See [Providers](providers.md) for supported methods.

| Command | Description |
|---|---|
| `pi auth check` | Print `ready`, `not_ready`, or `invalid`; exit with status `0`, `1`, or `2`, respectively |
| `pi auth print-api-key` | Print the resolved API key |
| `pi auth print-bearer-token` | Print a resolved OAuth bearer token |

| Option | Applies to | Description |
|---|---|---|
| `--provider <provider>` | All | Resolve credentials for a provider |
| `--model <model>` | All | Resolve credentials from a model; may be combined with `--provider` |
| `--json` | `auth check` | Write the structured result as JSON |
| `--credentials` | `auth check` | Emit the resolved credential when ready |
| `--no-refresh` | `auth check` | Do not refresh expired OAuth credentials; refresh is the default |
| `--min-expiry <duration>` | `print-bearer-token` | Require remaining token lifetime using `ms`, `s`, `m`, or `h`, such as `30m` |

Credential-printing commands write secrets to stdout.

## MCP commands

These commands work outside a session, so agents can run them through `bash`. See [MCP Servers](mcp.md).

| Command | Description |
|---|---|
| `pi mcp add <server> [options] -- <command> [args...]` | Add or replace a stdio server in `mcp.json`; `--env KEY=VALUE` (repeatable) and `--cwd <dir>` set its environment and working directory. Arguments after the command are passed to it |
| `pi mcp add <server> [options] --url <url>` | Add or replace a streamable HTTP server; `--header KEY=VALUE` (repeatable), `--bearer-token-env-var <NAME>` (sends `Authorization: Bearer ${NAME}`), `--oauth-client-id`, `--oauth-client-secret`, `--oauth-callback-port`, `--oauth-client-name`, and `--oauth-client-registration` (`auto`, `cimd`, or `dcr`) configure authentication |
| `pi mcp remove <server>` | Remove a server from `mcp.json`; stored OAuth credentials are kept |
| `pi mcp list [--json]` | Connect to every enabled server and print its state, tools, and errors; exit with `1` when a config entry is invalid or an enabled server is not connected |
| `pi mcp login <server> [-l] [--timeout <seconds>]` | Sign in to an OAuth server: open the authorization page and wait for the browser; a terminal also accepts the pasted redirect URL. `--timeout` limits the whole sign-in, including requests to the authorization server (default 300 seconds). `-l` requires the server to be defined in the project's `.pi/mcp.json` |
| `pi mcp logout <server> [-l]` | Delete the stored OAuth credentials of a server |

`add` and `remove` change `~/.pi/agent/mcp.json`, or `.pi/mcp.json` in the current directory with `--local` (`-l`). `add` also takes `--exposure <mode>` (see [Exposure](mcp.md#control-tool-exposure)) and `--description <text>` and does not connect; run `pi mcp list` to check the server.

Project `.pi/mcp.json` files are only read for projects that are already trusted.
