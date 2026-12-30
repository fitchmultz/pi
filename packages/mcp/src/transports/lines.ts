import { type JsonRpcMessage, parseJsonRpcMessage } from "../protocol/jsonrpc.ts";
import { DEFAULT_MAX_MESSAGE_BYTES } from "./transport.ts";

const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;

export interface JsonRpcLineReaderOptions {
	maxMessageBytes?: number;
	maxStderrBytes?: number;
	/** Stderr text as it arrives, with UTF-8 characters preserved across byte chunks. */
	onStderr?: (chunk: string) => void;
	onMessage(message: JsonRpcMessage): void;
	onError(error: unknown): void;
}

/**
 * Reads a program's output as MCP's stdio framing: newline-delimited JSON-RPC messages on stdout, and a bounded
 * tail of stderr for diagnostics.
 */
export class JsonRpcLineReader {
	private readonly options: JsonRpcLineReaderOptions;
	/** The bytes of the incomplete message received so far. */
	private stdoutChunks: Buffer[] = [];
	private stdoutPendingBytes = 0;
	private discardingStdout = false;
	private stderrBuffer: Buffer | undefined;
	private stderrOffset = 0;
	private stderrLength = 0;
	private stderrDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

	constructor(options: JsonRpcLineReaderOptions) {
		this.options = options;
	}

	/** The last `maxStderrBytes` of stderr. */
	get stderr(): string {
		const buffer = this.stderrBuffer;
		if (!buffer) return "";
		if (this.stderrLength < buffer.length || this.stderrOffset === 0) {
			return buffer.toString("utf8", 0, this.stderrLength);
		}
		const tail = Buffer.concat([buffer.subarray(this.stderrOffset), buffer.subarray(0, this.stderrOffset)]);
		return tail.toString("utf8");
	}

	/**
	 * Takes the next stdout bytes and reports every complete message, or the error parsing it. Bytes of an
	 * incomplete message are kept as chunks and joined once when its newline arrives, so a large message that
	 * arrives in many chunks is copied and scanned only once.
	 */
	readStdout(chunk: Uint8Array): void {
		const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		const maxMessageBytes = this.options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
		let start = 0;
		while (start < data.length) {
			const newline = data.indexOf(0x0a, start);
			if (this.discardingStdout) {
				if (newline < 0) return;
				this.discardingStdout = false;
				start = newline + 1;
				continue;
			}
			let line = data.subarray(start, newline < 0 ? data.length : newline);
			const bytes = this.stdoutPendingBytes + line.length;
			if (bytes > maxMessageBytes) {
				this.stdoutChunks = [];
				this.stdoutPendingBytes = 0;
				this.discardingStdout = newline < 0;
				this.options.onError(new Error(`MCP stdio message exceeds ${maxMessageBytes} bytes`));
				if (newline < 0) return;
				start = newline + 1;
				continue;
			}
			if (newline < 0) {
				// Copied, since the caller may reuse the chunk's memory.
				this.stdoutChunks.push(Buffer.from(line));
				this.stdoutPendingBytes = bytes;
				return;
			}
			if (this.stdoutChunks.length > 0) {
				this.stdoutChunks.push(line);
				line = Buffer.concat(this.stdoutChunks, bytes);
				this.stdoutChunks = [];
				this.stdoutPendingBytes = 0;
			}
			start = newline + 1;
			const text = line.toString("utf8").replace(/\r$/, "");
			if (!text.trim()) continue;
			try {
				this.options.onMessage(parseJsonRpcMessage(JSON.parse(text)));
			} catch (error) {
				this.options.onError(error);
			}
		}
	}

	/** Takes the next stderr bytes into the tail and passes them to `onStderr`. */
	readStderr(chunk: Uint8Array): void {
		const maxStderrBytes = this.options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
		if (maxStderrBytes > 0 && chunk.length > 0) {
			// Copy only the kept bytes into the ring; never retain a view into the caller's chunk.
			this.stderrBuffer ??= Buffer.alloc(maxStderrBytes);
			const buffer = this.stderrBuffer;
			const tail = chunk.subarray(-maxStderrBytes);
			const first = Math.min(tail.length, buffer.length - this.stderrOffset);
			buffer.set(tail.subarray(0, first), this.stderrOffset);
			buffer.set(tail.subarray(first), 0);
			this.stderrOffset = (this.stderrOffset + tail.length) % buffer.length;
			this.stderrLength = Math.min(this.stderrLength + tail.length, buffer.length);
		}
		if (this.options.onStderr) {
			const text = this.stderrDecoder.decode(chunk, { stream: true });
			if (text) this.options.onStderr(text);
		}
	}

	/** Flushes stderr, and reports and drops any stdout message without its newline. */
	end(): void {
		if (this.stdoutPendingBytes > 0 && Buffer.concat(this.stdoutChunks).toString("utf8").trim()) {
			this.options.onError(new Error("MCP stdio server closed with an incomplete JSON-RPC message"));
		}
		this.stdoutChunks = [];
		this.stdoutPendingBytes = 0;
		this.discardingStdout = false;
		const stderr = this.stderrDecoder.decode();
		if (stderr) this.options.onStderr?.(stderr);
	}
}
