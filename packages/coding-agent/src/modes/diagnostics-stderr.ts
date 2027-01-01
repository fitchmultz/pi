// Writes runtime diagnostics to stderr for the CLI and the non-interactive modes.
import chalk from "chalk";
import type { AgentSession } from "../core/agent-session.ts";
import type { AgentSessionRuntimeDiagnostic } from "../core/agent-session-services.ts";
import { formatSettingsWriteError } from "../core/settings-diagnostics.ts";

/** Print each diagnostic to stderr as `Error: ...` (red), `Warning: ...` (yellow) or a dim info line. */
export function writeDiagnosticsToStderr(diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const color = diagnostic.type === "error" ? chalk.red : diagnostic.type === "warning" ? chalk.yellow : chalk.dim;
		const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
		console.error(color(`${prefix}${diagnostic.message}`));
	}
}

/** Warn about failed saves before reload can replace them with persisted settings. */
export async function reloadWithStderrDiagnostics(session: AgentSession): Promise<void> {
	const reported = new Set<string>();
	await session.reload({
		onSettingsWriteError: (error) => {
			const message = formatSettingsWriteError(error);
			if (reported.has(message)) {
				return;
			}
			reported.add(message);
			writeDiagnosticsToStderr([{ type: "warning", message }]);
		},
	});
}
