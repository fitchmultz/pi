import type { InputContent, UserMessage } from "../types.ts";

export const MESSAGE_ORIGIN_KINDS = [
	"human",
	"parent",
	"agent",
	"job",
	"automation",
	"extension",
	"pi",
	"client",
	"unknown",
] as const;

/** Sender recorded at ingress, independently of the message's role, contents, and queue. */
export interface MessageOrigin {
	kind: (typeof MESSAGE_ORIGIN_KINDS)[number];
	name?: string;
}

/** Validate origin metadata read from storage or received over a transport. */
export function isMessageOrigin(value: unknown): value is MessageOrigin {
	return (
		typeof value === "object" &&
		value !== null &&
		"kind" in value &&
		MESSAGE_ORIGIN_KINDS.some((kind) => kind === value.kind) &&
		(!("name" in value) || value.name === undefined || typeof value.name === "string")
	);
}

function boundaryText(content: string | InputContent | undefined): string {
	if (typeof content === "string") {
		return content;
	}
	return content?.type === "text" ? content.text : "";
}

function looksLikeNonhumanFrame(content: UserMessage["content"]): boolean {
	const head = boundaryText(typeof content === "string" ? content : content.at(0));
	const kind = /^\s*\[([a-z]+)(?::[^[\]\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+)?\]/u.exec(head)?.[1];
	if (kind === undefined || kind === "human" || !MESSAGE_ORIGIN_KINDS.some((candidate) => candidate === kind)) {
		return false;
	}
	const tail = boundaryText(typeof content === "string" ? content : content.at(-1));
	return tail.trimEnd().endsWith(`[/${kind}]`);
}

/** Render sender attribution on a model-only copy. The wrapper does not grant authority. */
export function projectUserMessage(message: UserMessage): UserMessage {
	if (message.origin === undefined) {
		return message;
	}
	const { origin, ...projected } = message;
	const { content } = projected;
	if (origin.kind === "human" && !looksLikeNonhumanFrame(content)) {
		return projected;
	}

	// Keep names readable; escape delimiters, the escape marker, and non-printing controls.
	const name = origin.kind === "human" ? "" : (origin.name ?? "");
	const escaped = name.toWellFormed().replace(/[%[\]\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, encodeURIComponent);
	const open = `[${origin.kind}${escaped.length === 0 ? "" : `:${escaped}`}]`;
	const close = `[/${origin.kind}]`;
	if (typeof content === "string") {
		return { ...projected, content: `${open} ${content} ${close}` };
	}
	const first = content.at(0);
	if (content.length === 1 && first?.type === "text") {
		return { ...projected, content: [{ ...first, text: `${open} ${first.text} ${close}` }] };
	}
	return {
		...projected,
		content: [{ type: "text", text: open }, ...content, { type: "text", text: close }],
	};
}
