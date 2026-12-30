import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import type * as Os from "node:os";
import { spawn, spawnSync } from "child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "fs";
import { arch, platform, tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureTool, getLatestVersion, spawnSearchTool, type ToolStatus } from "../src/utils/tools-manager.ts";

const originalOffline = process.env.PI_OFFLINE;
const actualFsRef = vi.hoisted(() => ({ current: undefined as typeof Fs | undefined }));

vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof Fs>();
	actualFsRef.current = actual;
	return {
		...actual,
		existsSync: vi.fn(() => false),
		chmodSync: vi.fn(actual.chmodSync),
		renameSync: vi.fn(actual.renameSync),
	};
});

vi.mock("os", async (importOriginal) => {
	const actual = await importOriginal<typeof Os>();
	return {
		...actual,
		arch: vi.fn(() => "x64"),
		platform: vi.fn(() => "linux"),
	};
});

vi.mock("child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof ChildProcess>();
	return {
		...actual,
		spawn: vi.fn(actual.spawn),
		spawnSync: vi.fn(() => ({ error: new Error("not found") })),
	};
});

afterEach(() => {
	if (originalOffline === undefined) delete process.env.PI_OFFLINE;
	else process.env.PI_OFFLINE = originalOffline;
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.mocked(arch).mockReturnValue("x64");
	vi.mocked(platform).mockReturnValue("linux");
	vi.mocked(existsSync).mockReset().mockReturnValue(false);
	if (actualFsRef.current) {
		vi.mocked(chmodSync).mockReset().mockImplementation(actualFsRef.current.chmodSync);
		vi.mocked(renameSync).mockReset().mockImplementation(actualFsRef.current.renameSync);
	}
	vi.mocked(spawnSync)
		.mockReset()
		.mockReturnValue({ error: new Error("not found") } as ReturnType<typeof spawnSync>);
});

function redirectResponse(location: string): Response {
	return new Response(null, { status: 302, headers: { location } });
}

describe("getLatestVersion", () => {
	it("resolves the release redirect without sending the client token to GitHub", async () => {
		const fetchMock = vi.fn(async () => redirectResponse("https://github.com/sharkdp/fd/releases/tag/v10.4.2"));
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestVersion("sharkdp/fd")).resolves.toBe("10.4.2");
		expect(fetchMock).toHaveBeenCalledWith(
			"https://github.com/sharkdp/fd/releases/latest",
			expect.objectContaining({
				redirect: "manual",
				headers: { "User-Agent": expect.stringMatching(/^pi\/\S+ \([^)]+\)$/) },
			}),
		);
	});

	it("keeps tags without a v prefix intact", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => redirectResponse("https://github.com/BurntSushi/ripgrep/releases/tag/15.2.0")),
		);

		await expect(getLatestVersion("BurntSushi/ripgrep")).resolves.toBe("15.2.0");
	});

	it("resolves relative redirect targets", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => redirectResponse("/sharkdp/fd/releases/tag/v10.4.2")),
		);

		await expect(getLatestVersion("sharkdp/fd")).resolves.toBe("10.4.2");
	});

	it("discards the redirect response body", async () => {
		const response = new Response("<html></html>", {
			status: 302,
			headers: { location: "https://github.com/sharkdp/fd/releases/tag/v10.4.2" },
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => response),
		);

		await expect(getLatestVersion("sharkdp/fd")).resolves.toBe("10.4.2");
		expect(response.bodyUsed).toBe(true);
	});

	it("fails clearly when the endpoint does not redirect", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("not found", { status: 404 })),
		);

		await expect(getLatestVersion("sharkdp/fd")).rejects.toThrow(
			"Failed to resolve latest sharkdp/fd release: HTTP 404 without redirect",
		);
	});

	it("fails clearly when the redirect does not point at a release tag", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => redirectResponse("https://github.com/login")),
		);

		await expect(getLatestVersion("sharkdp/fd")).rejects.toThrow(
			"Failed to resolve latest sharkdp/fd release: unexpected redirect to https://github.com/login",
		);
	});
});

