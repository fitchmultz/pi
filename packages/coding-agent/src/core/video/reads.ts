/** Fit native video call results after provider hooks have finished changing the request. */
import { constants } from "node:buffer";
import type { Static } from "typebox";
import { Guard } from "typebox/guard";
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
	videoId: string;
	state: { kind: "pending"; decode: (bytes: number) => Promise<Slice> } | { kind: "started"; result: Promise<Slice> };
	bytes: number;
};

// Only this text is journaled. It also remains useful after cache eviction, compaction or a restart.
const replay =
	"Video slice requested. If its media is no longer attached, use recorded observations and tile coverage. For missing details, request a shorter interval or smaller crop separately.";
const replayBytes = Buffer.byteLength(JSON.stringify(replay));

function diagnostic(output: string): Slice {
	return { output, audioBytes: 0, bytes: Buffer.byteLength(JSON.stringify(output)) };
}

export class ClientVideoReads {
	private readonly reads = new Map<string, Read>();
	private bytes = 0;

	/** Decode once, when the exact remaining budget is known, and reuse that slice for retries and replay. */
	schedule(
		item: { call_id: string; id?: string },
		source: ClientVideoSource,
		params: Static<typeof readParameters>,
		signal?: AbortSignal,
	): string {
		this.bytes -= this.reads.get(item.call_id)?.bytes ?? 0;
		this.reads.set(item.call_id, {
			itemId: item.id,
			videoId: source.videoId,
			bytes: 0,
			state: {
				kind: "pending",
				async decode(bytes) {
					try {
						signal?.throwIfAborted();
						const read = await readClientVideo(source, params, bytes, signal);
						return read ?? diagnostic("No requested media is available. Try another interval or modality.");
					} catch (error) {
						if (signal?.aborted) return diagnostic("Video read cancelled. Retry this interval.");
						return diagnostic(
							error instanceof Error ? error.message : "Could not decode this video. Try a shorter interval.",
						);
					}
				},
			},
		});
		return replay;
	}

	async apply(payload: unknown, limit = Infinity): Promise<unknown> {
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
			if (read.state.kind === "pending") {
				read.state = { kind: "started", result: read.state.decode(available) };
			}
			const slice = await read.state.result;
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
				if (read && read.itemId === item.id && read.videoId === item.video_id && references.has(read.videoId)) {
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

	clear(): void {
		this.reads.clear();
		this.bytes = 0;
	}
}
