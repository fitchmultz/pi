/** Keep Astra's local files and decoded slices out of the transcript. */
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import type { AgentMessage, AgentState, AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	type Api,
	getRecordedVideoCall,
	type Model,
	type ToolCall,
	type TranscriptContext,
	type VideoContent,
} from "@earendil-works/pi-ai";
import type { MediaFile } from "../../utils/media-file.ts";
import { writeOutputFile } from "../../utils/output-files.ts";
import type { TypeBoxAgentTool } from "../tools/tool-definition-wrapper.ts";
import {
	assertSameClientVideo,
	type ClientVideoSource,
	clientVideoId,
	metadataParameters,
	probeClientVideo,
	readParameters,
} from "./decode.ts";
import { prepareFileMedia } from "./prepare.ts";
import { ClientVideoReads } from "./reads.ts";

type Attachment =
	| { kind: "file"; videoId: string; file: MediaFile }
	| { kind: "inline"; videoId: string; data: string }
	| { kind: "omit"; reason: string };

function hasUnsupportedAstraOptions(options: VideoContent["options"]): boolean {
	if (!options) {
		return false;
	}
	const { startSec, endSec, layers, resolution, processing, fps } = options;
	return (
		startSec !== undefined ||
		endSec !== undefined ||
		layers !== undefined ||
		resolution !== undefined ||
		processing === "static" ||
		(processing !== undefined && fps !== undefined)
	);
}

function attachment({ source, data, options }: VideoContent): Attachment {
	const fps = options?.fps;
	if (hasUnsupportedAstraOptions(options)) {
		return { kind: "omit", reason: "Astra supports only fps or processing ('auto' or 'agentic'), one at a time" };
	}
	if (fps !== undefined && !(Number.isFinite(fps) && fps > 0)) {
		return { kind: "omit", reason: "fps must be finite and positive" };
	}
	if (source?.kind === "file") {
		return { kind: "file", videoId: clientVideoId(source, fps), file: source };
	}
	if (data === undefined) {
		return { kind: "omit", reason: "attach a local file or inline video for Astra" };
	}
	// The temporary path changes when a journal is reopened. Keep the ID stable across that boundary.
	const digest = createHash("sha256")
		.update(data)
		.update(`:${fps ?? ""}`)
		.digest("hex");
	return { kind: "inline", videoId: `video_${digest.slice(0, 32)}`, data };
}

function attached(messages: readonly AgentMessage[], videoId: string): boolean {
	return messages.some(
		(message) =>
			(message.role === "user" || message.role === "toolResult" || message.role === "custom") &&
			typeof message.content !== "string" &&
			message.content.some((part) => {
				if (part.type !== "video") {
					return false;
				}
				const clip = attachment(part);
				return clip.kind !== "omit" && clip.videoId === videoId;
			}),
	);
}

function textResult(text: string): AgentToolResult<undefined> {
	return { content: [{ type: "text", text }], details: undefined };
}

/** One per ModelRuntime. Concurrent streams share probes, not a mutable current attachment list. */
export class ClientVideoRuntime {
	private readonly sources = new Map<string, ClientVideoSource>();
	private readonly temporary = new Map<string, Promise<string>>();
	private readonly reads = new ClientVideoReads();

	prepare(_model: Model<Api>, context: TranscriptContext, signal?: AbortSignal): Promise<TranscriptContext> {
		return prepareFileMedia(context, (video) =>
			video.type === "video" ? this.prepareVideoPart(video, signal) : video,
		);
	}

	private async prepareVideoPart(video: VideoContent, signal?: AbortSignal): Promise<VideoContent | string> {
		signal?.throwIfAborted();
		const { options, mimeType } = video;
		const clip = attachment(video);
		if (clip.kind === "omit") {
			return clip.reason;
		}
		const { videoId } = clip;
		try {
			await this.ensureProbed(clip, options?.fps, signal);
			signal?.throwIfAborted();
			return { type: "video", mimeType, source: { kind: "client", videoId }, ...(options && { options }) };
		} catch (error) {
			signal?.throwIfAborted();
			return error instanceof Error ? error.message : "could not inspect the video; attach it again";
		}
	}

	private async ensureProbed(
		clip: Exclude<Attachment, { kind: "omit" }>,
		fps: number | undefined,
		signal: AbortSignal | undefined,
	): Promise<void> {
		const cached = this.sources.get(clip.videoId);
		if (cached) {
			await assertSameClientVideo(cached);
			return;
		}
		const file = clip.kind === "inline" ? await this.inlineFile(clip.videoId, clip.data) : clip.file;
		// A cancelled cache warm must not cancel another stream's probe of the same file.
		const source = await probeClientVideo(file, signal, fps, clip.videoId);
		this.sources.set(clip.videoId, source);
	}

	private inlineFile(videoId: string, data: string): Promise<string> {
		const cached = this.temporary.get(videoId);
		if (cached) {
			return cached;
		}
		const path = writeOutputFile("pi-video", "", Buffer.from(data, "base64")).catch(() => {
			this.temporary.delete(videoId);
			throw new Error("Could not save the video for decoding. Check temporary disk space.");
		});
		this.temporary.set(videoId, path);
		return path;
	}

	/** Resolve only native client calls, never ordinary functions with the same name. */
	toolForCall(call: ToolCall, messages: readonly AgentMessage[]): AgentState["tools"][number] | undefined {
		const item = getRecordedVideoCall(call);
		if (!item) {
			return undefined;
		}
		const resolve = async (id: string, signal?: AbortSignal) => {
			signal?.throwIfAborted();
			const source = this.sources.get(id);
			if (!source || id !== item.video_id || !attached(messages, id)) {
				throw new Error("Unknown video reference. Attach the clip again.");
			}
			await assertSameClientVideo(source);
			signal?.throwIfAborted();
			return source;
		};
		if (item.type === "video_metadata_call") {
			const tool: TypeBoxAgentTool<typeof metadataParameters> = {
				name: item.type,
				label: "Read video metadata",
				description: "Read metadata for an attached video.",
				parameters: metadataParameters,
				execute: async (_id, params, signal) =>
					textResult(JSON.stringify((await resolve(params.video_id, signal)).metadata)),
			};
			return tool;
		}
		const tool: TypeBoxAgentTool<typeof readParameters> = {
			name: item.type,
			label: "Read video slice",
			description: "Read frames or audio from an attached video.",
			parameters: readParameters,
			execute: async (_id, params, signal) => {
				const source = await resolve(params.video_id, signal);
				return textResult(this.reads.schedule(item, source, params));
			},
		};
		return tool;
	}

	apply(payload: unknown, model: Model<Api>, signal?: AbortSignal): Promise<unknown> {
		return this.reads.apply(payload, model.inputLimits?.maxRequestBytes, signal);
	}

	async dispose(): Promise<void> {
		this.sources.clear();
		await this.reads.dispose();
		const files = await Promise.allSettled(this.temporary.values());
		const removals = await Promise.allSettled(
			files.filter((file) => file.status === "fulfilled").map((file) => rm(file.value, { force: true })),
		);
		this.temporary.clear();
		const failures = removals
			.filter((result) => result.status === "rejected")
			.map((result): unknown => result.reason);
		if (failures.length > 0) {
			throw new AggregateError(failures, "Failed to remove temporary video files.");
		}
	}
}
