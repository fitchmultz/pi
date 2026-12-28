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
type Submission = {
	parentId: string;
	messages: UserMessage[];
	input: ResponseInput;
	restore: () => void;
	signal: AbortSignal;
	revision: number | undefined;
};
type Phase =
	| { kind: "listening"; signal: AbortSignal; offer: () => void }
	| { kind: "sent"; submission: Submission }
	| { kind: "accepted"; submission: Submission; id: string };
type Listening = { readonly signal: AbortSignal; readonly revision: number | undefined };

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

function canSteer({ content }: UserMessage): boolean {
	if (typeof content === "string") {
		return true;
	}
	return !content.some(
		(part) =>
			part.type === "audio" || part.type === "video" || (part.type === "document" && part.source !== undefined),
	);
}

// The steering wire format accepts implicit user messages from response.create, too.
function isSteerInput(input: ResponseInput): input is ResponseInput & ResponseSteerEvent["input"] {
	return input.every((item) => "role" in item && item.role === "user");
}

/** A submission belongs to one response on one live socket. Only a successor's creation commits it. */
export class ResponsesSteering {
	private phase?: Phase;
	private live = false;
	private readonly queue: Queue;
	private readonly model: Model<"openai-responses">;
	private readonly socket: { send: (event: ResponseSteerEvent) => void };
	private readonly signal?: AbortSignal;

	constructor(
		queue: Queue,
		model: Model<"openai-responses">,
		socket: { send: (event: ResponseSteerEvent) => void },
		signal?: AbortSignal,
	) {
		this.queue = queue;
		this.model = model;
		this.socket = socket;
		this.signal = signal;
	}

	start(parentId: string): void {
		this.live = true;
		this.listen(parentId);
	}

	private listen(parentId: string, previous?: Listening): void {
		const signal = this.queue.signal;
		const revision = this.queue.revision;
		const changed =
			previous !== undefined &&
			revision !== undefined &&
			previous.revision !== undefined &&
			revision !== previous.revision;
		if (previous !== undefined && !changed && (signal === previous.signal || signal.aborted)) {
			// Wait for a genuine change: an unchanged aborted signal is the declined batch, not a new offer.
			this.phase = undefined;
			return;
		}
		const offer = () => {
			const offerRevision = this.queue.revision;
			// The queue can be preparing attachments while the response reaches its terminal event.
			void this.queue
				.offer((messages, restore) => {
					if (!this.isListening(offer)) {
						return false;
					}
					if (
						messages.length === 0 ||
						downgradeUnsupportedMedia(messages, this.model) !== messages ||
						!messages.every(canSteer)
					) {
						return false;
					}
					const input = convertResponsesMessages(
						this.model,
						normalizeContext({ messages }),
						OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
					);
					if (input.length !== messages.length || !isSteerInput(input)) {
						return false;
					}
					this.socket.send({
						type: "response.steer",
						previous_response_id: parentId,
						input,
					});
					this.phase = {
						kind: "sent",
						submission: { parentId, messages, input, restore, signal, revision: offerRevision },
					};
					return true;
				})
				.catch(() => {
					// An unavailable offer leaves the ordinary queue in charge of delivery.
				})
				.finally(() => {
					if (this.isListening(offer)) {
						this.listen(parentId, { signal, revision: offerRevision });
					}
				});
		};
		this.phase = { kind: "listening", signal, offer };
		if (signal.aborted) {
			offer();
		} else {
			signal.addEventListener("abort", offer, { once: true });
		}
	}

	stopListening(): void {
		this.live = false;
		if (this.phase?.kind !== "listening") {
			return;
		}
		this.phase.signal.removeEventListener("abort", this.phase.offer);
		this.phase = undefined;
	}

	get outstanding(): boolean {
		return this.phase?.kind === "sent" || this.phase?.kind === "accepted";
	}

	observe(event: SteeringEvent): PendingSteering | undefined {
		const phase = this.phase;
		if (!phase || phase.kind === "listening" || event.steer.previous_response_id !== phase.submission.parentId) {
			return;
		}
		if (phase.kind === "accepted" && event.steer.id !== phase.id) {
			return;
		}
		switch (event.type) {
			case "response.steer.accepted":
				this.phase = { kind: "accepted", submission: phase.submission, id: event.steer.id };
				break;
			case "response.steer.failed": {
				this.phase = undefined;
				phase.submission.restore();
				if (this.live && this.signal?.aborted !== true) {
					this.listen(phase.submission.parentId, {
						signal: phase.submission.signal,
						revision: phase.submission.revision,
					});
				}
				break;
			}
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

	private isListening(offer: () => void): boolean {
		return this.phase?.kind === "listening" && this.phase.offer === offer && this.signal?.aborted !== true;
	}

	commit(parentId: string | null | undefined): Submission {
		const phase = this.phase;
		const hasParent = Boolean(parentId);
		if (
			!phase ||
			phase.kind === "listening" ||
			(phase.kind === "sent" && !hasParent) ||
			(hasParent && phase.submission.parentId !== parentId)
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
		if (phase && phase.kind !== "listening") {
			phase.submission.restore();
		}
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
	if (parent === -1 || pending.required.length === 0) {
		return;
	}
	const results = context.messages.slice(parent + 1).filter((msg) => msg.role === "toolResult");
	for (const stub of pending.required) {
		if (stub.type !== "function_call_output" && stub.type !== "custom_tool_call_output") {
			return;
		}
		// Conversion repairs orphaned calls with synthetic errors. Only real saved results fulfill a pending steer.
		if (
			!results.some(
				(r) =>
					r.toolCallId.split("|")[0] === stub.call_id &&
					(stub.type !== "function_call_output" || r.toolName === stub.name),
			)
		) {
			return;
		}
		if (!delta.some((item) => item.type === stub.type && item.call_id === stub.call_id)) {
			return;
		}
	}
	const offset = delta.findIndex((item) => "role" in item && item.role === "user");
	if (offset === -1 || !pending.input.every((item, index) => equal(item, delta[offset + index]))) {
		return;
	}
	return { parentId, offset, hashes: pending.input.map((item) => shortHash(JSON.stringify(item))) };
}
