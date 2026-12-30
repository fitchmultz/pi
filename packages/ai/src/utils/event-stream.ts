import type { AssistantMessage, AssistantMessageEvent, AssistantStreamTiming } from "../types.ts";

class FifoQueue<T> {
	private incoming: T[] = [];
	private outgoing: T[] = [];

	get length(): number {
		return this.incoming.length + this.outgoing.length;
	}

	enqueue(value: T): void {
		this.incoming.push(value);
	}

	dequeue(): T | undefined {
		if (this.outgoing.length === 0) {
			while (this.incoming.length > 0) {
				this.outgoing.push(this.incoming.pop()!);
			}
		}
		return this.outgoing.pop();
	}
}

// Generic event stream class for async iteration
export class EventStream<T, R = T> implements AsyncIterable<T> {
	private queue = new FifoQueue<T>();
	private waiting = new FifoQueue<(value: IteratorResult<T, undefined>) => void>();
	protected done = false;
	private finalResultPromise: Promise<R>;
	private resolveFinalResult!: (result: R) => void;
	private isComplete: (event: T) => boolean;
	private extractResult: (event: T) => R;

	constructor(isComplete: (event: T) => boolean, extractResult: (event: T) => R) {
		this.isComplete = isComplete;
		this.extractResult = extractResult;
		this.finalResultPromise = new Promise((resolve) => {
			this.resolveFinalResult = resolve;
		});
	}

	private drainWaiting(): void {
		while (this.waiting.length > 0) {
			const waiter = this.waiting.dequeue()!;
			waiter({ value: undefined, done: true });
		}
	}

	push(event: T): void {
		if (this.done) return;

		if (this.isComplete(event)) {
			this.done = true;
			this.resolveFinalResult(this.extractResult(event));
		}

		// Deliver to waiting consumer or queue it
		const waiter = this.waiting.dequeue();
		if (waiter) {
			waiter({ value: event, done: false });
		} else {
			this.queue.enqueue(event);
		}

		if (this.done) {
			this.drainWaiting();
		}
	}

	end(result?: R): void {
		this.done = true;
		if (result !== undefined) {
			this.resolveFinalResult(result);
		}
		// Notify all waiting consumers that we're done
		this.drainWaiting();
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		while (true) {
			if (this.queue.length > 0) {
				yield this.queue.dequeue()!;
			} else if (this.done) {
				return;
			} else {
				const result = await new Promise<IteratorResult<T, undefined>>((resolve) => this.waiting.enqueue(resolve));
				if (result.done) return;
				yield result.value;
			}
		}
	}

	result(): Promise<R> {
		return this.finalResultPromise;
	}
}

/**
 * Times each response in a stream: the final message (`steered`, `done` or `error` event, or
 * the result passed to `end()`) gets `durationMs`, measured with a monotonic clock from the stream's creation, unless
 * the message already has one or its `timestamp` predates the stream. A stream that forwards a response which started
 * elsewhere, such as a deferred result fetched later, therefore leaves it untimed.
 */
export class AssistantMessageEventStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	readonly #startedAt = Date.now();
	#startedAtMonotonic = performance.now();
	#timing?: AssistantStreamTiming;

	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") {
					return event.message;
				} else if (event.type === "error") {
					return event.error;
				}
				throw new Error("Unexpected event type for final result");
			},
		);
	}

	override push(event: AssistantMessageEvent): void {
		if (this.done) return;
		if (event.type === "steered") {
			this.#time(event.message);
			this.#startedAtMonotonic = performance.now();
			this.#timing = undefined;
		} else if (event.type === "done") this.#time(event.message);
		else if (event.type === "error") this.#time(event.error);
		else if (
			event.type === "toolcall_start" ||
			((event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") &&
				event.delta)
		) {
			const timing = this.#observations();
			const now = this.#elapsed();
			timing.firstOutputMs ??= now;
			if (timing.lastOutputMs !== undefined) {
				timing.maxOutputGapMs = Math.max(timing.maxOutputGapMs ?? 0, now - timing.lastOutputMs);
			}
			timing.lastOutputMs = now;
		}
		super.push(event);
	}

	/** Record HTTP response arrival independently of the normalized start event. */
	recordResponse(): void {
		this.#observations().firstResponseMs ??= this.#elapsed();
	}

	/** Called before provider hooks, even for events that emit no output. */
	recordProviderEvent(terminal?: "completed" | "error"): void {
		const timing = this.#observations();
		timing.lastEventMs = this.#elapsed();
		timing.terminal = terminal;
	}

	recordStreamEnd(reason: "eof" | "interrupted"): void {
		this.#observations().terminal = reason;
	}

	recordBackoff(start: number, retried: boolean): void {
		const timing = this.#observations();
		timing.retryDelayMs = (timing.retryDelayMs ?? 0) + (performance.now() - start);
		if (retried) timing.retryCount = (timing.retryCount ?? 0) + 1;
	}

	override end(result?: AssistantMessage): void {
		if (result !== undefined) this.#time(result);
		super.end(result);
	}

	#observations(): AssistantStreamTiming {
		this.#timing ??= {};
		return this.#timing;
	}

	#elapsed(): number {
		return Math.max(0, Math.round(performance.now() - this.#startedAtMonotonic));
	}

	#time(message: AssistantMessage): void {
		if (this.done || message.durationMs !== undefined || message.timestamp < this.#startedAt) return;
		message.durationMs = this.#elapsed();
		if (this.#timing) {
			if (this.#timing.retryDelayMs !== undefined) this.#timing.retryDelayMs = Math.round(this.#timing.retryDelayMs);
			message.streamTiming ??= this.#timing;
			this.#timing = undefined;
		}
	}
}

/** Factory function for AssistantMessageEventStream (for use in extensions) */
export function createAssistantMessageEventStream(): AssistantMessageEventStream {
	return new AssistantMessageEventStream();
}
