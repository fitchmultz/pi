import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import {
	type BashOperations,
	createBashTool,
	createBashToolDefinition,
	createLocalBashOperations,
} from "../src/core/tools/bash.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import * as shellModule from "../src/utils/shell.ts";
import { getTextOutput, useToolDirectory } from "./tools.test-fixtures.ts";

function createBashTestTool(...args: Parameters<typeof createBashToolDefinition>) {
	return wrapToolDefinition(createBashToolDefinition(...args));
}

let testDir: string;
let bashTool: ReturnType<typeof createBashTestTool>;
useToolDirectory((cwd) => {
	testDir = cwd;
	bashTool = createBashTestTool(cwd);
	// Keep spill files in the test directory, even when an assertion fails.
	vi.stubEnv("TMPDIR", cwd);
	vi.stubEnv("TMP", cwd);
	vi.stubEnv("TEMP", cwd);
});

describe("bash tool", () => {
	it("should report non-zero exit codes as error results with structured content", async () => {
		const result = await bashTool.execute("test-call-9", { command: "echo out; exit 3" });
		expect(result.isError).toBe(true);
		expect(getTextOutput(result)).toBe("out\n\n\nCommand exited with code 3");
		expect(result.structuredContent).toEqual({
			output: "out\n",
			truncated: false,
			exit_code: 3,
			wall_time_seconds: expect.any(Number) as unknown,
		});

		const ok = await bashTool.execute("test-call-9b", { command: "echo fine" });
		expect(ok.isError).toBeUndefined();
		expect(ok.structuredContent).toMatchObject({ output: "fine\n", exit_code: 0 });

		const empty = await bashTool.execute("test-call-9c", { command: "true" });
		expect(getTextOutput(empty)).toBe("(no output)");
		expect(empty.structuredContent).toMatchObject({ output: "", truncated: false });
	});

	it("should return up to 1 MiB of output in structured content", async () => {
		// 3000 lines exceed the model-facing 2000 line limit but not 1 MiB.
		const medium = await bashTool.execute("test-call-9d", { command: "seq 1 3000" });
		expect(getTextOutput(medium)).not.toContain("\n1\n2\n");
		expect(medium.details?.truncation?.truncated).toBe(true);
		expect(medium.structuredContent).toMatchObject({
			truncated: false,
			output: `${Array.from({ length: 3000 }, (_, i) => i + 1).join("\n")}\n`,
		});

		// About 2 MB: keeps the first and last 512 KiB around an omission marker.
		const large = await bashTool.execute("test-call-9e", { command: "seq 1 300000" });
		const path = large.details?.fullOutputPath;
		if (path === undefined) {
			throw new Error("Expected a full output file");
		}
		expect(large.structuredContent).toMatchObject({
			truncated: true,
			output: expect.stringMatching(
				/^1\n2\n3\n[\s\S]*\n\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n\n[\s\S]*299999\n300000\n$/,
			) as unknown,
			full_output_path: path,
		});
		expect(readFileSync(path, "utf8").endsWith("300000\n")).toBe(true);
	});

	// Regression tests for https://github.com/earendil-works/pi/issues/9577
	it.skipIf(process.platform === "win32")(
		"should map signal-killed commands to 128 plus the signal number",
		async () => {
			const operations = createLocalBashOperations();
			for (const { signal, exitCode } of [
				{ signal: "KILL", exitCode: 137 },
				{ signal: "TERM", exitCode: 143 },
			]) {
				const result = await operations.exec(`kill -${signal} $$`, testDir, { onData: () => {} });
				expect(result.exitCode).toBe(exitCode);
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"should report signal-killed commands as errors while preserving partial output",
		async () => {
			for (const { signal, exitCode } of [
				{ signal: "KILL", exitCode: 137 },
				{ signal: "TERM", exitCode: 143 },
			]) {
				const result = await bashTool.execute(`test-call-signal-${signal}`, {
					command: `printf 'before-kill\\n'; kill -${signal} $$`,
				});
				expect(result.isError).toBe(true);
				expect(getTextOutput(result)).toMatch(new RegExp(`before-kill\\s+Command exited with code ${exitCode}$`));
			}
		},
	);

	it("should reject a null exit code from custom operations", async () => {
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				await onData(Buffer.from("partial\n", "utf-8"));
				return { exitCode: null };
			},
		};
		const bash = createBashTestTool(testDir, { operations });

		await expect(bash.execute("test-call-null-exit", { command: "remote" })).rejects.toThrow(
			/partial\s+Command terminated without an exit code$/,
		);
	});

	it("should return an error result when an explicit timeout expires", async () => {
		const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("setInterval(() => {}, 1000)")}`;
		const result = await bashTool.execute("test-call-10", { command, timeout: 0.05 });
		expect(result.isError).toBe(true);
		expect(result.structuredContent).toBeUndefined();
		expect(getTextOutput(result)).toBe("Command timed out after 0.05 seconds");
	});

	it.each([
		{ error: "timeout:5", expected: "Command timed out after 5 seconds" },
		{ error: "aborted", expected: "Command aborted" },
	])("should include the full output path after $error", async ({ error, expected }) => {
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				for (let i = 1; i <= 3000; i++) {
					await onData(Buffer.from(`${i}\n`, "utf-8"));
				}
				throw new Error(error);
			},
		};
		const bash = createBashTestTool(testDir, { operations });
		const call = bash.execute(`test-call-${error}`, { command: "chatty-fail", timeout: 5 });
		let message: string;
		if (error === "aborted") {
			const thrown: unknown = await call.catch((failure: unknown) => failure);
			if (!(thrown instanceof Error)) {
				throw new Error("Expected bash to reject on abort");
			}
			message = thrown.message;
		} else {
			const result = await call;
			assert.equal(result.isError, true);
			assert.equal(result.structuredContent, undefined);
			assert.equal(result.details?.truncation?.truncated, true);
			assert.equal(result.details.truncation.totalLines, 3000);
			message = getTextOutput(result);
			assert.ok(message.includes(`Full output: ${result.details.fullOutputPath ?? ""}]`));
		}
		expect(message).toContain(expected);
		expect(message).toMatch(/\[Showing lines \d+-\d+ of \d+\. Full output: /);
		expect(message).not.toContain("Full output: undefined");
		const fullOutputPath = message.match(/Full output: ([^\]\n]+)/)?.[1];
		if (fullOutputPath === undefined) {
			throw new Error("Expected a full output file");
		}
		try {
			const fullOutput = readFileSync(fullOutputPath, "utf-8");
			expect(fullOutput).toContain("1\n2\n3");
			expect(fullOutput).toContain("2998\n2999\n3000");
		} finally {
			rmSync(fullOutputPath, { force: true });
		}
	});

	// Foreground commands without an explicit timeout used to run unbounded (PIF-201).
	it("should stop commands without an explicit timeout at the default limit", async () => {
		const seen: (number | undefined)[] = [];
		const operations: BashOperations = {
			exec: async (_command, _cwd, options) => {
				seen.push(options.timeout);
				return { exitCode: 0 };
			},
		};
		const bash = createBashTestTool(testDir, { operations });

		await bash.execute("test-call-default-timeout", { command: "anything" });
		await bash.execute("test-call-explicit-timeout", { command: "anything", timeout: 12 });
		await bash.execute("test-call-max-timeout", { command: "anything", timeout: 300 });
		expect(seen).toEqual([120, 12, 300]);
	});

	it("should suggest a background job or explicit foreground timeout when the default timeout expires", async () => {
		const operations: BashOperations = {
			exec: async () => {
				throw new Error("timeout:120");
			},
		};
		const bash = createBashTestTool(testDir, { operations });

		const result = await bash.execute("test-call-default-timeout-expired", { command: "hang" });
		expect(result.isError).toBe(true);
		const message = getTextOutput(result);
		expect(message).toContain("Command timed out after 120 seconds (the default limit)");
		expect(message).toContain("Use background_command for long builds, tests, and watches.");
		expect(message).toContain(
			"Pass an explicit timeout up to 300 seconds if you need the foreground result in this turn.",
		);
	});

	it("should point to background_command when the maximum foreground timeout expires", async () => {
		const operations: BashOperations = {
			exec: async () => {
				throw new Error("timeout:300");
			},
		};
		const bash = createBashTestTool(testDir, { operations });

		const result = await bash.execute("test-call-max-timeout-expired", { command: "hang", timeout: 300 });
		expect(result.isError).toBe(true);
		const message = getTextOutput(result);
		expect(message).toContain("Command timed out after 300 seconds");
		expect(message).not.toContain("(the default limit)");
		expect(message).toContain("Use background_command for commands that need longer than 300 seconds.");
	});

	it("should reject invalid and over-limit foreground timeouts before spawning", async () => {
		let spawned = 0;
		const operations: BashOperations = {
			exec: async () => {
				spawned++;
				return { exitCode: 0 };
			},
		};
		const bash = createBashTestTool(testDir, { operations });

		for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			await expect(
				bash.execute(`test-call-invalid-timeout-${String(timeout)}`, { command: "anything", timeout }),
			).rejects.toThrow("Invalid timeout: must be a finite positive number of seconds");
		}
		await expect(bash.execute("test-call-over-max-timeout", { command: "anything", timeout: 301 })).rejects.toThrow(
			"Invalid timeout: 301 seconds exceeds the maximum foreground timeout of 300 seconds. Use background_command for longer commands.",
		);
		expect(spawned).toBe(0);
	});

	it("should throw error when cwd does not exist", async () => {
		const nonexistentCwd = "/this/directory/definitely/does/not/exist/12345";

		const bashToolWithBadCwd = createBashTool(nonexistentCwd);

		await expect(bashToolWithBadCwd.execute("test-call-11", { command: "echo test" })).rejects.toThrow(
			/Working directory does not exist/,
		);
	});

	it("should handle process spawn errors", async () => {
		vi.spyOn(shellModule, "getShellConfig").mockReturnValueOnce({
			shell: "/nonexistent-shell-path-xyz123",
			args: ["-c"],
		});

		const bashWithBadShell = createBashTool(testDir);

		await expect(bashWithBadShell.execute("test-call-12", { command: "echo test" })).rejects.toThrow(/ENOENT/);
	});

	it("resolves the configured local shell and bypasses lookup for custom operations", async () => {
		const shellPath = join(testDir, "custom-shell");
		const getShellConfigSpy = vi.spyOn(shellModule, "getShellConfig");
		const bash = createBashTool(testDir, { shellPath });
		await expect(bash.execute("bad-custom-shell", { command: "echo test" })).rejects.toThrow(
			"Custom shell path not found:",
		);
		expect(getShellConfigSpy).toHaveBeenCalledWith(shellPath);

		getShellConfigSpy.mockClear();
		const custom = createBashTool(testDir, {
			shellPath,
			operations: { exec: async () => ({ exitCode: 0 }) },
		});
		await expect(custom.execute("custom-shell-operation", { command: "echo test" })).resolves.toMatchObject({
			structuredContent: { exit_code: 0 },
		});
		expect(getShellConfigSpy).not.toHaveBeenCalled();
	});

	// On Windows only: there a lookup may start where.exe and git; on Unix it stays an access() call per command.
	it("should look the shell up once per operations instance on Windows, per command elsewhere", async () => {
		const getShellConfigSpy = vi
			.spyOn(shellModule, "getShellConfig")
			.mockReturnValue({ shell: process.execPath, args: ["-e", ""] });
		const ops = createLocalBashOperations();
		await ops.exec("first", testDir, { onData: () => {} });
		await ops.exec("second", testDir, { onData: () => {} });
		expect(getShellConfigSpy).toHaveBeenCalledTimes(process.platform === "win32" ? 1 : 2);
	});

	it("should send commands over stdin when shell resolution requires it", async () => {
		vi.spyOn(shellModule, "getShellConfig").mockReturnValue({
			shell: process.execPath,
			args: [
				"-e",
				'let input = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (chunk) => { input += chunk; }); process.stdin.on("end", () => { process.stdout.write(input); });',
			],
			commandTransport: "stdin",
		});
		const chunks: Buffer[] = [];
		const ops = createLocalBashOperations({ shellPath: "C:\\Windows\\System32\\bash.exe" });
		const command =
			'name=World; echo "Hello, $name!"; count=3; for i in $(seq 1 $count); do echo "Iteration $i of $count"; done';

		const result = await ops.exec(command, testDir, {
			onData: (data) => {
				chunks.push(data);
			},
		});

		expect(result.exitCode).toBe(0);
		expect(Buffer.concat(chunks).toString("utf-8")).toBe(command);
	});

	it.skipIf(process.platform === "win32")("should resolve legacy WSL bash.exe to stdin command transport", () => {
		const originalCwd = process.cwd();
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		const shellPath = "C:\\Windows\\System32\\bash.exe";
		writeFileSync(join(testDir, shellPath), "");
		try {
			process.chdir(testDir);
			Object.defineProperty(process, "platform", {
				configurable: true,
				value: "win32",
			});

			expect(shellModule.getShellConfig(shellPath)).toEqual({
				shell: shellPath,
				args: ["-s"],
				commandTransport: "stdin",
			});
		} finally {
			process.chdir(originalCwd);
			if (platformDescriptor) {
				Object.defineProperty(process, "platform", platformDescriptor);
			}
		}
	});

	it("should prepend command prefix when configured", async () => {
		const bashWithPrefix = createBashTool(testDir, {
			commandPrefix: "export TEST_VAR=hello",
		});

		const result = await bashWithPrefix.execute("test-prefix-1", { command: "echo $TEST_VAR" });
		expect(getTextOutput(result).trim()).toBe("hello");
	});

	it("should include output from both prefix and command", async () => {
		const bashWithPrefix = createBashTool(testDir, {
			commandPrefix: "echo prefix-output",
		});

		const result = await bashWithPrefix.execute("test-prefix-2", { command: "echo command-output" });
		expect(getTextOutput(result).trim()).toBe("prefix-output\ncommand-output");
	});

	it("should coalesce streaming updates for chatty output", async () => {
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				for (let i = 0; i < 5000; i++) {
					await onData(Buffer.from(`line ${i}\n`, "utf-8"));
				}
				return { exitCode: 0 };
			},
		};
		const updates: Array<{ content: Array<{ type: string; text?: string }>; details?: unknown }> = [];
		const bash = createBashTestTool(testDir, { operations });

		const result = await bash.execute("test-call-chatty-updates", { command: "chatty" }, undefined, (update) =>
			updates.push(update),
		);

		expect(updates.length).toBeLessThan(25);
		expect(getTextOutput(result)).toContain("line 4999");
	});

	it("should not count a trailing newline as an extra truncated bash output line", async () => {
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				for (let i = 1; i <= 4000; i++) {
					await onData(Buffer.from(`line-${String(i).padStart(4, "0")}\n`, "utf-8"));
				}
				return { exitCode: 0 };
			},
		};
		const bash = createBashTestTool(testDir, { operations });

		const result = await bash.execute("test-call-trailing-newline-line-count", { command: "many-lines" });
		const output = getTextOutput(result);

		expect(result.details?.truncation?.totalLines).toBe(4000);
		expect(result.details?.truncation?.outputLines).toBe(2000);
		expect(output).toContain("line-2001");
		expect(output).toContain("line-4000");
		expect(output).toMatch(/\[Showing lines 2001-4000 of 4000\. Full output: /);
		expect(output).not.toContain("line-4001");
	});

	// #12062: a short line followed by one line far past the limit returned no output at all.
	it("should show the end of an over-long last line after a short line", async () => {
		const longLine = `${"y".repeat(219_000)}END`;
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				const data = Buffer.from(`first line\n${longLine}\n`, "utf-8");
				for (let i = 0; i < data.length; i += 8192) {
					await onData(data.subarray(i, i + 8192));
				}
				return { exitCode: 0 };
			},
		};
		const bash = createBashTestTool(testDir, { operations });

		const result = await bash.execute("test-call-long-last-line", { command: "grep -n x bundle.min.js" });
		const output = getTextOutput(result);

		expect(result.details?.truncation?.lastLinePartial).toBe(true);
		expect(output).toContain("yyyyEND");
		expect(output).toContain("[Showing last 50.0KB of line 2 (line is 213.9KB).");
	});

	// #12350: an over-long line followed by a blank line returned "(no output)".
	it.each([
		[60_000, "\n"],
		[219_000, "\n"],
		[219_000, "\r\n"],
	])("should show the end of an over-long line followed by a blank line (%i bytes, %j)", async (length, eol) => {
		const longLine = `${"y".repeat(length)}END`;
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				const data = Buffer.from(`first line${eol}${longLine}${eol}${eol}`, "utf-8");
				for (let i = 0; i < data.length; i += 8192) {
					await onData(data.subarray(i, i + 8192));
				}
				return { exitCode: 0 };
			},
		};
		const bash = createBashTestTool(testDir, { operations });

		const result = await bash.execute("test-call-long-line-blank-line", { command: "long-line" });
		const output = getTextOutput(result);

		expect(result.details?.truncation?.lastLinePartial).toBe(true);
		expect(output).toMatch(/^y+END\r?\n/);
		const size = length === 60_000 ? "58.6KB" : "213.9KB";
		expect(output).toContain(`[Showing last 50.0KB of line 2 (line is ${size}).`);
	});

	it("should measure the partial UTF-8 line across tail trims, excluding trailing whitespace lines", async () => {
		const full = `first\n${"€".repeat(150_000)}\n\n${" ".repeat(1024)}\n`;
		const data = Buffer.from(full);
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				for (let i = 0; i < data.length; i += 8192) {
					await onData(data.subarray(i, i + 8192));
				}
				return { exitCode: 0 };
			},
		};
		const bash = createBashTestTool(testDir, { operations });
		const result = await bash.execute("test-call-long-utf8-line", { command: "long-line" });
		const path = result.details?.fullOutputPath;
		if (path === undefined) {
			throw new Error("Expected a full output file");
		}
		try {
			expect(getTextOutput(result)).toContain("[Showing last 49.0KB of line 2 (line is 439.5KB).");
			expect(result.structuredContent).toMatchObject({ output: full, truncated: false });
			expect(readFileSync(path).equals(data)).toBe(true);
		} finally {
			rmSync(path, { force: true });
		}
	});

	it("should decode UTF-8 characters split across output chunks", async () => {
		const euro = Buffer.from("€\n", "utf-8");
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				await onData(euro.subarray(0, 1));
				await onData(euro.subarray(1));
				return { exitCode: 0 };
			},
		};
		const bash = createBashTestTool(testDir, { operations });

		const result = await bash.execute("test-call-split-utf8", { command: "split-utf8" });

		expect(getTextOutput(result).trim()).toBe("€");
	});

	it("should expose local bash operations for extension reuse", async () => {
		const ops = createLocalBashOperations();
		const chunks: Buffer[] = [];
		// An extension written for the `(data: Buffer) => void` type may return a value. It is ignored.
		const onData: (data: Buffer) => void = (data) => chunks.push(data);

		const result = await ops.exec("echo $TEST_LOCAL_BASH_OPS", testDir, {
			onData,
			env: { ...process.env, TEST_LOCAL_BASH_OPS: "from-local-ops" },
		});

		expect(result.exitCode).toBe(0);
		expect(Buffer.concat(chunks).toString("utf-8").trim()).toBe("from-local-ops");
	});

	it("should preserve executeBash sanitization when using local bash operations", async () => {
		const result = await executeBashWithOperations(
			"printf '\\033[31mred\\033[0m\\r\\n'",
			process.cwd(),
			createLocalBashOperations(),
		);

		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("red\n");
	});

	it.each(["tool", "session"] as const)(
		"persists full output after line truncation through the %s",
		async (caller) => {
			const command = "seq 3000";
			const result =
				caller === "tool"
					? await bashTool.execute("line-truncation", { command }).then((run) => ({
							path: run.details?.fullOutputPath,
							truncated: run.details?.truncation?.truncatedBy === "lines",
							output: getTextOutput(run),
						}))
					: await executeBashWithOperations(command, testDir, createLocalBashOperations()).then((run) => ({
							path: run.fullOutputPath,
							truncated: run.truncated,
							output: run.output,
						}));

			expect(result.truncated).toBe(true);
			expect(result.output).toContain("2998\n2999\n3000");
			expect(result.output).not.toContain("\n1\n2\n3\n");
			if (result.path === undefined) {
				throw new Error("Expected a full output file");
			}
			expect(readFileSync(result.path, "utf8")).toBe(
				`${Array.from({ length: 3000 }, (_, i) => i + 1).join("\n")}\n`,
			);
		},
	);
});
