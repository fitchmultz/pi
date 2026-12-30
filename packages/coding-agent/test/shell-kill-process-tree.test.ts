import type * as ChildProcess from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	killProcessTree,
	killTrackedDetachedChildren,
	trackDetachedChildPid,
	watchOwnedProcessGroup,
} from "../src/utils/shell.ts";

const { spawnMock, spawnSyncMock } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	spawnSyncMock: vi.fn(),
}));

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawn: spawnMock,
	spawnSync: spawnSyncMock,
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

// Regression coverage for #11252: stop-before-kill is macOS-only and best-effort.
describe("killProcessTree", () => {
	beforeEach(() => {
		Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
		vi.spyOn(process, "kill").mockReturnValue(true);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
	});

	it("stops the macOS process group before killing it without resuming it", () => {
		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
		]);
	});

	it("still kills the group when stopping fails", () => {
		vi.mocked(process.kill).mockImplementationOnce(() => {
			throw new Error("stop failed");
		});

		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
		]);
	});

	it("falls back to killing the shell when the group kill fails", () => {
		vi.mocked(process.kill).mockImplementation((pid, signal) => {
			if (pid < 0 && signal === "SIGKILL") throw new Error("group kill failed");
			return true;
		});

		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
			[1234, "SIGKILL"],
		]);
	});

	it("tolerates failure of both group signals and the fallback", () => {
		vi.mocked(process.kill).mockImplementation(() => {
			throw new Error("process no longer exists");
		});

		expect(() => killProcessTree(1234)).not.toThrow();
		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
			[1234, "SIGKILL"],
		]);
	});

	it("keeps Linux group termination unchanged", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });

		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([[-1234, "SIGKILL"]]);
	});
});

