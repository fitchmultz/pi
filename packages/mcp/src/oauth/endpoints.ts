import { isSecureOAuthUrl } from "../config.ts";
import { OAuthInsecureEndpointError } from "./errors.ts";

export function secureEndpoint(value: string | URL): URL {
	const url = new URL(value);
	if (!isSecureOAuthUrl(url)) {
		throw new OAuthInsecureEndpointError(url.href);
	}
	return url;
}
