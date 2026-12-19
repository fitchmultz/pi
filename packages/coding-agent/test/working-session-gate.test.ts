import { expect, it } from "vitest";
import { SessionLifecycle, WorkingSessionGate } from "../src/core/working-session.ts";

it("keeps nested callers, concurrent work, and final exit local to their own gate", async () => {
	const a = new WorkingSessionGate();
	const b = new WorkingSessionGate();
	a.lifecycle = new SessionLifecycle((gate) => gate === a);
	b.lifecycle = new SessionLifecycle((gate) => gate === b);
	const release = Promise.withResolvers<void>();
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
			release.resolve();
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
