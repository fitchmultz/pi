import type { AgentSessionRuntimeDiagnostic } from "./agent-session-services.ts";
import type { SettingsError, SettingsManager } from "./settings-manager.ts";

export function formatSettingsWriteError({ scope, path, error }: SettingsError): string {
	return path !== undefined && path !== ""
		? `Could not save settings file ${path}: ${error.message}`
		: `Could not save ${scope} settings: ${error.message}`;
}

/** The current operation cannot claim settings were saved, even if the diagnostics were already drained. */
export class SettingsPersistenceError extends Error {
	constructor(errors: readonly SettingsError[]) {
		super(errors.map(formatSettingsWriteError).join("; "));
		this.name = "SettingsPersistenceError";
	}
}

export async function requireSettingsWrites(settingsManager: SettingsManager): Promise<void> {
	const errors = await settingsManager.flushWrites();
	if (errors.length > 0) {
		throw new SettingsPersistenceError(errors);
	}
}

export function collectSettingsDiagnostics(settingsManager: SettingsManager): AgentSessionRuntimeDiagnostic[] {
	return settingsManager.drainErrors().map(({ scope, path, error }) => ({
		type: "warning",
		message:
			path !== undefined && path !== ""
				? `Invalid settings file ${path}: ${error.message}`
				: `Invalid ${scope} settings: ${error.message}`,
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
