/** Scope changes recorded by direct reads and instruction deliveries in a session journal. */
import { isRecord } from "../extensions/change-working-dir/native-paths.ts";
import type { FileEntry } from "./session-manager.ts";

export const INSTRUCTIONS = "pi.scoped-instructions";

export interface ScopedInstructionBindingDetails {
	path: string;
	contentHash: string;
	matchedPath: string;
}

export function isBindingDetails(details: unknown): details is ScopedInstructionBindingDetails {
	return (
		isRecord(details) &&
		typeof details.path === "string" &&
		typeof details.contentHash === "string" &&
		typeof details.matchedPath === "string"
	);
}

export function removalContent(path: string): string {
	return `The instructions at ${JSON.stringify(path)} no longer apply. Continue to follow applicable parent and child instructions.`;
}

function instructionPath(details: unknown): string {
	if (typeof details === "string") {
		return details;
	}
	return isBindingDetails(details) ? details.path : "";
}

/** Only candidate entries need a snapshot. Null records that their payload contained no instruction. */
export function instructionChange(entry: FileEntry): { path: string; removed: boolean } | null | undefined {
	if (entry.type === "custom_message" && entry.customType === INSTRUCTIONS) {
		const { details } = entry;
		const path = instructionPath(details);
		return path !== "" ? { path, removed: entry.content === removalContent(path) } : null;
	}
	if (
		entry.type === "message" &&
		entry.message.role === "toolResult" &&
		entry.message.toolName === "read" &&
		!entry.message.isError
	) {
		const { details } = entry.message;
		const path = isRecord(details) ? details.scopedInstructionPath : undefined;
		return typeof path === "string" ? { path, removed: false } : null;
	}
	return undefined;
}
