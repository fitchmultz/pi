import type { AgentSessionRuntimeDiagnostic } from "./agent-session-services.ts";
import type { SettingsError, SettingsManager, SettingsScope } from "./settings-manager.ts";

function formatSettingsError({ scope, path, error }: SettingsError, prefix: string): string {
	return path !== undefined && path !== ""
		? `${prefix} settings file ${path}: ${error.message}`
		: `${prefix} ${scope} settings: ${error.message}`;
}

export function formatSettingsWriteError(diagnostic: SettingsError): string {
	return formatSettingsError(diagnostic, "Could not save");
}

/** The current operation cannot claim settings were saved, even if the diagnostics were already drained. */
export class SettingsPersistenceError extends Error {
	constructor(errors: readonly SettingsError[]) {
		super(errors.map(formatSettingsWriteError).join("; "));
		this.name = "SettingsPersistenceError";
	}
}

export async function requireSettingsWrites(settingsManager: SettingsManager, scope?: SettingsScope): Promise<void> {
	const pending = await settingsManager.flushWrites();
	const errors = scope === undefined ? pending : pending.filter((error) => error.scope === scope);
	if (errors.length > 0) {
		throw new SettingsPersistenceError(errors);
	}
}

export function collectSettingsDiagnostics(settingsManager: SettingsManager): AgentSessionRuntimeDiagnostic[] {
	return settingsManager.drainErrors().map((diagnostic) => ({
		type: "warning",
		message: formatSettingsError(diagnostic, diagnostic.kind === "write" ? "Could not save" : "Invalid"),
	}));
}

/**
 * Remove duplicate type/message diagnostics while preserving their first occurrence.
 * Startup and runtime settings managers can report the same file error.
 */
export function deduplicateDiagnostics(
	diagnostics: readonly AgentSessionRuntimeDiagnostic[],
): AgentSessionRuntimeDiagnostic[] {
	const seen = new Set<string>();
	return diagnostics.filter((diagnostic) => {
		const key = `${diagnostic.type}\0${diagnostic.message}`;
		if (seen.has(key)) {
			return false;
		}
		seen.add(key);
		return true;
	});
}
