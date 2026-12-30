import type { ProviderHeaders } from "../types.ts";

export function headersToRecord(headers: Headers): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of headers.entries()) {
		result[key] = value;
	}
	return result;
}

export function providerHeadersToRecord(
	...headerSources: (ProviderHeaders | undefined)[]
): Record<string, string> | undefined {
	const merged = new Map<string, [string, string]>();
	for (const source of headerSources) {
		for (const [name, value] of Object.entries(source ?? {})) {
			const normalizedName = name.toLowerCase();
			merged.delete(normalizedName);
			if (value !== null) merged.set(normalizedName, [name, value]);
		}
	}
	return merged.size > 0 ? Object.fromEntries(merged.values()) : undefined;
}

/** Lowercased header names explicitly removed (`null`) by the final merged provider header sources. */
export function removedProviderHeaderNames(...headerSources: (ProviderHeaders | undefined)[]): Set<string> {
	const removed = new Set<string>();
	for (const source of headerSources) {
		for (const [name, value] of Object.entries(source ?? {})) {
			const normalizedName = name.toLowerCase();
			if (value === null) removed.add(normalizedName);
			else removed.delete(normalizedName);
		}
	}
	return removed;
}

const CREDENTIAL_HEADERS = new Set(["authorization", "cf-aig-authorization"]);
const RETRY_AFTER_SECONDS_PATTERN = /^\s*-?\d+(?:\.\d+)?\s*$/;

/**
 * Parse an HTTP `Retry-After` header value (delay-seconds or HTTP-date) into milliseconds.
 * Returns `undefined` when the value is neither a finite number of seconds nor a valid date.
 */
export function parseRetryAfterMs(retryAfter: string, now = Date.now()): number | undefined {
	if (RETRY_AFTER_SECONDS_PATTERN.test(retryAfter)) {
		const delayMs = Number(retryAfter) * 1000;
		return Number.isFinite(delayMs) ? delayMs : undefined;
	}
	const timestamp = Date.parse(retryAfter);
	return Number.isFinite(timestamp) ? timestamp - now : undefined;
}

/**
 * Whether `headers` carry a request credential that stands in for an API key: a non-empty
 * `authorization`, or `cf-aig-authorization` for Cloudflare AI Gateway. Names match case-insensitively.
 */
export function hasCredentialHeader(headers: ProviderHeaders | undefined): boolean {
	return Object.entries(headers ?? {}).some(
		([name, value]) => CREDENTIAL_HEADERS.has(name.toLowerCase()) && value !== null && value.trim().length > 0,
	);
}
