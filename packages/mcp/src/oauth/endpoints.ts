import { isSecureOAuthUrl } from "../config.ts";
import { OAuthInsecureEndpointError, OAuthIssuerMismatchError } from "./errors.ts";

export function secureEndpoint(value: string | URL): URL {
	const url = new URL(value);
	if (!isSecureOAuthUrl(url)) {
		throw new OAuthInsecureEndpointError(url.href);
	}
	return url;
}

export function assertSameIssuer(expected: string, actual: string): void {
	// URL parsing adds a trailing slash to bare origins, so compare without one on either side.
	if (expected.replace(/\/$/, "") !== actual.replace(/\/$/, "")) {
		throw new OAuthIssuerMismatchError(expected, actual);
	}
}
