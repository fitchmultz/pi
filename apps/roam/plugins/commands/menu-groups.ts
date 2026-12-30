// The empty palette groups commands by what their active handlers act on, not where a plugin renders its view.

import type { HandledCommand, Scope } from "@earendil-works/pi-roam/v1/web/kit";

const SWITCH_SESSION = "pi.sessions.switch";

// These command IDs are also used in keybindings. Their owners mount them only for the session or conversation shown.
const SESSION_ACTIONS = new Set([
	"pi.sessions.rename",
	"pi.sessions.archive",
	"pi.sessions.delete",
	"pi.sessions.move",
	SWITCH_SESSION,
	"pi.coding.pin-session",
	"pi.coding.unpin-session",
	"pi.coding.park-session",
	"pi.coding.unpark-session",
	"pi.transcript.compact",
	"pi.transcript.stop-run",
	"pi.transcript.switch-branch",
]);

const TARGET_ACTIONS = new Set(["pi.things.copy-link", "pi.things.share", "pi.things.invite-link"]);
const MODEL_ACTIONS = new Set(["pi.providers.change-model", "pi.providers.thinking-level"]);

/** Classifies the active handler for an empty-query palette group. */
export function commandGroup({ command, scope }: Pick<HandledCommand, "command" | "scope">): "session" | "commands" {
	if (scope.kind !== "view" && scope.kind !== "part") {
		return "commands";
	}
	if (SESSION_ACTIONS.has(command)) {
		return "session";
	}

	// The frame and the standalone transcript co-locate their target commands with their Switch session handler.
	// A hosted file or document mounts its own target handlers in a different scope.
	if (TARGET_ACTIONS.has(command)) {
		return scope.handlers.has(SWITCH_SESSION) ? "session" : "commands";
	}

	// The start composer also offers model choices, but only a session composer sits under a session handler.
	if (MODEL_ACTIONS.has(command)) {
		for (let at: Scope | undefined = scope; at?.kind === "view" || at?.kind === "part"; at = at.parent) {
			if (at.handlers.has(SWITCH_SESSION)) {
				return "session";
			}
		}
	}
	return "commands";
}
