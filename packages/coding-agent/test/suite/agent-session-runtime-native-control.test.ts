import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { startWorkingSessionControl } from "../../src/cli/working-session-control.ts";
import { readWorkingSession } from "../../src/core/working-session.ts";
import { createRuntimeForTest } from "./agent-session-runtime.test-support.ts";

const noTransport = { path: undefined, exitPath: undefined, launch: undefined, worker: undefined };

function connectControl(path: string) {
	const socket = createConnection(path);
	const reader = createInterface({ input: socket });
	const replies = reader[Symbol.asyncIterator]();
	const close = () => {
		reader.close();
		socket.destroy();
	};
	onTestFinished(close);
	return {
		close,
		send(request: object) {
			socket.write(`${JSON.stringify(request)}\n`);
		},
		async read(): Promise<unknown> {
			const reply = await replies.next();
			assert(reply.done !== true, "The control socket closed before replying");
			return JSON.parse(reply.value);
		},
	};
}

function holdToken(reply: unknown): string {
	assert(reply !== null && typeof reply === "object" && "token" in reply && typeof reply.token === "string");
	return reply.token;
}

describe("AgentSessionRuntime native working-session control", () => {
	it.skipIf(process.platform === "win32")(
		"owns socket tokens, frozen guard, EOF, replacement and final control cleanup",
		async () => {
			const { runtime } = await createRuntimeForTest(() => {});
			const root = realpathSync(mkdtempSync("/tmp/pi-native-"));
			onTestFinished(() => rmSync(root, { recursive: true, force: true }));
			const socketPath = join(root, "native.sock");
			const statePath = join(root, "state.json");
			const guardPath = `${socketPath}.guard`;
			const worker = "current-worker";
			const close = await startWorkingSessionControl(runtime, undefined, {
				...noTransport,
				path: socketPath,
				worker,
			});
			assert(close, "Expected a native socket listener");
			onTestFinished(close);
			const guard = (): unknown => JSON.parse(readFileSync(guardPath, "utf8"));
			const acquire = { action: "acquire", path: statePath, boundary: "settled" };

			const first = connectControl(socketPath);
			first.send(acquire);
			const granted = await first.read();
			expect(granted).toMatchObject({ ok: true, pid: process.pid, sleepReady: true, guardPath, worker });
			const token = holdToken(granted);
			expect(guard()).toMatchObject({ version: 1, token, pid: process.pid, valid: true, worker });
			expect(readWorkingSession(statePath).header.id).toBe(runtime.session.sessionId);
			first.send({ action: "release", token: "wrong-token" });
			expect(await first.read()).toMatchObject({ ok: false });
			expect(runtime.session.workingSessionGate.reserved).toBe(true);
			expect(() => runtime.session.settingsManager.setShellCommandPrefix("refused")).toThrow("reserved");
			// The guard is invalid on disk before the socket notification arrives.
			expect(guard()).toMatchObject({ token, valid: false });
			expect(await first.read()).toMatchObject({ invalidated: true, token });
			first.close();
			await vi.waitFor(() => expect(runtime.session.workingSessionGate.reserved).toBe(false));

			const oldId = runtime.session.sessionId;
			await runtime.newSession();
			expect(runtime.session.sessionId).not.toBe(oldId);
			const current = connectControl(socketPath);
			current.send(acquire);
			const currentHold = await current.read();
			expect(currentHold).toMatchObject({ ok: true });
			expect(readWorkingSession(statePath).header.id).toBe(runtime.session.sessionId);
			current.send({ action: "release", token: holdToken(currentHold) });
			expect(await current.read()).toEqual({ ok: true });
			expect(guard()).toMatchObject({ valid: false, reason: "released" });
			current.close();
			await vi.waitFor(() => expect(runtime.session.workingSessionGate.reserved).toBe(false));

			await runtime.dispose();
			expect(existsSync(socketPath)).toBe(false);
			expect(existsSync(guardPath)).toBe(false);
		},
	);

	it.each([false, true])(
		"ordinary restart finalization retains native shutdown error handling; unready=%s",
		async (unready) => {
			const { runtime } = await createRuntimeForTest((pi) => {
				pi.on("session_shutdown", () => {
					throw new Error("ordinary shutdown error");
				});
			});
			if (unready) {
				runtime.session.setWorkingSessionReady(false);
			}
			const finalized = vi.fn<() => Promise<boolean>>(async () => false);
			await startWorkingSessionControl(runtime, finalized, noTransport);
			await expect(runtime.dispose()).resolves.toBeUndefined();
			expect(finalized).toHaveBeenCalledOnce();
		},
	);

	describe.skipIf(process.platform === "win32")("completed-exit evidence", () => {
		it("produces current-worker completion evidence only after strict shutdown and full native save", async () => {
			let shutdowns = 0;
			const { runtime, tempDir } = await createRuntimeForTest((pi) => {
				pi.on("session_shutdown", () => {
					shutdowns++;
				});
				pi.on("working_session_save", (event) => {
					event.appendEntry("final-owner-state", { shutdowns });
				});
			});
			await runtime.session.prompt("completed conversation");
			await runtime.session.steer("accepted tail");
			const sessionId = runtime.session.sessionId;
			const exitPath = join(realpathSync(tempDir), "completed.json");
			const messages: unknown[] = [];
			const descriptors = {
				send: Object.getOwnPropertyDescriptor(process, "send"),
				connected: Object.getOwnPropertyDescriptor(process, "connected"),
			};
			// Only adapt IPC transport; the native producer must generate the state and receipt.
			Object.defineProperties(process, {
				connected: { configurable: true, value: true },
				send: {
					configurable: true,
					value: (message: unknown, done: (error: Error | null) => void) => {
						messages.push(message);
						done(null);
						return true;
					},
				},
			});
			onTestFinished(() => {
				for (const key of ["send", "connected"] as const) {
					const descriptor = descriptors[key];
					if (descriptor) {
						Object.defineProperty(process, key, descriptor);
					} else {
						Reflect.deleteProperty(process, key);
					}
				}
			});
			await startWorkingSessionControl(runtime, undefined, {
				...noTransport,
				exitPath,
				launch: "current-launch",
				worker: "current-worker",
			});
			await runtime.dispose();
			const statePath = `${exitPath}.state`;
			const state = readWorkingSession(statePath);
			expect(state.header.id).toBe(sessionId);
			expect(state.steeringText).toEqual(["accepted tail"]);
			expect(
				state.entries.find((entry) => entry.type === "custom" && entry.customType === "final-owner-state"),
			).toMatchObject({ data: { shutdowns: 1 } });
			expect(messages).toEqual([
				{
					type: "pi:completed",
					completed: {
						path: statePath,
						digest: createHash("sha256").update(readFileSync(statePath)).digest("hex"),
						sessionId,
						pid: process.pid,
						worker: "current-worker",
						launch: "current-launch",
					},
				},
			]);
			// The whole launcher, not a worker, owns the final attestation file.
			expect(existsSync(exitPath)).toBe(false);
		});

		it("does not await readiness or certify an unready final exit", async () => {
			const { runtime, tempDir } = await createRuntimeForTest(() => {});
			runtime.session.setWorkingSessionReady(false);
			const exitPath = join(realpathSync(tempDir), "unready-exit.json");
			await startWorkingSessionControl(runtime, undefined, { ...noTransport, exitPath });
			const disposing = runtime.dispose();
			try {
				expect(await Promise.race([disposing.then(() => true), setImmediate(false)])).toBe(true);
				expect(existsSync(`${exitPath}.state`)).toBe(false);
			} finally {
				await runtime.session.cancelWorkingSession("test cleanup");
				await disposing;
			}
		});

		it.each([
			{ scenario: "blocker", failure: undefined },
			{ scenario: "save failure", failure: "save persistence failed" },
			{ scenario: "shutdown failure", failure: "shutdown persistence failed" },
		])("withholds completed-exit evidence for $scenario", async ({ scenario, failure }) => {
			const listener = vi.fn<() => void>();
			const { runtime, tempDir } = await createRuntimeForTest((pi) => {
				pi.events.on("probe", listener);
				pi.on("session_shutdown", () => {
					if (scenario === "shutdown failure") {
						throw new Error(failure);
					}
				});
				pi.on("working_session_save", () => {
					if (scenario === "save failure") {
						throw new Error(failure);
					}
					return { blockers: scenario === "blocker" ? ["Independent native owner still running"] : [] };
				});
			});
			const bus = runtime.services.resourceLoader.getEventBus?.();
			assert(bus, "Expected the runtime resource loader's event bus");
			bus.emit("probe", null);
			expect(listener).toHaveBeenCalledOnce();
			const dispose = vi.spyOn(runtime.services.modelRuntime, "dispose");
			const exitPath = join(realpathSync(tempDir), "completed.json");
			await startWorkingSessionControl(runtime, undefined, { ...noTransport, exitPath });

			const [disposal] = await Promise.allSettled([runtime.dispose()]);
			const reason: unknown = disposal.status === "rejected" ? disposal.reason : undefined;
			expect(disposal.status).toBe(failure === undefined ? "fulfilled" : "rejected");
			expect(reason).toEqual(failure === undefined ? undefined : new Error(failure));
			expect(existsSync(exitPath)).toBe(false);
			expect(existsSync(`${exitPath}.state`)).toBe(false);
			bus.emit("probe", null);
			expect(listener).toHaveBeenCalledOnce();
			expect(dispose).toHaveBeenCalledOnce();
		});
	});
});
