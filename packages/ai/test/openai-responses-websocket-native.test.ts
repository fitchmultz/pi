import OpenAI from "openai";
import { expect, it, onTestFinished, vi } from "vitest";
import { NativeResponsesWS } from "../src/api/openai-responses-websocket.ts";

class RawWebSocket extends EventTarget {
	readyState = 0;

	open(): void {
		this.readyState = 1;
		this.dispatchEvent(new Event("open"));
	}

	send(): never {
		throw new Error("Unexpected outbound frame in native receive test");
	}

	close(code?: number, reason?: string): void {
		if (this.readyState >= 2) {
			return;
		}
		this.readyState = 2;
		queueMicrotask(() => {
			this.readyState = 3;
			this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
		});
	}

	receive(data: unknown): void {
		this.dispatchEvent(new MessageEvent("message", { data }));
	}
}

function openSocket() {
	const raw = new RawWebSocket();
	vi.stubGlobal("WebSocket", function WebSocket() {
		return raw;
	});
	const socket = new NativeResponsesWS(new OpenAI({ apiKey: "sk-test" }), { headers: {} });
	onTestFinished(() => {
		socket.dispose();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});
	raw.open();
	return { raw, socket };
}

function created(id: string) {
	return { type: "response.created", response: { id } };
}

it("settles an active iterator when the native close event arrives asynchronously", async () => {
	const { socket } = openSocket();
	const iterator = socket.stream();
	expect((await iterator.next()).value).toMatchObject({ type: "open" });
	const pending = iterator.next();
	socket.dispose();
	const step = await Promise.race([
		pending,
		new Promise<undefined>((resolve) => {
			setImmediate(() => resolve(undefined));
		}),
	]);
	expect(step?.value).toMatchObject({ type: "close" });
});

it("IMP-136: dispatches text and binary synchronously again after queued Blob frames", async () => {
	const { raw, socket } = openSocket();
	const bytes = Promise.withResolvers<ArrayBuffer>();
	const received: unknown[] = [];
	socket.socket.on("message", (data: unknown) => {
		received.push(data);
	});
	const encoder = new TextEncoder();
	const frames = ["blob", "queued", "text", "binary"].map((id) => JSON.stringify(created(id)));
	const blob = new Blob([frames[0]]);
	vi.spyOn(blob, "arrayBuffer").mockReturnValue(bytes.promise);
	raw.receive(blob);
	raw.receive(frames[1]);
	expect(received).toEqual([]);

	bytes.resolve(encoder.encode(frames[0]).buffer);
	await new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
	expect(received).toEqual(frames.slice(0, 2));

	raw.receive(frames[2]);
	raw.receive(encoder.encode(frames[3]).buffer);
	expect(received).toEqual(frames);
});

it.each(["Blob decode", "frame listener"] as const)("keeps receiving frames after a %s failure", async (source) => {
	const { raw, socket } = openSocket();
	const iterator = socket.stream();
	expect((await iterator.next()).value).toMatchObject({ type: "open" });
	const message = `${source} failed`;
	const throwingListener = () => {
		throw new Error(message);
	};
	const first = created("before_failure");
	const beforeError: unknown[] = [];
	if (source === "Blob decode") {
		raw.receive({ arrayBuffer: () => Promise.reject(new Error(message)) });
	} else {
		socket.socket.on("message", throwingListener);
		raw.receive(JSON.stringify(first));
		beforeError.push((await iterator.next()).value);
		socket.socket.off("message", throwingListener);
	}
	expect(beforeError).toMatchObject(source === "frame listener" ? [{ type: "message", message: first }] : []);
	const errorMessage: unknown = expect.stringContaining(message);
	expect((await iterator.next()).value).toMatchObject({ type: "error", error: { message: errorMessage } });

	const next = created("after_failure");
	raw.receive(JSON.stringify(next));
	expect((await iterator.next()).value).toMatchObject({ type: "message", message: next });
});
