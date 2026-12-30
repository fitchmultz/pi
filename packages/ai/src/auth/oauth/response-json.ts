export function isJsonObject(json: unknown): json is Record<string, unknown> {
	return typeof json === "object" && json !== null && !Array.isArray(json);
}

/**
 * Parse a JSON object from an OAuth response body without hiding body-read failures.
 *
 * Invalid JSON returns null so callers can raise a redacted missing-fields error.
 * A read interrupted by `loginSignal` reports the cancellation message the login UI
 * matches; other read failures propagate unchanged.
 */
export async function readJsonResponse(
	response: Response,
	loginSignal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
	try {
		const json: unknown = await response.json();
		return isJsonObject(json) ? json : null;
	} catch (error) {
		if (error instanceof SyntaxError) {
			return null;
		}
		if (loginSignal?.aborted === true) {
			throw new Error("Login cancelled", { cause: error });
		}
		throw error;
	}
}
