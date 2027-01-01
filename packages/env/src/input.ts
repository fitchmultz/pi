import { isConnectionLost, RemoteError } from "./connection.ts";

/** The largest acknowledged input frame supported by the daemon. */
const WRITE_CHUNK = 1024 * 1024;

function inputEnded(error: unknown): boolean {
	return isConnectionLost(error) || (error instanceof RemoteError && error.code === "EBADF");
}

/** Own contiguous reply bytes, with at most one partly filled chunk. Small replies don't reserve a full frame. */
class Replies {
	readonly #full: (Uint8Array | undefined)[] = [];
	#last: Uint8Array | undefined;
	#used = 0;

	append(data: Uint8Array): void {
		for (let offset = 0; offset < data.length; ) {
			const count = Math.min(data.length - offset, WRITE_CHUNK - this.#used);
			const end = this.#used + count;
			let bytes = this.#last;
			if (bytes === undefined || bytes.length < end) {
				const next = new Uint8Array(Math.min(WRITE_CHUNK, Math.max(end, 2 * (bytes?.length ?? 0))));
				if (bytes !== undefined) {
					next.set(bytes);
				}
				bytes = next;
				this.#last = bytes;
			}
			bytes.set(count === data.length ? data : data.subarray(offset, offset + count), this.#used);
			offset += count;
			this.#used = end;
			if (end === WRITE_CHUNK) {
				this.#full.push(bytes);
				this.#last = undefined;
				this.#used = 0;
			}
		}
	}

	*drain(): IterableIterator<Uint8Array> {
		for (let index = 0; index < this.#full.length; index++) {
			const bytes = this.#full[index];
			this.#full[index] = undefined;
			if (bytes !== undefined) {
				yield bytes;
			}
		}
		if (this.#last !== undefined) {
			yield this.#last.subarray(0, this.#used);
		}
	}

	clear(): void {
		this.#full.length = 0;
		this.#last = undefined;
		this.#used = 0;
	}
}

/** Serialize writes without building frames for future input. Producers can await a write before producing more. */
export class RemoteInput {
	readonly #writeChunk: (bytes: Uint8Array) => Promise<unknown>;
	#tail: Promise<null> | undefined;
	#closed: Promise<void> | undefined;
	#replyTail: Replies | undefined;
	#replyQueue: Set<Replies> | undefined;
	#repliesStopped = false;

	constructor(writeChunk: (bytes: Uint8Array) => Promise<unknown>) {
		this.#writeChunk = writeChunk;
	}

	write(data: Uint8Array | string, ownership: "borrowed" | "owned" = "borrowed"): Promise<void> {
		this.#replyTail = undefined;
		const closed = this.#closed !== undefined;
		// Borrowed bytes can be reused as soon as write returns. Owned frames are never mutated by their producer.
		const snapshot = closed || ownership === "owned" || typeof data === "string" ? data : Uint8Array.from(data);
		return this.#enqueue(() => {
			if (closed) {
				return Promise.reject(new RemoteError({ code: "EBADF", message: "The input is closed" }));
			}
			return this.#write(snapshot);
		}, closed);
	}

	close(close: () => Promise<unknown>): Promise<void> {
		this.#replyTail = undefined;
		this.#closed ??= this.#enqueue(async () => {
			await close();
		});
		return this.#closed;
	}

	/** Synchronous producers such as a terminal emulator can submit automatic replies without one promise per reply. */
	reply(data: Uint8Array): void {
		if (data.length === 0 || this.#repliesStopped || this.#closed !== undefined) {
			return;
		}
		if (this.#replyTail !== undefined) {
			this.#replyTail.append(data);
			return;
		}
		const replies = new Replies();
		this.#replyTail = replies;
		replies.append(data);
		this.#replyQueue ??= new Set();
		this.#replyQueue.add(replies);
		void this.#enqueue(async () => {
			// Include the rest of the synchronous output feed before admitting its first frame.
			await Promise.resolve();
			if (this.#replyTail === replies) {
				this.#replyTail = undefined;
			}
			for (const chunk of replies.drain()) {
				try {
					await this.#writeChunk(chunk);
				} catch (error) {
					if (inputEnded(error)) {
						this.stopReplies();
						break;
					}
				}
			}
			this.#replyQueue?.delete(replies);
		}).catch(() => null);
	}

	stopReplies(): void {
		this.#repliesStopped = true;
		this.#replyTail = undefined;
		if (this.#replyQueue !== undefined) {
			for (const replies of this.#replyQueue) {
				replies.clear();
			}
		}
		this.#replyQueue = undefined;
	}

	#enqueue(task: () => Promise<void>, closed = false): Promise<void> {
		const result = closed || this.#tail === undefined ? task() : this.#tail.then(task);
		// Callers see their own operation's error; it does not prevent later writes or EOF.
		const settle = () => {
			if (this.#tail === tail) {
				this.#tail = undefined;
			}
			return null;
		};
		const tail = result.then(settle, settle);
		if (!closed) {
			this.#tail = tail;
		}
		return result;
	}

	async #write(data: Uint8Array | string): Promise<void> {
		try {
			if (typeof data === "string") {
				const encoder = new TextEncoder();
				const chunk = new Uint8Array(Math.min(data.length * 3, WRITE_CHUNK));
				for (let offset = 0; offset < data.length; ) {
					const { read, written } = encoder.encodeInto(data.slice(offset), chunk);
					await this.#writeChunk(chunk.subarray(0, written));
					offset += read;
				}
			} else {
				for (let offset = 0; offset < data.length; offset += WRITE_CHUNK) {
					await this.#writeChunk(data.subarray(offset, offset + WRITE_CHUNK));
				}
			}
		} catch (error) {
			// The last output and exit notification can arrive after the terminal has stopped accepting input.
			if (inputEnded(error)) {
				this.stopReplies();
			}
			throw error;
		}
	}
}
