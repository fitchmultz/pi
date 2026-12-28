import { vi } from "vitest";

type FakeListener = (event: unknown) => void;

interface SentFrame {
	socketId: number;
	payload: Record<string, unknown>;
}

export interface FakeSocketControl {
	id: number;
	url: string;
	headers: Record<string, string>;
	closed: boolean;
	emitOpen: () => void;
	emitMessage: (payload: Record<string, unknown>) => void;
	emitError: (message: string) => void;
	emitClose: (code?: number, reason?: string) => void;
}

export class FakeWebSocketHarness {
	readonly sockets: FakeSocketControl[] = [];
	readonly sent: SentFrame[] = [];
	private readonly handlers: Array<(socket: FakeSocketControl, payload: Record<string, unknown>) => void> = [];
	private readonly connectBehaviors: Array<(socket: FakeSocketControl) => void> = [];
	private nextId = 1;

	onConnect(behavior: (socket: FakeSocketControl) => void): void {
		this.connectBehaviors.push(behavior);
	}

	onSend(handler: (socket: FakeSocketControl, payload: Record<string, unknown>) => void): void {
		this.handlers.push(handler);
	}

	install(): void {
		const { sockets, sent, handlers, connectBehaviors } = this;
		const allocateId = () => this.nextId++;
		class FakeWebSocket {
			readyState = 0;
			private readonly listeners = new Map<string, Set<FakeListener>>();
			private readonly control: FakeSocketControl;

			constructor(url: string, options?: { headers?: Record<string, string> }) {
				const id = allocateId();
				this.control = {
					id,
					url,
					headers: options?.headers ?? {},
					closed: false,
					emitOpen: () => {
						this.readyState = 1;
						this.dispatch("open", {});
					},
					emitMessage: (payload) => {
						this.dispatch("message", { data: JSON.stringify(payload) });
					},
					emitError: (message) => {
						this.dispatch("error", { message });
					},
					emitClose: (code = 1000, reason = "") => {
						this.readyState = 3;
						this.control.closed = true;
						this.dispatch("close", { code, reason });
					},
				};
				sockets.push(this.control);
				const behavior = connectBehaviors.shift();
				queueMicrotask(() => {
					if (behavior) {
						behavior(this.control);
					} else {
						this.control.emitOpen();
					}
				});
			}

			addEventListener(type: string, listener: FakeListener): void {
				let set = this.listeners.get(type);
				if (!set) {
					set = new Set();
					this.listeners.set(type, set);
				}
				set.add(listener);
			}

			removeEventListener(type: string, listener: FakeListener): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(data: string): void {
				const parsed: unknown = JSON.parse(data);
				if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
					throw new Error("Expected JSON object WebSocket payload");
				}
				const payload: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));
				sent.push({ socketId: this.control.id, payload });
				const handler = handlers.shift();
				if (handler) {
					queueMicrotask(() => handler(this.control, payload));
				}
			}

			close(code = 1000, reason = ""): void {
				if (this.control.closed) {
					return;
				}
				this.control.closed = true;
				this.readyState = 3;
				this.dispatch("close", { code, reason });
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of Array.from(this.listeners.get(type) ?? [])) {
					listener(event);
				}
			}
		}

		vi.stubGlobal("WebSocket", FakeWebSocket);
	}
}

export function emitSimpleReply(socket: FakeSocketControl, responseId: string, msgId: string, text: string): void {
	const item = {
		type: "message",
		id: msgId,
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	socket.emitMessage({ type: "response.created", sequence_number: 0, response: { id: responseId } });
	socket.emitMessage({
		type: "response.output_item.added",
		sequence_number: 1,
		output_index: 0,
		item: { ...item, content: [] },
	});
	socket.emitMessage({
		type: "response.output_text.delta",
		sequence_number: 2,
		output_index: 0,
		content_index: 0,
		delta: text,
	});
	socket.emitMessage({ type: "response.output_item.done", sequence_number: 3, output_index: 0, item });
	socket.emitMessage({
		type: "response.completed",
		sequence_number: 4,
		response: {
			id: responseId,
			status: "completed",
			output: [item],
			usage: {
				input_tokens: 10,
				output_tokens: 4,
				total_tokens: 14,
				input_tokens_details: { cached_tokens: 0 },
				output_tokens_details: { reasoning_tokens: 0 },
			},
		},
	});
}