// Shutdown paths exit right after killing the tracked shells. On Windows an asynchronous taskkill lost
// that race: libuv's job object killed the shell first, and taskkill /T then missed its descendants.
describe("killTrackedDetachedChildren", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		spawnMock.mockReset();
		spawnSyncMock.mockReset();
		if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
	});

	it("waits for one taskkill of all tracked trees on Windows", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		trackDetachedChildPid(1234);
		trackDetachedChildPid(5678);

		killTrackedDetachedChildren();

		expect(spawnMock).not.toHaveBeenCalled();
		expect(spawnSyncMock).toHaveBeenCalledTimes(1);
		expect(spawnSyncMock).toHaveBeenCalledWith(
			expect.stringMatching(/taskkill.exe$/),
			["/F", "/T", "/PID", "1234", "/PID", "5678"],
			expect.objectContaining({ timeout: 2000, windowsHide: true }),
		);

		killTrackedDetachedChildren();
		expect(spawnSyncMock).toHaveBeenCalledTimes(1);
	});

	it("kills each tracked process group on POSIX", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		vi.spyOn(process, "kill").mockReturnValue(true);
		trackDetachedChildPid(1234);

		killTrackedDetachedChildren();

		expect(spawnMock).not.toHaveBeenCalled();
		expect(spawnSyncMock).not.toHaveBeenCalled();
		expect(vi.mocked(process.kill).mock.calls).toEqual([[-1234, "SIGKILL"]]);
	});

	it("starts the search watchdog with the Android system shell when PREFIX is invalid", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "android" });
		vi.stubEnv("PREFIX", "relative/termux");
		const write = vi.fn<(line: string) => void>();
		spawnMock.mockReturnValue({
			pid: 9001,
			exitCode: null,
			signalCode: null,
			stdin: { destroyed: false, on: () => {}, unref: () => {}, end: () => {}, write },
			unref: () => {},
			once: () => {},
		});
		try {
			watchOwnedProcessGroup(1234);
			watchOwnedProcessGroup(5678);
			expect(spawnMock).toHaveBeenCalledTimes(1);
			expect(spawnMock).toHaveBeenCalledWith(
				"/system/bin/sh",
				["-c", expect.stringContaining("/system/bin/sleep"), "pi-watchdog"],
				expect.objectContaining({ env: process.env }),
			);
			expect(write.mock.calls).toEqual([["+1234\n"], ["+5678\n"]]);
		} finally {
			killTrackedDetachedChildren();
			vi.unstubAllEnvs();
		}
	});

	it.each([
		{
			platform: "linux" as const,
			expectedScript: /kill -STOP "-?\$id"[\s\S]*kill -KILL "-?\$id"[\s\S]*kill -0 "-?\$id"/,
		},
		{
			platform: "darwin" as const,
			expectedScript: /kill -STOP "-?\$id"[\s\S]*\/bin\/ps -g "\$csv" -o state=[\s\S]*kill -KILL "-?\$id"/,
		},
	])("installs a stop-before-kill watchdog script on $platform", ({ platform, expectedScript }) => {
		Object.defineProperty(process, "platform", { configurable: true, value: platform });
		spawnMock.mockReturnValue({
			pid: 9001,
			exitCode: null,
			signalCode: null,
			stdin: {
				destroyed: false,
				on: vi.fn(),
				unref: vi.fn(),
				write: vi.fn(() => true),
				end: vi.fn(),
				destroy: vi.fn(),
			},
			unref: vi.fn(),
			once: vi.fn(),
		});
		try {
			watchOwnedProcessGroup(1234, { shell: "/bin/sh", args: [], path: "/bin:/usr/bin" });
			expect(spawnMock).toHaveBeenCalledWith(
				"/bin/sh",
				["-c", expect.stringMatching(expectedScript), "pi-watchdog"],
				expect.objectContaining({ detached: true }),
			);
		} finally {
			killTrackedDetachedChildren();
		}
	});

	it("ends the Watchdog without releasing its owned groups on POSIX", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		vi.spyOn(process, "kill").mockReturnValue(true);
		const writes: string[] = [];
		const end = vi.fn();
		spawnMock.mockReturnValue({
			pid: 9002,
			exitCode: null,
			signalCode: null,
			stdin: {
				destroyed: false,
				on: vi.fn(),
				unref: vi.fn(),
				write: vi.fn((line: string) => {
					writes.push(line);
					return true;
				}),
				end,
				destroy: vi.fn(),
			},
			unref: vi.fn(),
			once: vi.fn(),
		});
		watchOwnedProcessGroup(1234, { shell: "/bin/sh", args: [], path: "/bin:/usr/bin" });
		expect(writes).toEqual(["+1234\n"]);

		killTrackedDetachedChildren();

		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(spawnSyncMock).not.toHaveBeenCalled();
		expect(end).toHaveBeenCalledTimes(1);
		expect(writes).toEqual(["+1234\n"]);
		expect(process.kill).not.toHaveBeenCalled();
	});

	it("caps immediate watchdog exits and kills groups directly when no watchdog remains", async () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		vi.spyOn(process, "kill").mockReturnValue(true);
		vi.useFakeTimers();
		try {
			const children: Map<string, () => void>[] = [];
			spawnMock.mockImplementation(() => {
				const handlers = new Map<string, () => void>();
				children.push(handlers);
				return {
					pid: 9000 + children.length,
					exitCode: null,
					signalCode: null,
					stdin: {
						destroyed: false,
						on: vi.fn(),
						unref: vi.fn(),
						write: vi.fn(() => true),
						end: vi.fn(),
						destroy: vi.fn(),
					},
					unref: vi.fn(),
					once: vi.fn((event: string, handler: () => void) => {
						handlers.set(event, handler);
					}),
				};
			});
			const launcher = { shell: "/bin/sh", args: [], path: "/bin:/usr/bin" };
			const exitCurrent = () => {
				children.at(-1)?.get("exit")?.();
			};

			watchOwnedProcessGroup(1234, launcher);
			expect(spawnMock).toHaveBeenCalledTimes(1);
			for (let respawn = 1; respawn <= 3; respawn++) {
				exitCurrent();
				await vi.advanceTimersByTimeAsync(50);
				expect(spawnMock).toHaveBeenCalledTimes(1 + respawn);
			}
			exitCurrent();
			expect(spawnMock).toHaveBeenCalledTimes(4);

			watchOwnedProcessGroup(5678, launcher);
			await vi.advanceTimersByTimeAsync(500);
			expect(spawnMock).toHaveBeenCalledTimes(4);

			killTrackedDetachedChildren();

			expect(vi.mocked(process.kill).mock.calls).toEqual([
				[-1234, "SIGSTOP"],
				[-1234, "SIGKILL"],
				[-5678, "SIGSTOP"],
				[-5678, "SIGKILL"],
			]);
		} finally {
			killTrackedDetachedChildren();
			vi.useRealTimers();
		}
	});

	it("falls back to direct group kills when shutdown races an unspawned watchdog child", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		vi.spyOn(process, "kill").mockReturnValue(true);
		const write = vi.fn(() => true);
		const end = vi.fn();
		const destroy = vi.fn();
		spawnMock.mockReturnValue({
			pid: undefined,
			exitCode: null,
			signalCode: null,
			stdin: {
				destroyed: false,
				on: vi.fn(),
				unref: vi.fn(),
				write,
				end,
				destroy,
			},
			unref: vi.fn(),
			once: vi.fn(),
		});

		watchOwnedProcessGroup(1234, { shell: "/nonexistent/sh", args: [], path: "/bin" });
		expect(write).not.toHaveBeenCalled();

		killTrackedDetachedChildren();

		expect(end).not.toHaveBeenCalled();
		expect(destroy).toHaveBeenCalledTimes(1);
		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
		]);
	});
});
