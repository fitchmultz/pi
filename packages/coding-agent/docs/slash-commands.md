# Slash commands

Type `/` in Pi's terminal editor to search the commands available in the current session. This page lists the built-in commands in the current Pi release.

Extensions, prompt templates, and skills can add commands. The command menu in Pi is therefore the exact reference for the resources loaded in your session.

## Models and settings

| Command | Description |
|---|---|
| `/settings` | Open settings |
| `/compact-view [on\|off\|hybrid\|toggle]` | Cycle compact view off → on → hybrid → off without an argument; otherwise select a mode or use binary `toggle` (hybrid → off) |
| `/cv [on\|off\|hybrid\|toggle]` | Alias for `/compact-view` |
| `/model [provider/model]` | Select a model |
| `/thinking [level]` | Set the thinking level |
| `/persistent [on\|off\|status\|renew]` | Toggle [Persistent reasoning](cli.md#persistent-reasoning), check its status or renew the deadline |
| `/google-api [interactions\|generate-content\|status]` | [Switch the Google API](models-configuration.md#switch-the-google-api-during-an-outage) on this device or check the current selection |
| `/scoped-models` | Configure the models used by interactive cycling |
| `/login [provider]` | Add provider authentication |
| `/logout` | Remove provider authentication |
| `/llama` | Manage models on the configured llama.cpp router |

## Sessions and context

| Command | Description |
|---|---|
| `/new` | Start a new session |
| `/resume` | Resume another session |
| `/name [name]` | Set the session display name, or show the current name when omitted |
| `/session` | Show current session information and statistics |
| `/tree` | Navigate the session tree |
| `/fork` | Create a new session from an earlier user message |
| `/clone` | Duplicate the current session at its current position |
| `/compact [instructions]` | Compact the current context, optionally with custom instructions |
| `/import <path>` | Import a `.jsonl` or `.json` session (including `.gz` / `.zst` compressed files), preserving its ID and working directory |

## Export and share

| Command | Description |
|---|---|
| `/copy` | Copy the last assistant message |
| `/export [path] [--max-size <size>]` | Export the session as HTML (default), JSON, or JSONL (optionally `.gz` / `.zst` compressed), with opt-in `--max-size` |
| `/share` | Upload the session and return a viewer link |
| `/bug [description]` | Prepare a private bug report for the Pi developers |

Review a session before exporting or sharing it. Sessions can contain prompts, tool arguments, command output, file contents, and credentials exposed during the conversation.

## Runtime and project

| Command | Description |
|---|---|
| `/trust` | Save a project trust decision for future Pi processes |
| `/cwd [path\|-]` | Show or change the active working directory on the current session branch (`-` resets to the session directory) |
| `/mcp` | Manage MCP servers: sign in, reconnect, enable or disable, and change exposure |
| `/reload` | Reload keybindings, extensions, skills, templates, themes, and context files |
| `/restart [text]` | Queue a managed Node CLI restart on the same saved session; optional text continues afterward. See [Managed restarts](restart.md) |
| `/hotkeys` | Show active keyboard shortcuts |
| `/changelog` | Show changelog entries |
| `/quit` | Quit Pi |

## Commands added by resources

- Extensions can register commands with their own arguments and completion behavior.
- Each prompt template is available under its template name.
- Skills are available as `/skill:name` when skill commands are enabled.

Use `/reload` after adding or changing a discovered command resource. See [Extensions](extensions.md), [Prompt Templates](prompt-templates.md), and [Skills](skills.md) for their loading and naming rules.
