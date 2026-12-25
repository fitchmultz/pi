import { APP_NAME } from "../config.ts";
import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "prompt" | "skill";

/** Dispatch outcome, not completion of a queued restart, interaction, or model response. */
export interface SlashCommandResult {
	kind: "applied" | "interactive" | "queued" | "handled" | "submitted" | "rejected";
	/** Short, user-facing feedback. Never include command arguments, transcripts or raw errors. */
	detail?: string;
}

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export interface BuiltinSlashCommand {
	name: string;
	description: string;
	argumentHint?: string;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{ name: "settings", description: "Open settings menu" },
	{
		name: "compact-view",
		description: "Cycle compact view: off, on, hybrid",
		argumentHint: "[on|off|hybrid|toggle]",
	},
	{ name: "cv", description: "Alias for /compact-view", argumentHint: "[on|off|hybrid|toggle]" },
	{ name: "model", description: "Select a model or open the model picker", argumentHint: "[provider/model]" },
	{ name: "tree", description: "Navigate session tree (switch branches)" },
	{ name: "thinking", description: "Set thinking level", argumentHint: "[level]" },
	{ name: "scoped-models", description: "Enable/disable models for Ctrl+P cycling" },
	{
		name: "export",
		description: "Export session (.html default, .json, .jsonl, with optional .gz/.zst and --max-size)",
		argumentHint: "[path] [--max-size <size>]",
	},
	{ name: "import", description: "Import a .jsonl or .json session (supports .gz/.zst), preserving ID and cwd" },
	{ name: "share", description: "Share session via a Radius artifact or a GitHub gist" },
	{ name: "bug", description: "Report a bug to the Pi developers", argumentHint: "[description]" },
	{ name: "copy", description: "Copy last agent message to clipboard" },
	{ name: "name", description: "Set session display name" },
	{ name: "session", description: "Show session info and stats" },
	{ name: "changelog", description: "Show changelog entries" },
	{ name: "hotkeys", description: "Show all keyboard shortcuts" },
	{ name: "fork", description: "Create a new fork from a previous user message" },
	{ name: "clone", description: "Duplicate the current session at the current position" },
	{ name: "trust", description: "Save project trust decision for future sessions" },
	{ name: "login", description: "Configure provider authentication", argumentHint: "[provider]" },
	{ name: "logout", description: "Remove provider authentication" },
	{ name: "new", description: "Start a new session" },
	{ name: "compact", description: "Manually compact the session context" },
	{ name: "resume", description: "Resume another session" },
	{ name: "reload", description: "Reload keybindings, extensions, skills, prompts, themes, and context files" },
	{ name: "quit", description: `Quit ${APP_NAME}` },
];
