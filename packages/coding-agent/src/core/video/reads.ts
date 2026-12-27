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
type ReadState =
	| { kind: "pending" }
	| { kind: "decoding"; controller: AbortController; result: Promise<Slice>; waiters: number }
	| { kind: "cached"; slice: Slice };

// Only this text is journaled. It also remains useful after cache eviction, compaction or a restart.
const replay =
	"Video slice requested. If its media is no longer attached, use recorded observations and tile coverage. For missing details, request a shorter interval or smaller crop separately.";
const replayBytes = Buffer.byteLength(JSON.stringify(replay));

function diagnostic(output: string): Slice {
	return { output, audioBytes: 0, bytes: Buffer.byteLength(JSON.stringify(output)) };
}

class VideoReadEntry {
	readonly itemId?: string;
	readonly source: ClientVideoSource;
	readonly params: Static<typeof readParameters>;
	bytes = 0;
	state: ReadState = { kind: "pending" };

	constructor(itemId: string | undefined, source: ClientVideoSource, params: Static<typeof readParameters>) {
		this.itemId = itemId;
		this.source = source;
		this.params = params;
	}

	setBytes(bytes: number): void {
		this.bytes = bytes;
	}

	private async decode(bytes: number, signal: AbortSignal): Promise<Slice> {
		try {
			const slice = await readClientVideo(this.source, this.params, bytes, signal);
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
	async getSlice(bytes: number, signal?: AbortSignal): Promise<Slice> {
		signal?.throwIfAborted();
		if (this.state.kind === "cached") {
			return this.state.slice;
		}
		if (this.state.kind === "pending") {
			const controller = new AbortController();
			this.state = { kind: "decoding", controller, result: this.decode(bytes, controller.signal), waiters: 0 };
		}
		const task = this.state;
		task.waiters++;
		try {
			const slice = await raceWithAbortSignal(task.result, signal);
			signal?.throwIfAborted();
			this.state = { kind: "cached", slice };
			return slice;
		} finally {
			if (--task.waiters === 0 && this.state === task) {
				this.state = { kind: "pending" };
				task.controller.abort();
				await task.result.catch(() => undefined);
			}
		}
	}
}

function collectVideoReferences(item: Record<PropertyKey, unknown>, references: Set<string>): void {
	if (item.role !== "user" || !Array.isArray(item.content)) {
		return;
	}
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

function isMatchingReadCall(
	item: Record<PropertyKey, unknown>,
	read: VideoReadEntry | undefined,
	references: ReadonlySet<string>,
): read is VideoReadEntry {
	return (
		read !== undefined &&
		read.itemId === item.id &&
		read.source.videoId === item.video_id &&
		references.has(read.source.videoId)
	);
}

interface MatchedRead {
	index: number;
	item: Record<PropertyKey, unknown>;
	callId: string;
	read: VideoReadEntry;
}

export class ClientVideoReads {
	private readonly reads = new Map<string, VideoReadEntry>();
	private bytes = 0;

	/** Decode once, when the exact remaining budget is known, and reuse that slice for retries and replay. */
	schedule(
		item: { call_id: string; id?: string },
		source: ClientVideoSource,
		params: Static<typeof readParameters>,
	): string {
		this.bytes -= this.reads.get(item.call_id)?.bytes ?? 0;
		this.reads.set(item.call_id, new VideoReadEntry(item.id, source, params));
		return replay;
	}

	async apply(payload: unknown, limit = Infinity, signal?: AbortSignal): Promise<unknown> {
		signal?.throwIfAborted();
		const target = this.extractPayloadInput(payload);
		if (!target) {
			return payload;
		}
		const matches = this.match(target.items);
		if (matches.length === 0) {
			return payload;
		}
		const max = Math.min(limit, constants.MAX_STRING_LENGTH);
		let remaining = max - Buffer.byteLength(JSON.stringify(payload));
		let audio = clientVideoAudioBudget;
		const input = target.items.slice();
		// Newest first. A tile notice is a separate input item: the output can hold either media or text.
		for (const match of matches.reverse()) {
			const available = remaining + replayBytes;
			const applied = await this.resolveMatch(match, available, audio, max, signal);
			if (!applied) {
				continue;
			}
			remaining = applied.remaining;
			audio = applied.audio;
			input[match.index] = { ...match.item, output: applied.slice.output };
			if (applied.slice.tileNotice !== undefined && applied.slice.tileNotice !== "") {
				input.splice(match.index + 1, 0, tileMessage(applied.slice.tileNotice));
			}
		}
		return { ...target.payload, input };
	}

	private extractPayloadInput(
		payload: unknown,
	): { payload: Record<PropertyKey, unknown>; items: unknown[] } | undefined {
		if (this.reads.size === 0 || !Guard.IsObjectNotArray(payload) || !Array.isArray(payload.input)) {
			return undefined;
		}
		return { payload, items: payload.input };
	}

	private async resolveMatch(
		match: MatchedRead,
		available: number,
		audio: number,
		max: number,
		signal: AbortSignal | undefined,
	): Promise<{ slice: Slice; remaining: number; audio: number } | undefined> {
		const slice = await match.read.getSlice(available, signal);
		const bytes = slice.bytes + tileMessageBytes(slice.tileNotice);
		this.recordBytes(match.callId, match.read, bytes, max);
		if (bytes > available || slice.audioBytes > audio) {
			return undefined;
		}
		return { slice, remaining: available - bytes, audio: audio - slice.audioBytes };
	}

	private recordBytes(callId: string, read: VideoReadEntry, bytes: number, max: number): void {
		if (read.bytes === 0 && this.reads.get(callId) === read) {
			read.setBytes(bytes);
			this.bytes += bytes;
			this.trim(max);
		}
	}

	// A hook or compaction may remove a source. Never decode its orphaned calls or append their tile notices.
	private match(items: unknown[]): MatchedRead[] {
		const references = new Set<string>();
		const calls = new Map<string, VideoReadEntry>();
		const matches: MatchedRead[] = [];
		for (const [index, item] of items.entries()) {
			if (!Guard.IsObjectNotArray(item)) {
				continue;
			}
			collectVideoReferences(item, references);
			if (item.execution !== "client" || typeof item.call_id !== "string") {
				continue;
			}
			this.recordMatch(item, index, references, calls, matches);
		}
		return matches;
	}

	private recordMatch(
		item: Record<PropertyKey, unknown>,
		index: number,
		references: ReadonlySet<string>,
		calls: Map<string, VideoReadEntry>,
		matches: MatchedRead[],
	): void {
		if (typeof item.call_id !== "string") {
			return;
		}
		if (item.type === "video_read_call") {
			const read = this.reads.get(item.call_id);
			if (isMatchingReadCall(item, read, references)) {
				calls.set(item.call_id, read);
			}
			return;
		}
		if (item.type === "video_read_call_output" && item.output === replay) {
			const read = calls.get(item.call_id);
			if (read) {
				matches.push({ index, item, callId: item.call_id, read });
			}
		}
	}

	private trim(max: number): void {
		for (const [id, read] of this.reads) {
			if (this.bytes <= max) {
				break;
			}
			if (read.bytes === 0) {
				continue;
			}
			this.bytes -= read.bytes;
			this.reads.delete(id);
		}
	}

	async dispose(): Promise<void> {
		const pending: Promise<Slice>[] = [];
		for (const { state } of this.reads.values()) {
			if (state.kind !== "decoding") {
				continue;
			}
			state.controller.abort();
			pending.push(state.result);
		}
		this.reads.clear();
		this.bytes = 0;
		await Promise.allSettled(pending);
	}
}
