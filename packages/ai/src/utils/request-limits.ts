/**
 * Gemini Developer API inline request payload limit (100 MiB).
 * Raised from 20 MB on 2026-01-08: https://aistudio.google.com/docs/changelog
 */
export const GOOGLE_MAX_REQUEST_BYTES = 100 * 1024 * 1024;

/**
 * Request payload ceiling for Cloudflare AI Gateway vision routes.
 * Cloudflare Workers isolates have a 128 MiB memory ceiling; live testing against the gateway
 * showed 27–37 MiB requests succeeding while 46–60 MiB streaming requests evicted isolates mid-stream.
 */
export const CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES = 32 * 1024 * 1024;

const CLOUDFLARE_AI_GATEWAY_GOOGLE_AI_STUDIO_URL_PATTERN =
	/^https:\/\/(?:gateway\.ai\.cloudflare\.com\/v1\/[^/]+\/[^/]+|workers-binding\.ai\/ai-gateway\/gateways\/[^/]+)\/google-ai-studio(?=\/|$)/;

/** The gateway root before the Google API version or request path. */
export function cloudflareGoogleAiStudioBase(baseUrl: string): string | undefined {
	return CLOUDFLARE_AI_GATEWAY_GOOGLE_AI_STUDIO_URL_PATTERN.exec(baseUrl)?.[0];
}
