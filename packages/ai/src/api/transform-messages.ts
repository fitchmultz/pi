import { shortHash } from "../utils/hash.ts";

export {
	canReplayGoogleThoughtSignature,
	type SplitErrorToolResult,
	splitErrorToolResultImages,
	transformMessages,
} from "../utils/transform-messages.ts";

/**
 * Normalize a tool call ID to `[a-zA-Z0-9_-]{1,64}` for providers with a 64-character limit
 * (Anthropic, Bedrock, Gemini). Sanitized IDs within 64 characters are preserved unchanged;
 * longer IDs append a deterministic 8-character hash suffix within the 64-character ceiling
 * so long `{call_id}|{item_id}` parallel calls never collide.
 */
export function normalizeToolCallId64(id: string): string {
	const sanitized = id.replace(/[^a-zA-Z0-9_-]/g, "_");
	if (sanitized.length <= 64) return sanitized;
	const hash = shortHash(id).slice(0, 8);
	return `${sanitized.slice(0, 64 - hash.length - 1)}_${hash}`;
}