describe("spawnSearchTool", () => {
	// PEA-250: a failed launch must not repeat discovery with synchronous --version probes.
	it("distinguishes missing commands from an invalid cwd or arguments without probing again", async () => {
		const missing = join(tmpdir(), "missing-search-bin");
		vi.stubEnv("PATH", missing);
		vi.mocked(spawnSync).mockClear();

		await expect(spawnSearchTool("fd", [])).resolves.toBeUndefined();
		expect(spawnSync).not.toHaveBeenCalled();
		await expect(spawnSearchTool("rg", [], undefined, missing)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(spawnSearchTool("fd", ["bad\0argument"])).rejects.toMatchObject({ code: "ERR_INVALID_ARG_VALUE" });
		expect(spawnSync).not.toHaveBeenCalled();
	});
});

describe("ensureTool", () => {
	beforeEach(() => {
		vi.stubEnv("PATH", join(tmpdir(), "missing-search-bin"));
	});

	it("tries fd then fdfind asynchronously with ignored output", async () => {
		vi.mocked(spawnSync).mockClear();
		vi.mocked(spawn).mockClear();
		await ensureTool("fd");
		expect(spawnSync).not.toHaveBeenCalled();
		expect(vi.mocked(spawn).mock.calls).toEqual([
			["fd", ["--version"], { stdio: "ignore" }],
			["fdfind", ["--version"], { stdio: "ignore" }],
		]);
	});

	it("reports status through a callback without writing to the console", async () => {
		process.env.PI_OFFLINE = "1";
		const statuses: ToolStatus[] = [];
		const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await ensureTool("fd", (status) => statuses.push(status));

		expect(result).toBeUndefined();
		expect(statuses).toEqual([
			{
				type: "warning",
				message: "fd not found. Offline mode enabled, skipping download.",
			},
		]);
		expect(consoleLog).not.toHaveBeenCalled();
		consoleLog.mockRestore();
	});

	it("surfaces the error cause chain when a download fails", async () => {
		delete process.env.PI_OFFLINE;
		const cause = new Error("connect ETIMEDOUT 140.82.113.3:443");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("fetch failed", { cause });
			}),
		);
		const statuses: ToolStatus[] = [];

		const result = await ensureTool("fd", (status) => statuses.push(status));

		expect(result).toBeUndefined();
		expect(statuses).toEqual([
			{ type: "info", message: "fd not found. Downloading..." },
			{
				type: "warning",
				message: "Failed to download fd: fetch failed: connect ETIMEDOUT 140.82.113.3:443",
			},
		]);
	});

	// #11209: ARM32 previously fell back to x86-64 release archives.
	it.each(["arm", "ia32"])("does not download x86-64 binaries on %s", async (architecture) => {
		delete process.env.PI_OFFLINE;
		vi.mocked(arch).mockReturnValue(architecture as NodeJS.Architecture);
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const statuses: ToolStatus[] = [];

		const result = await ensureTool("rg", (status) => statuses.push(status));

		expect(result).toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(statuses).toEqual([
			{
				type: "warning",
				message: `ripgrep not found. Automatic download is not supported on linux/${architecture}. Install ripgrep with your system package manager.`,
			},
		]);
	});

	it("cleans up temporary download artifacts when a download stream fails mid-transfer", async () => {
		delete process.env.PI_OFFLINE;
		const agentDir = mkdtempSync(join(tmpdir(), "pi-tools-fail-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		const binDir = join(agentDir, "bin");
		let observedEntriesDuringDownload: string[] = [];
		try {
			const fetchMock = vi.fn(async (url: string | URL | Request) => {
				const urlStr = String(url);
				if (urlStr.endsWith("/releases/latest")) {
					return redirectResponse("https://github.com/sharkdp/fd/releases/tag/v10.4.2");
				}
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("partial-archive-bytes"));
						setTimeout(() => {
							observedEntriesDuringDownload = readdirSync(binDir);
							controller.error(new Error("connection reset"));
						}, 10);
					},
				});
				return new Response(stream, { status: 200 });
			});
			vi.stubGlobal("fetch", fetchMock);

			const result = await ensureTool("fd");
			expect(result).toBeUndefined();
			expect(observedEntriesDuringDownload).toHaveLength(1);
			expect(observedEntriesDuringDownload[0]).not.toBe("fd-v10.4.2-x86_64-unknown-linux-musl.tar.gz");
			expect(readdirSync(binDir)).toEqual([]);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("sets executable permissions before atomic rename on POSIX and cleans temporary artifacts", async () => {
		delete process.env.PI_OFFLINE;
		const agentDir = mkdtempSync(join(tmpdir(), "pi-tools-install-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		const binDir = join(agentDir, "bin");
		const expectedBinary = join(binDir, "fd");
		const actualFs = actualFsRef.current!;
		const events: Array<{ op: "chmod"; path: string; mode: number } | { op: "rename"; src: string; dest: string }> =
			[];
		try {
			vi.mocked(existsSync).mockImplementation((p) => {
				const str = String(p);
				return str !== expectedBinary && str.startsWith(binDir) ? actualFs.existsSync(p) : false;
			});
			vi.mocked(spawnSync).mockImplementation((_cmd, args) => {
				const argList = (args ?? []).map(String);
				const extractDir = argList[argList.indexOf("-C") + 1];
				const nested = join(extractDir, "fd-v10.4.2-x86_64-unknown-linux-musl");
				mkdirSync(nested, { recursive: true });
				writeFileSync(join(nested, "fd"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
				return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) } as ReturnType<typeof spawnSync>;
			});
			vi.mocked(chmodSync).mockImplementation((p, mode) => {
				events.push({ op: "chmod", path: String(p), mode: Number(mode) });
				actualFs.chmodSync(p, mode);
			});
			vi.mocked(renameSync).mockImplementation((src, dest) => {
				events.push({ op: "rename", src: String(src), dest: String(dest) });
				actualFs.renameSync(src, dest);
			});
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string | URL | Request) => {
					if (String(url).endsWith("/releases/latest")) {
						return redirectResponse("https://github.com/sharkdp/fd/releases/tag/v10.4.2");
					}
					return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
				}),
			);

			const installed = await ensureTool("fd");
			expect(installed).toBe(expectedBinary);
			expect(events).toHaveLength(2);
			expect(events[0]).toMatchObject({ op: "chmod", mode: 0o755 });
			expect(events[1]).toMatchObject({ op: "rename", dest: expectedBinary });
			if (events[0].op === "chmod" && events[1].op === "rename") {
				expect(events[0].path).toBe(events[1].src);
				expect(events[0].path).not.toBe(expectedBinary);
			}
			expect(statSync(expectedBinary).mode & 0o777).toBe(0o755);
			expect(readdirSync(binDir)).toEqual(["fd"]);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
});
