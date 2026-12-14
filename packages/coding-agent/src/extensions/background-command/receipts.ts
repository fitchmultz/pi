import { hash } from "node:crypto";
import { open } from "node:fs/promises";
import { createInterface } from "node:readline";
import { contentText, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import { parseSessionEntries } from "../../core/journal-entries.ts";
import type { FileEntry, ReadonlySessionManager } from "../../core/session-manager.ts";

export const BACKGROUND_COMMAND_NOTICE = "background-command-complete";
export const BACKGROUND_COMMAND_RUN_STATE = "background-command-run-state";

/** Only the built-in tool can identify a terminal reply. Never infer one from script-written JSON. */
interface TerminalReply {
	callId: string;
	jobId: string;
	text: string;
}
export const terminalReplies = new WeakMap<TextContent, TerminalReply>();

export interface BackgroundCommandReceipt {
	jobIds: string[];
	textHash: string;
}

/** Record only complete replies still present after script formatting and truncation. */
export function visibleStatusReceipt(
	replies: ReadonlyMap<string, string>,
	content: (TextContent | ImageContent)[],
): BackgroundCommandReceipt | undefined {
	const jobIds: string[] = [];
	for (const [id, text] of replies) {
		if (content.some((item) => item.type === "text" && item.text.includes(text))) jobIds.push(id);
	}
	return jobIds.length ? { jobIds, textHash: hash("sha256", contentText(content)) } : undefined;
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
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.isError) return;
		if (entry.message.toolName === "codemode") {
			const details = entry.message.details as { backgroundCommandReceipt?: BackgroundCommandReceipt } | undefined;
			const receipt = details?.backgroundCommandReceipt;
			// A later tool_result or message_end hook may have replaced the visible output.
			if (
				Array.isArray(receipt?.jobIds) &&
				receipt.textHash === hash("sha256", contentText(entry.message.content))
			) {
				for (const id of receipt.jobIds) this.seen.add(id);
			}
		}
		if (entry.message.toolName === "background_command") {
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
