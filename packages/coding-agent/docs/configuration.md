# Configuration

Pi supports user-level and project configuration. User-level configuration lives in the agent directory, which defaults to `~/.pi/agent`. Project configuration lives in `.pi` under the working directory and loads after [project trust](security.md#understand-project-trust) is granted. The only exception is `sessionDir`, which Pi reads before resolving trust so it can locate sessions.

In interactive mode, use `/settings` to change common preferences. For other options, ask Pi to update the configuration or edit the relevant files directly. Run `/reload` after manually changing settings, keybindings, instructions, or resources.

If Pi cannot save a settings edit, it reports the file and the error. A failed save can stop a session switch while keeping the current session open. Fix the file or directory and retry the edit. `/reload` still reads from disk: when the file loads successfully, Pi adopts the saved settings and discards unsaved edits from before the reload. Quit does not keep Pi open over a failed save.

## Agent directory

The agent directory is shown as `<agent-dir>` below. Set its location with the `PI_CODING_AGENT_DIR` environment variable or the SDK's [`agentDir`](sdk.md) option.

| Path | Responsibility |
|---|---|
| `<agent-dir>/settings.json` | User-level [settings](settings.md), including preferences, defaults, resource paths, and Pi package declarations. |
| `<agent-dir>/keybindings.json` | Custom terminal UI and application [keybindings](keybindings.md). |
| `<agent-dir>/mcp.json` | [MCP servers](mcp.md) available in every project. |
| `<agent-dir>/models.json` | [Compatible endpoints, models, and model overrides](models.md#configure-a-compatible-endpoint). |
| `<agent-dir>/auth.json` | Saved API keys and OAuth credentials. |
| `<agent-dir>/AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, or `CLAUDE.MD` | User instructions applied across working directories. |
| `<agent-dir>/SYSTEM.md` | Replaces Pi’s default system prompt. |
| `<agent-dir>/APPEND_SYSTEM.md` | Adds instructions to Pi’s system prompt. |
| `<agent-dir>/extensions/` | User [extensions](extensions.md). |
| `<agent-dir>/skills/` | User [skills](skills.md) and supporting files. |
| `<agent-dir>/prompts/` | User [prompt templates](prompt-templates.md) exposed as slash commands. |
| `<agent-dir>/themes/` | User [theme](themes.md) files. |

## Project `.pi` directory

| Path | Responsibility |
|---|---|
| `.pi/settings.json` | Project-level [settings](settings.md), resource paths, and Pi package declarations. |
| `.pi/mcp.json` | Project [MCP servers](mcp.md). |
| `.pi/SYSTEM.md` | Replaces the system prompt for the project. |
| `.pi/APPEND_SYSTEM.md` | Adds project-specific instructions to the system prompt. |
| `.pi/extensions/` | Project extensions. |
| `.pi/skills/` | Project skills and supporting files. |
| `.pi/prompts/` | Project prompt templates exposed as slash commands. |
| `.pi/themes/` | Project theme files. |

For `SYSTEM.md` and `APPEND_SYSTEM.md`, the trusted project file takes precedence over the corresponding agent-directory file. Files with the same name are not combined.

## Context files

At startup Pi loads instructions from the agent directory, then from the filesystem root down to the session directory. In each directory Pi uses the first readable file in this order: `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`. An override replaces instructions only in its own directory. A nested Git worktree's own copy shadows the main checkout's file of the same name.

Startup context files are separate from `.pi` configuration and load even if you decline [project trust](security.md#understand-project-trust). Use `--no-context-files` (`-nc`) to disable startup and on-demand discovery.

### Directory instructions during a session

Start Pi in a workspace containing several repositories and read `client/src/index.ts`. Pi includes the instructions for `client` and `client/src` with the next request, without changing the system prompt. They apply only to paths under those directories. A more specific directory takes precedence. The workspace itself need not be a Git repository.

- `change_dir` and `/cwd` select a directory. Successful built-in `read`, `ls`, `find`, and `grep` calls check the target path, not the paths listed in their output. The same applies to calls inside Codemode, even if the script discards the result. Pi does not infer targets from shell commands.
- If `edit`, `write`, or a [local editing extension](extensions.md#local-edit-targets) would change a file covered by new instructions, Pi stops that call before it changes anything. The model receives the instructions and can retry. This also applies if another call in the same response just read them.
- Pi checks for changes on later visits. It skips unchanged instructions still visible on this branch. After rollover, Pi restores missing instructions for the selected directory and checks other paths when the model visits them again.

On-demand discovery requires a trusted session. A saved denial excludes that subtree. In another Git worktree of the starting repository, `read`, `ls`, `find`, and `grep` load that checkout's instructions up to the saved trust grant or, if none exists, the checkout root. The next edit can proceed if those instructions are still visible and unchanged.

Elsewhere outside the starting workspace, reading a file does not load instructions unless the target has a saved trust grant or is under a trusted selected directory. With `defaultProjectTrust: "always"`, selecting an external directory or targeting a local edit there also loads its instructions. None of these actions loads another project's settings or extensions.
