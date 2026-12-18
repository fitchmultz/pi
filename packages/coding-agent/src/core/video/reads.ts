/** Fit native video call results after provider hooks have finished changing the request. */
import { constants } from "node:buffer";
import type { Static } from "typebox";
import { Guard } from "typebox/guard";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import {
	type ClientVideoRead,
	type ClientVideoSource,
	clientVideoAudioBudget,
	readClientVideo,
	type readParameters,
	tileMessage,
	tileMessageBytes,
} from "./decode.ts";

type Slice = Omit<ClientVideoRead, "output"> & { output: ClientVideoRead["output"] | string };
type Read = {
	itemId?: string;
	source: ClientVideoSource;
	params: Static<typeof readParameters>;
	state:
		| { kind: "pending" }
		| { kind: "decoding"; controller: AbortController; result: Promise<Slice>; waiters: number }
		| { kind: "cached"; slice: Slice };
	bytes: number;
};

// Only this text is journaled. It also remains useful after cache eviction, compaction or a restart.
const replay =
	"Video slice requested. If its media is no longer attached, use recorded observations and tile coverage. For missing details, request a shorter interval or smaller crop separately.";
const replayBytes = Buffer.byteLength(JSON.stringify(replay));

function diagnostic(output: string): Slice {
	return { output, audioBytes: 0, bytes: Buffer.byteLength(JSON.stringify(output)) };
}

async function decode(read: Read, bytes: number, signal: AbortSignal): Promise<Slice> {
	try {
		const slice = await readClientVideo(read.source, read.params, bytes, signal);
		signal.throwIfAborted();
		return slice ?? diagnostic("No requested media is available. Try another interval or modality.");
	} catch (error) {
		signal.throwIfAborted();
		return diagnostic(
			error instanceof Error ? error.message : "Could not decode this video. Try a shorter interval.",
		);
	}
}

// A cache warm and the foreground turn may need the same slice. Only the last waiter can cancel its decoder.
async function getSlice(read: Read, bytes: number, signal?: AbortSignal): Promise<Slice> {
	signal?.throwIfAborted();
	if (read.state.kind === "cached") return read.state.slice;
	if (read.state.kind === "pending") {
		const controller = new AbortController();
		read.state = { kind: "decoding", controller, result: decode(read, bytes, controller.signal), waiters: 0 };
	}
	const task = read.state;
	task.waiters++;
	try {
		const slice = await raceWithAbortSignal(task.result, signal);
		signal?.throwIfAborted();
		read.state = { kind: "cached", slice };
		return slice;
	} finally {
		if (--task.waiters === 0 && read.state === task) {
			read.state = { kind: "pending" };
			task.controller.abort();
			await task.result.catch(() => {});
		}
	}
}

export class ClientVideoReads {
	private readonly reads = new Map<string, Read>();
	private bytes = 0;

	/** Decode once, when the exact remaining budget is known, and reuse that slice for retries and replay. */
	schedule(
		item: { call_id: string; id?: string },
		source: ClientVideoSource,
		params: Static<typeof readParameters>,
	): string {
		this.bytes -= this.reads.get(item.call_id)?.bytes ?? 0;
		this.reads.set(item.call_id, {
			itemId: item.id,
			source,
			params,
			bytes: 0,
			state: { kind: "pending" },
		});
		return replay;
	}

	async apply(payload: unknown, limit = Infinity, signal?: AbortSignal): Promise<unknown> {
		signal?.throwIfAborted();
		if (!this.reads.size || !Guard.IsObjectNotArray(payload) || !Array.isArray(payload.input)) return payload;
		const items: unknown[] = payload.input;
		const matches = this.match(items);
		if (!matches.length) return payload;
		const max = Math.min(limit, constants.MAX_STRING_LENGTH);
		let remaining = max - Buffer.byteLength(JSON.stringify(payload));
		let audio = clientVideoAudioBudget;
		const input = items.slice();
		// Newest first. A tile notice is a separate input item: the output can hold either media or text.
		for (const { index, item, callId, read } of matches.reverse()) {
			const available = remaining + replayBytes;
			const slice = await getSlice(read, available, signal);
			const bytes = slice.bytes + tileMessageBytes(slice.tileNotice);
			if (!read.bytes && this.reads.get(callId) === read) {
				read.bytes = bytes;
				this.bytes += bytes;
				this.trim(max);
			}
			if (bytes > available || slice.audioBytes > audio) continue;
			remaining = available - bytes;
			audio -= slice.audioBytes;
			input[index] = { ...item, output: slice.output };
			if (slice.tileNotice) input.splice(index + 1, 0, tileMessage(slice.tileNotice));
		}
		return { ...payload, input };
	}

	// A hook or compaction may remove a source. Never decode its orphaned calls or append their tile notices.
	private match(items: unknown[]) {
		const references = new Set<string>();
		const calls = new Map<string, Read>();
		const matches: { index: number; item: Record<PropertyKey, unknown>; callId: string; read: Read }[] = [];
		for (const [index, item] of items.entries()) {
			if (!Guard.IsObjectNotArray(item)) continue;
			if (item.role === "user" && Array.isArray(item.content)) {
				for (const part of item.content as unknown[]) {
					if (
						Guard.IsObjectNotArray(part) &&
						part.type === "input_video_reference" &&
						part.execution === "client" &&
						typeof part.video_id === "string"
					) {
						references.add(part.video_id);
					}
				}
			}
			if (item.execution !== "client" || typeof item.call_id !== "string") continue;
			if (item.type === "video_read_call") {
				const read = this.reads.get(item.call_id);
				if (
					read &&
					read.itemId === item.id &&
					read.source.videoId === item.video_id &&
					references.has(read.source.videoId)
				) {
					calls.set(item.call_id, read);
				}
			} else if (item.type === "video_read_call_output" && item.output === replay) {
				const read = calls.get(item.call_id);
				if (read) matches.push({ index, item, callId: item.call_id, read });
			}
		}
		return matches;
	}

	private trim(max: number): void {
		for (const [id, read] of this.reads) {
			if (this.bytes <= max) break;
			if (!read.bytes) continue;
			this.bytes -= read.bytes;
			this.reads.delete(id);
		}
	}

	async dispose(): Promise<void> {
		const pending: Promise<Slice>[] = [];
		for (const { state } of this.reads.values()) {
			if (state.kind !== "decoding") continue;
			state.controller.abort();
			pending.push(state.result);
		}
		this.reads.clear();
		this.bytes = 0;
		await Promise.allSettled(pending);
	}
}
