import { setImmediate as nextImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { SessionLifecycle, WorkingSessionGate } from "../src/core/working-session.ts";

it("keeps nested callers, concurrent work, and final exit local to their own gate", async () => {
	const a = new WorkingSessionGate();
	const b = new WorkingSessionGate();
	a.lifecycle = new SessionLifecycle((gate) => gate === a);
	b.lifecycle = new SessionLifecycle((gate) => gate === b);
	const release = Promise.withResolvers<undefined>();
	const concurrent = b.run(async () => {
		await release.promise;
		expect(a.inActivity).toBe(false);
		expect(b.inActivity).toBe(true);
	});
	await a.run(async () => {
		expect(b.inActivity).toBe(false);
		expect(b.tryBeginShutdown()).toBe(false);
		await b.run(async () => {
			a.callback(() => {
				const restore = a.foreground();
				expect(a.busy).toBe(false);
				expect(b.busy).toBe(true);
				restore();
			});
			expect(a.busy).toBe(true);
			expect(b.tryBeginShutdown()).toBe(false);
			release.resolve(undefined);
			await concurrent;
			expect(b.tryBeginShutdown()).toBe(true);
			await a.finalExit(async () => {
				expect(a.busy).toBe(false);
				expect(a.inActivity).toBe(false);
				expect(b.inActivity).toBe(true);
				expect(b.busy).toBe(true);
			});
			expect(a.inActivity).toBe(true);
			expect(a.busy).toBe(true);
		});
		expect(b.busy).toBe(false);
	});
	expect(a.busy).toBe(false);
});

async function captureUnhandledRejections(
	run: () => void,
): Promise<Array<{ reason: unknown; promise: Promise<unknown> }>> {
	const previousListeners = process.listeners("unhandledRejection");
	process.removeAllListeners("unhandledRejection");
	const captured: Array<{ reason: unknown; promise: Promise<unknown> }> = [];
	const listener = (reason: unknown, promise: Promise<unknown>) => {
		captured.push({ reason, promise });
	};
	process.on("unhandledRejection", listener);
	try {
		run();
		await nextImmediate();
	} finally {
		process.off("unhandledRejection", listener);
		for (const previous of previousListeners) {
			process.on("unhandledRejection", previous);
		}
	}
	return captured;
}

it("releases activity once and surfaces native unhandledRejection for rejected async callbacks", async () => {
	const gate = new WorkingSessionGate();
	gate.lifecycle = new SessionLifecycle((candidate) => candidate === gate);
	const onIdle = vi.fn<() => void>();
	gate.onIdle = onIdle;
	const failure = new Error("listener rejected");

	const captured = await captureUnhandledRejections(() => {
		gate.callback(async () => {
			await Promise.resolve();
			throw failure;
		});
		expect(gate.busy).toBe(true);
	});

	expect(gate.busy).toBe(false);
	expect(onIdle).toHaveBeenCalledTimes(1);
	expect(captured).toHaveLength(1);
	expect(captured[0]?.reason).toBe(failure);
});

it("runs cleanup once without attributing a cleanup failure to a fulfilled callback promise", async () => {
	const gate = new WorkingSessionGate();
	gate.lifecycle = new SessionLifecycle((candidate) => candidate === gate);
	const cleanupFailure = new Error("cleanup threw");
	const fulfilled = Promise.resolve("ok");
	const queueMicrotaskSpy = vi.spyOn(globalThis, "queueMicrotask").mockImplementation(() => {
		throw cleanupFailure;
	});
	try {
		const captured = await captureUnhandledRejections(() => {
			gate.callback(() => fulfilled);
			expect(gate.busy).toBe(true);
		});

		expect(gate.busy).toBe(false);
		expect(queueMicrotaskSpy).toHaveBeenCalledTimes(1);
		expect(captured).toHaveLength(1);
		expect(captured[0]?.reason).toBe(cleanupFailure);
		expect(captured[0]?.promise).not.toBe(fulfilled);
	} finally {
		queueMicrotaskSpy.mockRestore();
	}
});
