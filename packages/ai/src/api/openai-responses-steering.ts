import { equal } from "@earendil-works/pi-schema";
import type {
	ResponseInput,
	ResponseSteerEvent,
	ResponseSteerPendingEvent,
	ResponsesServerEvent,
} from "openai/resources/responses/responses.js";
import type { Model, OpenAIResponsesReplay, StreamOptions, TranscriptContext, UserMessage } from "../types.ts";
import { shortHash } from "../utils/hash.ts";
import { normalizeContext } from "../utils/transcript.ts";
import { downgradeUnsupportedMedia } from "../utils/transform-messages.ts";
import { convertResponsesMessages, OPENAI_RESPONSES_TOOL_CALL_PROVIDERS } from "./openai-responses-shared.ts";

type Queue = NonNullable<StreamOptions["steering"]>;
type SteeringEvent = Extract<ResponsesServerEvent, { type: `response.steer.${string}` }>;
type Submission = { parentId: string; messages: UserMessage[]; input: ResponseInput; restore: () => void };
type Phase =
	| { kind: "listening"; signal: AbortSignal; offer: () => void }
	| { kind: "sent"; submission: Submission }
	| { kind: "accepted"; submission: Submission; id: string };

export interface PendingSteering {
	id: string;
	model: string;
	input: ResponseInput;
	required: ResponseSteerPendingEvent["required_input"];
}

export function isSteeringEvent(event: ResponsesServerEvent): event is SteeringEvent {
	return (
		event.type === "response.steer.accepted" ||
		event.type === "response.steer.pending" ||
		event.type === "response.steer.failed"
	);
}

/** A submission belongs to one response on one live socket. Only a successor's creation commits it. */
export class ResponsesSteering {
	private phase?: Phase;
	private readonly queue: Queue;
	private readonly model: Model<"openai-responses">;
	private readonly socket: { send(event: ResponseSteerEvent): void };
	private readonly signal?: AbortSignal;

	constructor(
		queue: Queue,
		model: Model<"openai-responses">,
		socket: { send(event: ResponseSteerEvent): void },
		signal?: AbortSignal,
	) {
		this.queue = queue;
		this.model = model;
		this.socket = socket;
		this.signal = signal;
	}

	start(parentId: string): void {
		const signal = this.queue.signal;
		const offer = () => {
			// The queue can be preparing attachments while the response reaches its terminal event.
			void this.queue
				.offer((messages, restore) => {
					if (this.phase?.kind !== "listening" || this.phase.offer !== offer || this.signal?.aborted) return false;
					if (!messages.length || downgradeUnsupportedMedia(messages, this.model) !== messages) return false;
					for (const { content } of messages) {
						if (typeof content === "string") continue;
						if (
							content.some(
								(part) =>
									part.type === "audio" || part.type === "video" || (part.type === "document" && part.source),
							)
						)
							return false;
					}
					const input = convertResponsesMessages(
						this.model,
						normalizeContext({ messages }),
						OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
					);
					if (input.length !== messages.length) return false;
					this.socket.send({
						type: "response.steer",
						previous_response_id: parentId,
						// The SDK requires type:"message"; the wire accepts the same implicit user items as response.create.
						input: input as ResponseSteerEvent["input"],
					});
					this.phase = { kind: "sent", submission: { parentId, messages, input, restore } };
					return true;
				})
				.catch(() => {
					// An unavailable offer leaves the ordinary queue in charge of delivery.
				});
		};
		this.phase = { kind: "listening", signal, offer };
		if (signal.aborted) offer();
		else signal.addEventListener("abort", offer, { once: true });
	}

	stopListening(): void {
		if (this.phase?.kind !== "listening") return;
		this.phase.signal.removeEventListener("abort", this.phase.offer);
		this.phase = undefined;
	}

	get outstanding(): boolean {
		return this.phase?.kind === "sent" || this.phase?.kind === "accepted";
	}

	observe(event: SteeringEvent): PendingSteering | undefined {
		const phase = this.phase;
		if (!phase || phase.kind === "listening" || event.steer.previous_response_id !== phase.submission.parentId)
			return;
		if (phase.kind === "accepted" && event.steer.id !== phase.id) return;
		switch (event.type) {
			case "response.steer.accepted":
				this.phase = { kind: "accepted", submission: phase.submission, id: event.steer.id };
				break;
			case "response.steer.failed":
				this.restore();
				break;
			case "response.steer.pending":
				// Restore for ordinary history after the tools. The next request either strips
				// this exact batch from its delta or abandons the socket before sending it.
				this.restore();
				return {
					id: event.steer.id,
					model: this.model.id,
					input: phase.submission.input,
					required:
						event.reason === "waiting_for_required_input" && Array.isArray(event.required_input)
							? event.required_input
							: [],
				};
		}
	}

	commit(parentId: string | null | undefined): Submission {
		const phase = this.phase;
		if (
			!phase ||
			phase.kind === "listening" ||
			(phase.kind === "sent" && !parentId) ||
			(parentId && phase.submission.parentId !== parentId)
		) {
			throw new Error("Unexpected OpenAI steering successor");
		}
		this.phase = undefined;
		return phase.submission;
	}

	restore(): void {
		this.stopListening();
		const phase = this.phase;
		this.phase = undefined;
		if (phase && phase.kind !== "listening") phase.submission.restore();
	}
}

/** The explicit continuation sends the saved outputs; the server prepends the queued input itself. */
export function matchPendingSteering(
	pending: PendingSteering,
	parentId: string,
	delta: ResponseInput,
	context: TranscriptContext,
): OpenAIResponsesReplay["steeringBeforeTools"] {
	const parent = context.messages.findLastIndex((msg) => msg.role === "assistant" && msg.responseId === parentId);
	if (parent === -1 || !pending.required.length) return;
	const results = context.messages.slice(parent + 1).filter((msg) => msg.role === "toolResult");
	for (const stub of pending.required) {
		if (stub.type !== "function_call_output" && stub.type !== "custom_tool_call_output") return;
		// Conversion repairs orphaned calls with synthetic errors. Only real saved results fulfill a pending steer.
		if (
			!results.some(
				(r) =>
					r.toolCallId.split("|")[0] === stub.call_id &&
					(stub.type !== "function_call_output" || r.toolName === stub.name),
			)
		)
			return;
		if (!delta.some((item) => item.type === stub.type && item.call_id === stub.call_id)) return;
	}
	const offset = delta.findIndex((item) => "role" in item && item.role === "user");
	if (offset === -1 || !pending.input.every((item, index) => equal(item, delta[offset + index]))) return;
	return { parentId, offset, hashes: pending.input.map((item) => shortHash(JSON.stringify(item))) };
}
