// One page attached to a terminal through the attach socket (`socket-protocol.ts`).
// `sent` and `acked` count every binary byte of this socket from 0, snapshots included (`socket-protocol.ts`, "Acks").
// A viewer with more than `OUTPUT_WINDOW` unacknowledged output after its latest snapshot is behind: it gets no more
// output (the headless terminal alone follows the program), and once its acknowledgements catch up it gets a fresh
// snapshot instead of what it missed, so a flood costs a slow page one screen, never a buffer without bound. A snapshot
// never counts against the window: a screen with colored scrollback can be larger than it, and counting it would mark
// the viewer behind at once, every catch-up sending it again.
// A viewer with Read alone watches: its keys are dropped (they would reach the program), its acknowledgements kept
// (they pace its own output), and it never drives the terminal's size (`running.ts`). Sizes and colours are no socket
// messages: they are `Terminals` calls, which check Use. A socket that began to close (the person's access changed, the
// rule couldn't be followed: `attach.ts`) takes nothing more: `ws` still delivers frames the page sent before its close
// completes, and the access the socket started with no longer holds, so a key in flight neither reaches the program nor
// takes the drive, and such a viewer is never handed one.

import { checkValue } from "@earendil-works/pi-roam/v1";
import type { WebSocketHandle } from "@earendil-works/pi-roam/v1/server";
import type { TerminalAccess } from "./own.ts";
import type { RunningTerminal, ViewerSink } from "./running.ts";
import {
	CLOSE_ENDED,
	CLOSE_GONE,
	CLOSE_RESTART,
	INPUT_CHUNK,
	OUTPUT_WINDOW,
	PING_MS,
	type ServerMessage,
	ViewerMessage,
} from "./socket-protocol.ts";

/** Output a socket may hold unsent at most: a page that reads none of it is cut off (it reconnects to a snapshot). */
const MAX_BACKLOG = 8 * 1024 * 1024;

/** The legacy typing backlog. One full WebSocket paste may wait beside it, regardless of this byte budget. */
const LEGACY_INPUT_BYTES = 64 * 1024;

/** One page attached to a terminal. */
export class Viewer implements ViewerSink {
	readonly #socket: WebSocketHandle;
	readonly #terminal: RunningTerminal;
	readonly #access: TerminalAccess;
	#sent = 0;
	#acked = 0;
	/** `#sent` right after the latest snapshot. */
	#snapshotEnd = 0;
	#behind = false;
	#inputAck = false;
	#writing = false;
	#legacyBytes = 0;
	#legacyPaste = false;
	readonly #inputLife = new AbortController();
	#ping: ReturnType<typeof setInterval> | undefined;

	constructor(socket: WebSocketHandle, terminal: RunningTerminal, access: TerminalAccess) {
		this.#socket = socket;
		this.#terminal = terminal;
		this.#access = access;
	}

	/**
	 * Starts: the screen, then live output (or the end, for an ended program: once its screen came back from the machine
	 * after a restart, the replay resyncing it); stops when the socket closes.
	 */
	start(): void {
		this.#socket.on("message", (data, binary) => this.#receive(toBytes(data), binary));
		this.#socket.once("close", () => this.stop());
		this.resync();
		const { run } = this.#terminal.row;
		if (run.kind === "ended" && !this.#terminal.replayPending) {
			this.end(run.exitCode);
			return;
		}
		this.#terminal.addViewer(this);
		this.#ping = setInterval(() => this.#send({ type: "ping" }), PING_MS);
	}

	get uses(): boolean {
		return this.#access === "use" && this.#open() && !this.#inputLife.signal.aborted;
	}

