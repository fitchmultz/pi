// Verifies end-to-end through Chord's real `startPage` (`pageEnvironment()` + `keepConnected`) that dispatching
// `window.dispatchEvent(new Event("online"))` (what `ConnectionStatus`'s Reconnect now button emits) immediately
// cancels Chord's 5000ms waiting backoff timer and opens a fresh reconnect attempt.

import assert from "node:assert/strict";
import { it } from "node:test";
import { type PageOptions, startPage } from "@earendil-works/chord/web";
import { BACKGROUND_CONTEXT, type ConnectionState, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";

type Socket = ReturnType<PageOptions<PiRoamPrincipal>["connect"]>;

class FakeSocket implements Socket {
	readonly #closeListeners = new Set<() => void>();
	binaryType = "arraybuffer";
	readyState = 0;

	constructor(closeImmediately: boolean) {
		if (closeImmediately) {
			queueMicrotask(() => {
				this.readyState = 3;
				this.#emitClose();
			});
		}
	}

	#emitClose(): void {
		for (const listener of this.#closeListeners) {
			listener();
		}
	}

	addEventListener(type: "close" | "error" | "open", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
	addEventListener(
		type: "close" | "error" | "open" | "message",
		listener: (() => void) | ((event: { readonly data: unknown }) => void),
	): void {
		if (type === "close") {
			this.#closeListeners.add(() => {
				listener({ data: undefined });
			});
		}
	}

	removeEventListener(type: "close" | "error" | "open", listener: () => void): void;
	removeEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
	removeEventListener(): void {}

	send(): void {}

	close(): void {
		this.readyState = 3;
		this.#emitClose();
	}
}

await it("online wake cancels Chord startPage waiting backoff and triggers an immediate reconnect", async () => {
	const fakeWindow = new EventTarget();
	const fakeDocument = Object.assign(new EventTarget(), {
		visibilityState: "visible",
		documentElement: { lang: "", dir: "" },
		querySelectorAll: () => [],
	});
	const globals = globalThis as Record<string, unknown>;
	const prevWindow = globals.window;
	const prevDocument = globals.document;
	const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	const prevBootstrap = globals.chordPage;

	const prevAdd = globals.addEventListener;
	const prevRemove = globals.removeEventListener;

	Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true, writable: true });
	Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true, writable: true });
	globals.addEventListener = fakeWindow.addEventListener.bind(fakeWindow);
	globals.removeEventListener = fakeWindow.removeEventListener.bind(fakeWindow);
	Object.defineProperty(globalThis, "navigator", {
		value: { onLine: false, languages: ["en"], language: "en" },
		configurable: true,
	});
	globals.chordPage = {
		base: "test-base",
		styles: {},
		links: {},
		watching: () => {},
		queued: [],
	};

	const states: ConnectionState[] = [];
	let attempts = 0;
	let client: Awaited<ReturnType<typeof startPage<PiRoamPrincipal>>> | undefined;
	try {
		client = await startPage<PiRoamPrincipal>({
			follow: false,
			themes: false,
			modules: {},
			render: () => {},
			canRetry: () => Promise.resolve(true),
			onConnection: (state) => {
				states.push(state);
			},
			connect: () => {
				attempts += 1;
				return new FakeSocket(attempts === 1);
			},
		});

		// Let attempt 1 close so Chord enters `"waiting"` with the 5000ms offline backoff.
		await new Promise((resolve) => {
			setTimeout(resolve, 30);
		});
		assert.equal(attempts, 1, "initial connect attempt ran");
		assert.equal(states.at(-1), "waiting", "Chord loop is waiting on its 5000ms backoff");

		// Emit the exact `"online"` wake event fired by ConnectionStatus's Reconnect now button.
		const startedAt = performance.now();
		fakeWindow.dispatchEvent(new Event("online"));
		const elapsedMs = performance.now() - startedAt;

		assert.equal(attempts, 2, "online wake immediately fired a real reconnect attempt");
		assert.equal(states.at(-1), "connecting", "Chord loop transitioned from waiting to connecting");
		assert.ok(elapsedMs < 500, `reconnect fired immediately (${String(elapsedMs)}ms), not after 5000ms backoff`);
	} finally {
		await client?.stop(BACKGROUND_CONTEXT);
		if (prevWindow === undefined) {
			delete globals.window;
		} else {
			Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true, writable: true });
		}
		if (prevDocument === undefined) {
			delete globals.document;
		} else {
			Object.defineProperty(globalThis, "document", { value: prevDocument, configurable: true, writable: true });
		}
		if (prevNavigator !== undefined) {
			Object.defineProperty(globalThis, "navigator", prevNavigator);
		}
		if (prevBootstrap === undefined) {
			delete globals.chordPage;
		} else {
			globals.chordPage = prevBootstrap;
		}
		if (prevAdd === undefined) {
			delete globals.addEventListener;
		} else {
			globals.addEventListener = prevAdd;
		}
		if (prevRemove === undefined) {
			delete globals.removeEventListener;
		} else {
			globals.removeEventListener = prevRemove;
		}
	}
});
