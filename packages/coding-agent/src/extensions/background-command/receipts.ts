import { open } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { ImageContent, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { parseSessionEntries } from "../../core/journal-entries.ts";
import type { FileEntry, ReadonlySessionManager } from "../../core/session-manager.ts";

export const BACKGROUND_COMMAND_NOTICE = "background-command-complete";
export const BACKGROUND_COMMAND_RUN_STATE = "background-command-run-state";
export const BACKGROUND_COMMAND_RECEIPT = "background-command-receipt";

/** Only the built-in tool can identify a terminal reply. Never infer one from script-written JSON. */
const terminalReplies = new WeakMap<TextContent, { callId: string; jobIds: string[]; text: string }>();

export function markTerminalReplies(callId: string, block: TextContent, jobIds: string[]): void {
	terminalReplies.set(block, { callId, jobIds, text: block.text });
}

/** A replacement or an in-place edit by an extension invalidates the original block. */
export function shownJobIds(callId: string, block: TextContent | ImageContent): string[] {
	if (block.type !== "text") return [];
	const reply = terminalReplies.get(block);
	return reply?.callId === callId && reply.text === block.text ? reply.jobIds : [];
}

/** Index journal receipts without copying the full session tree after every append. */
export class BackgroundCommandReceipts {
	readonly seen = new Set<string>();
	readonly pending = new Set<string>();
	readonly wakeAllowedOnBind: Set<string> | undefined;
	private readonly indexed = new Set<string>();
	private journal?: { path: string; dev: number; ino: number; offset: number };

	constructor(owner: ReadonlySessionManager) {
		let wakeAllowed: Set<string> | undefined;
		for (const entry of owner.getEntries({ images: "defer" })) {
			this.indexed.add(entry.id);
			this.record(entry);
			if (entry.type === "custom" && entry.customType === BACKGROUND_COMMAND_RUN_STATE) {
				if (entry.data === true) wakeAllowed = new Set();
				else if (entry.data === false) wakeAllowed = undefined;
				else if (typeof entry.data === "string") wakeAllowed?.add(entry.data);
			}
		}
		this.wakeAllowedOnBind = wakeAllowed;
	}

	/** Check the final blocks after all message_end handlers, including any that abort the turn. */
	codemodeReceipts(results: ToolResultMessage[]): string[] {
		const ids = new Set<string>();
		for (const result of results) {
			if (result.toolName !== "codemode" || result.isError) continue;
			for (const block of result.content) {
				for (const id of shownJobIds(result.toolCallId, block)) {
					if (!this.seen.has(id)) ids.add(id);
				}
			}
		}
		return [...ids];
	}

	/** Follow only new entries, even when the session switches to a different branch. */
	update(owner: ReadonlySessionManager): void {
		for (let id = owner.getLeafId(); id && !this.indexed.has(id); ) {
			const entry = owner.getEntry(id);
			if (!entry) break;
			this.indexed.add(entry.id);
			this.record(entry);
			id = entry.parentId;
		}
	}

	/** Tail changes from other processes. Call only while holding the delivery lease. */
	async recover(path: string, signal: AbortSignal): Promise<void> {
		const file = await open(path, "r").catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (!file) return;
		try {
			const { dev, ino, size } = await file.stat();
			const previous = this.journal;
			const start =
				previous?.path === path && previous.dev === dev && previous.ino === ino && previous.offset <= size
					? previous.offset
					: 0;
			if (start === size) return;
			// Don't advance past a concurrent partial write; retry this range on the next lease.
			const lastByte = Buffer.alloc(1);
			await file.read(lastByte, 0, 1, size - 1);
			signal.throwIfAborted();
			const input = file.createReadStream({ start, end: size - 1, signal });
			const lines = createInterface({ input, crlfDelay: Infinity });
			try {
				for await (const line of lines) {
					signal.throwIfAborted();
					for (const entry of parseSessionEntries(line)) this.record(entry, "journal");
				}
				signal.throwIfAborted();
				if (lastByte[0] === 10) this.journal = { path, dev, ino, offset: size };
			} finally {
				lines.close();
				input.destroy();
			}
		} finally {
			await file.close();
		}
	}

	private record(entry: FileEntry, source: "memory" | "journal" = "memory"): void {
		if (entry.type === "custom_message" && entry.customType === BACKGROUND_COMMAND_NOTICE) {
			const details = entry.details as { jobIds?: string[] } | undefined;
			for (const id of details?.jobIds ?? []) {
				this.seen.add(id);
				if (source === "journal") this.pending.delete(id);
			}
		}
		if (entry.type === "custom" && entry.customType === BACKGROUND_COMMAND_RECEIPT && Array.isArray(entry.data)) {
			for (const id of entry.data) if (typeof id === "string") this.seen.add(id);
		}
		if (
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			entry.message.toolName === "background_command" &&
			!entry.message.isError
		) {
			const details = entry.message.details as
				| { id?: string; status?: string; jobs?: { id: string; status: string }[] }
				| undefined;
			for (const job of details?.jobs ??
				(details?.id && details.status ? [{ id: details.id, status: details.status }] : [])) {
				if (job.status !== "starting" && job.status !== "running") this.seen.add(job.id);
			}
		}
	}
}