	/** Detaches from the terminal: no more output. Once. */
	stop(): void {
		clearInterval(this.#ping);
		this.#inputLife.abort();
		this.#terminal.removeViewer(this);
	}

	output(bytes: Uint8Array): void {
		if (this.#behind) return;
		this.#sendBytes(bytes);
		this.#sent += bytes.length;
		if (this.#lag() > OUTPUT_WINDOW) this.#behind = true;
	}

	resync(): void {
		this.#behind = false;
		const vt = this.#terminal.vt;
		this.#send({
			type: "snapshot",
			cols: vt.cols,
			rows: vt.rows,
			...(this.#access === "use" ? { inputAck: true } : {}),
		});
		const snapshot = vt.snapshot();
		this.#sendBytes(snapshot);
		this.#sent += snapshot.length;
		this.#snapshotEnd = this.#sent;
	}

	size(cols: number, rows: number): void {
		this.#send({ type: "size", cols, rows });
	}

	driving(drive: number | undefined): void {
		this.#send({ type: "driving", drive: drive ?? null });
	}

	end(exitCode: number | null): void {
		// Output skipped while behind would be lost for good: the final screen whole first.
		if (this.#behind) this.resync();
		this.stop();
		this.#send({ type: "ended", exitCode });
		this.#socket.close(CLOSE_ENDED, "ended");
	}

	gone(): void {
		this.stop();
		this.#socket.close(CLOSE_GONE, "gone");
	}

	restart(): void {
		this.stop();
		this.#socket.close(CLOSE_RESTART, "restart");
	}

	inputInterrupted(): void {
		if (!this.uses) return;
		this.stop();
		this.#socket.close(CLOSE_RESTART, "input interrupted");
	}

	/** Unacknowledged output after the latest snapshot. */
	#lag(): number {
		return this.#sent - Math.max(this.#acked, this.#snapshotEnd);
	}

	#receive(data: Uint8Array, binary: boolean): void {
		if (!this.#open()) return;
		if (binary) {
			if (this.#access !== "use") return;
			const confirming = this.#inputAck;
			if (confirming && (this.#writing || data.length > INPUT_CHUNK)) {
				this.stop();
				this.#socket.close(1002, "input exceeds credit");
				return;
			}
			let dispatch: (() => void) | undefined;
			if (confirming) this.#writing = true;
			else if (data.length === 0) return;
			else {
				dispatch = this.#reserveLegacyInput(data.length);
				if (dispatch === undefined) {
					this.inputInterrupted();
					return;
				}
			}
			void this.#terminal.input(this, data, this.#inputLife.signal, dispatch).then(
				() => {
					if (!confirming) return;
					this.#writing = false;
					this.#send({ type: "inputAck" });
				},
				() => this.inputInterrupted(),
			);
			return;
		}
		let message: unknown;
		try {
			message = JSON.parse(new TextDecoder().decode(data));
		} catch {
			return;
		}
		// The page's text, checked against its schema: a viewer's message.
		if (checkValue(ViewerMessage, message) !== undefined) return;
		const checked = message as ViewerMessage;
		if (checked.type === "inputAck") {
			this.#inputAck = true;
			return;
		}
		this.#acked = Math.min(this.#sent, this.#acked + checked.bytes);
		if (this.#behind && this.#lag() <= OUTPUT_WINDOW / 4) this.resync();
	}

	/** Reserves waiting space, released at dispatch. Pausing the socket would also hide output acks and peer close. */
	#reserveLegacyInput(bytes: number): (() => void) | undefined {
		if (bytes > LEGACY_INPUT_BYTES) {
			if (this.#legacyPaste) return undefined;
			this.#legacyPaste = true;
			return () => {
				this.#legacyPaste = false;
			};
		}
		if (this.#legacyBytes + bytes > LEGACY_INPUT_BYTES) return undefined;
		this.#legacyBytes += bytes;
		return () => {
			this.#legacyBytes -= bytes;
		};
	}

	#send(message: ServerMessage): void {
		if (this.#backlogged()) return;
		this.#socket.send(JSON.stringify(message));
	}

	#sendBytes(bytes: Uint8Array): void {
		if (this.#backlogged()) return;
		this.#socket.send(bytes, { binary: true });
	}

	/** Whether the socket is open: not closing (see the file's head), not closed. */
	#open(): boolean {
		return this.#socket.readyState === this.#socket.OPEN;
	}

	/** Whether the socket is gone or holds too much unsent: then it is cut off. */
	#backlogged(): boolean {
		if (!this.#open()) return true;
		if (this.#socket.bufferedAmount <= MAX_BACKLOG) return false;
		this.#socket.terminate();
		return true;
	}
}

/** A socket message's data as bytes (`ws` gives a buffer, buffers, or an array buffer). */
function toBytes(data: Buffer | ArrayBuffer | Buffer[]): Uint8Array {
	if (Array.isArray(data)) return Buffer.concat(data);
	return data instanceof ArrayBuffer ? new Uint8Array(data) : data;
}
