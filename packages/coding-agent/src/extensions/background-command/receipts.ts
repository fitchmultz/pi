import { type FileHandle, open } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { InputContent, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { parseSessionEntries } from "../../core/journal-entries.ts";
import { type FileEntry, type ReadonlySessionManager, readonlySessionEntries } from "../../core/session-manager.ts";
import { BACKGROUND_COMMAND_STATUSES } from "./jobs.ts";

export const BACKGROUND_COMMAND_NOTICE = "background-command-complete";
export const BACKGROUND_COMMAND_RUN_STATE = "background-command-run-state";
export const BACKGROUND_COMMAND_RECEIPT = "background-command-receipt";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEnoent(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function successfulBackgroundDetails(entry: FileEntry): { matched: true; details: unknown } | { matched: false } {
	if (
		entry.type === "message" &&
		entry.message.role === "toolResult" &&
		entry.message.toolName === "background_command" &&
		!entry.message.isError
	) {
		return { matched: true, details: entry.message.details };
	}
	return { matched: false };
}

function extractRecordedJobs(details: Record<string, unknown>): unknown[] {
	if (Array.isArray(details.jobs)) {
		return details.jobs;
	}
	if (typeof details.id === "string" && typeof details.status === "string") {
		return [{ id: details.id, status: details.status }];
	}
	return [];
}

/** Only the built-in tool can identify a terminal reply. Never infer one from script-written JSON. */
const terminalReplies = new WeakMap<TextContent, { callId: string; jobIds: string[]; text: string }>();

export function markTerminalReplies(callId: string, block: TextContent, jobIds: string[]): void {
	terminalReplies.set(block, { callId, jobIds, text: block.text });
}

/** A replacement or an in-place edit by an extension invalidates the original block. */
export function shownJobIds(callId: string, block: InputContent): string[] {
	if (block.type !== "text") {
		return [];
	}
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
		for (const entry of readonlySessionEntries(owner)) {
			this.indexed.add(entry.id);
			this.record(entry);
			if (entry.type === "custom" && entry.customType === BACKGROUND_COMMAND_RUN_STATE) {
				if (entry.data === true) {
					wakeAllowed = new Set();
				} else if (entry.data === false) {
					wakeAllowed = undefined;
				} else if (typeof entry.data === "string") {
					wakeAllowed?.add(entry.data);
				}
			}
		}
		this.wakeAllowedOnBind = wakeAllowed;
	}

	/** Check the final blocks after all message_end handlers, including any that abort the turn. */
	codemodeReceipts(results: ToolResultMessage[]): string[] {
		const ids = new Set<string>();
		for (const result of results) {
			if (result.toolName !== "codemode" || result.isError) {
				continue;
			}
			this.collectCodemodeIds(result, ids);
		}
		return [...ids];
	}

	/** Follow only new entries, even when the session switches to a different branch. */
	update(owner: ReadonlySessionManager): void {
		for (let id = owner.getLeafId(); id !== null && id !== "" && !this.indexed.has(id); ) {
			const entry = owner.getEntry(id);
			if (!entry) {
				break;
			}
			this.indexed.add(entry.id);
			this.record(entry);
			id = entry.parentId;
		}
	}

	/** Tail changes from other processes. Call only while holding the delivery lease. */
	async recover(path: string, signal: AbortSignal): Promise<void> {
		const file = await open(path, "r").catch((error: unknown) => {
			if (!isEnoent(error)) {
				throw error;
			}
			return;
		});
		if (!file) {
			return;
		}
		try {
			await this.recoverFromHandle(file, path, signal);
		} finally {
			await file.close();
		}
	}

	private collectCodemodeIds(result: ToolResultMessage, ids: Set<string>): void {
		for (const block of result.content) {
			for (const id of shownJobIds(result.toolCallId, block)) {
				if (!this.seen.has(id)) {
					ids.add(id);
				}
			}
		}
	}

	private async recoverFromHandle(file: FileHandle, path: string, signal: AbortSignal): Promise<void> {
		const { dev, ino, size } = await file.stat();
		const previous = this.journal;
		const start =
			previous?.path === path && previous.dev === dev && previous.ino === ino && previous.offset <= size
				? previous.offset
				: 0;
		if (start === size) {
			return;
		}
		// Don't advance past a concurrent partial write; retry this range on the next lease.
		const lastByte = Buffer.alloc(1);
		await file.read(lastByte, 0, 1, size - 1);
		signal.throwIfAborted();
		const input = file.createReadStream({ start, end: size - 1, signal });
		const lines = createInterface({ input, crlfDelay: Infinity });
		try {
			for await (const line of lines) {
				signal.throwIfAborted();
				this.recordJournalLine(line);
			}
			signal.throwIfAborted();
			if (lastByte[0] === 10) {
				this.journal = { path, dev, ino, offset: size };
			}
		} finally {
			lines.close();
			input.destroy();
		}
	}

	private recordJournalLine(line: string): void {
		for (const entry of parseSessionEntries(line)) {
			this.record(entry, "journal");
		}
	}

	private record(entry: FileEntry, source: "memory" | "journal" = "memory"): void {
		if (entry.type === "custom_message" && entry.customType === BACKGROUND_COMMAND_NOTICE) {
			this.recordNotice(entry.details, source);
		} else if (entry.type === "custom" && entry.customType === BACKGROUND_COMMAND_RECEIPT) {
			if (Array.isArray(entry.data)) {
				this.recordReceiptIds(entry.data);
			}
		} else {
			const result = successfulBackgroundDetails(entry);
			if (result.matched) {
				this.recordToolResult(result.details);
			}
		}
	}

	private recordNotice(details: unknown, source: "memory" | "journal"): void {
		if (!isRecord(details) || !Array.isArray(details.jobIds)) {
			return;
		}
		for (const id of details.jobIds) {
			if (typeof id !== "string") {
				continue;
			}
			this.seen.add(id);
			if (source === "journal") {
				this.pending.delete(id);
			}
		}
	}

	private recordReceiptIds(data: unknown[]): void {
		for (const id of data) {
			if (typeof id === "string") {
				this.seen.add(id);
			}
		}
	}

	private recordToolResult(details: unknown): void {
		if (!isRecord(details)) {
			return;
		}
		for (const job of extractRecordedJobs(details)) {
			if (!isRecord(job) || typeof job.id !== "string" || typeof job.status !== "string") {
				continue;
			}
			if (!BACKGROUND_COMMAND_STATUSES.has(job.status)) {
				continue;
			}
			if (job.status !== "starting" && job.status !== "running") {
				this.seen.add(job.id);
			}
		}
	}
}
