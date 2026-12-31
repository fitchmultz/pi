import { createServer, type Server } from "node:http";

export const neverAbortedSignal: AbortSignal = new AbortController().signal;

export function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
	const responseHeaders: Record<string, string> = { "Content-Type": "application/json" };
	if (headers !== undefined) {
		Object.assign(responseHeaders, headers);
	}
	return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

export function failingBodyResponse(error: unknown, status = 200): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(error);
			},
		}),
		{ status, headers: { "Content-Type": "application/json" } },
	);
}

export function abortableBodyResponse(controller: AbortController, status = 200): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			start(stream) {
				const abort = (): void => {
					stream.error(new DOMException("The operation was aborted.", "AbortError"));
				};
				if (controller.signal.aborted) {
					abort();
				} else {
					controller.signal.addEventListener("abort", abort, { once: true });
				}
			},
		}),
		{ status, headers: { "Content-Type": "application/json" } },
	);
}

export function canceledBodyResponse(onCancel: () => void, status = 200): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			cancel() {
				onCancel();
			},
		}),
		{ status },
	);
}

export function requestUrl(input: unknown): string {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return input.toString();
	}
	if (input instanceof Request) {
		return input.url;
	}
	throw new Error(`Unsupported fetch input: ${String(input)}`);
}

function closeServer(server: Server): Promise<void> {
	if (!server.listening) {
		return Promise.resolve();
	}
	return new Promise<void>((resolve) => {
		server.close(() => {
			resolve();
		});
		server.closeAllConnections();
	});
}

export async function withListeningServer(
	port: number,
	host: string,
	run: (boundPort: number) => Promise<void>,
): Promise<void> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	try {
		const address = server.address();
		if (address === null || typeof address === "string") {
			throw new Error("Test server did not bind to TCP");
		}
		await run(address.port);
	} finally {
		await closeServer(server);
	}
}
