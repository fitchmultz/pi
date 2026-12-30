import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type BashOperations,
	createBashTool,
	createLocalShellOperations,
	ShellTimeoutError,
} from "../src/core/tools/bash.ts";
import { createFindTool } from "../src/core/tools/find.ts";
import { createGrepTool } from "../src/core/tools/grep.ts";
import { createPowerShellTool } from "../src/core/tools/powershell.ts";
import { resolveSearchToolTimeout, startSearchExecution } from "../src/core/tools/search-process.ts";
import * as toolsManager from "../src/utils/tools-manager.ts";

const match = JSON.stringify({
	type: "match",
	data: { path: { text: "file.ts" }, line_number: 1, lines: { text: "needle\n" } },
});
const shell = process.platform === "android" ? "/system/bin/sh" : "/bin/sh";
const realSetTimeout = setTimeout;
const realNow = performance.now.bind(performance);

async function waitForFile(file: string): Promise<void> {
	const deadline = realNow() + 15_000;
	while (!existsSync(file)) {
		if (realNow() >= deadline) {
			throw new Error(`Process did not write its readiness marker: ${file}`);
		}
		await new Promise<void>((resolve) => {
			realSetTimeout(resolve, 25);
		});
	}
}

function probe(pid: number): string | undefined {
	try {
		process.kill(pid, 0);
		return undefined;
	} catch (error) {
		if (error instanceof Error && "code" in error && typeof error.code === "string") {
			return error.code;
		}
		throw error;
	}
}

it("validates finite positive search deadlines that fit a Node timer", () => {
	expect(resolveSearchToolTimeout()).toBe(30);
	expect(resolveSearchToolTimeout(0.125)).toBe(0.125);
	for (const invalid of [0, -1, Number.NaN, Infinity, Number.MAX_VALUE, 2_147_484]) {
		expect(() => resolveSearchToolTimeout(invalid)).toThrow("Invalid timeout");
	}
});

it("preserves a limited result after the deadline while still honoring caller abort", () => {
	const clock = vi.spyOn(performance, "now").mockReturnValue(0);
	const caller = new AbortController();
	const execution = startSearchExecution(1, caller.signal);
	try {
		execution.stopEarly();
		clock.mockReturnValue(1250);
		expect(execution.check).not.toThrow();
		caller.abort();
		expect(execution.check).toThrow("Operation aborted");
	} finally {
		execution.close();
		clock.mockRestore();
	}
});

it("applies the search cap only to read-only PowerShell pipelines", async () => {
	const exec = vi.fn<BashOperations["exec"]>();
	exec.mockImplementation(async (_command, _cwd, options) => {
		throw new ShellTimeoutError(options.timeout, undefined);
	});
	const tool = createPowerShellTool(tmpdir(), { operations: { exec } });
	const search = await tool.execute("powershell", {
		command: "Get-ChildItem -Recurse src | Measure-Object",
		timeout: 200,
	});
	const general = await tool.execute("powershell", {
		command: "Get-ChildItem -Recurse src | Remove-Item",
		timeout: 200,
	});
	expect(exec.mock.calls.map(([, , options]) => options.timeout)).toEqual([60, 200]);
	expect(search.isError).toBe(true);
	expect(general.isError).toBe(true);
	const content = search.content.at(0);
	expect(content?.type === "text" && content.text).toContain(
		"maximum search command limit; requested 200s was capped",
	);
});

describe.skipIf(process.platform === "win32")("bounded local searches", () => {
	let root: string;
	let bin: string;
	let pidFile: string;
	let workerFile: string;
	let readyFile: string;
	const timeoutSeconds = 2;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-search-bounds-"));
		bin = join(root, "bin");
		mkdirSync(bin);
		pidFile = join(root, "tool.pid");
		workerFile = join(root, "worker.pid");
		readyFile = join(root, "ready");
		vi.stubEnv("PI_CODING_AGENT_DIR", root);
	});

	afterEach(() => {
		vi.useRealTimers();
		for (const file of [pidFile, workerFile, join(root, "listing.pid")]) {
			if (!existsSync(file)) {
				continue;
			}
			const pid = Number(readFileSync(file, "utf8"));
			if (Number.isInteger(pid) && pid > 1 && probe(pid) === undefined) {
				try {
					process.kill(pid, "SIGKILL");
				} catch (error) {
					if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
						throw error;
					}
				}
			}
		}
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	function install(name: "fd" | "rg", body: string): void {
		const program = join(bin, `${name}.cjs`);
		writeFileSync(program, body);
		writeFileSync(
			join(bin, name),
			`#!${shell}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(program)} "$@"\n`,
			{ mode: 0o755 },
		);
	}

	function installProcessTree(name: "fd" | "rg", output: string): void {
		const worker = `
			const { writeFileSync } = require('node:fs');
			process.on('SIGTERM', () => {});
			writeFileSync(${JSON.stringify(workerFile)}, String(process.pid));
			setTimeout(() => {}, 15_000);
		`;
		install(
			name,
			`
			const { spawn } = require('node:child_process');
			const { existsSync, writeFileSync } = require('node:fs');
			process.on('SIGTERM', () => {});
			writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
			spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'inherit' });
			const report = setInterval(() => {
				if (!existsSync(${JSON.stringify(workerFile)})) return;
				clearInterval(report);
				process.stdout.write(${JSON.stringify(output)}, () => writeFileSync(${JSON.stringify(readyFile)}, 'ready'));
			}, 5);
			setTimeout(() => {}, 15_000);
		`,
		);
	}

	async function expectTreeGone(files = [pidFile, workerFile]): Promise<void> {
		const pids = files.map((file) => Number(readFileSync(file, "utf8")));
		await expect.poll(() => pids.map(probe), { timeout: 2000 }).toEqual(pids.map(() => "ESRCH"));
	}

	function watchedSignal(signal: AbortSignal | undefined): AbortSignal {
		if (signal === undefined) {
			throw new Error("Expected a search process to be launched with an abort signal");
		}
		expect(getEventListeners(signal, "abort")).not.toHaveLength(0);
		return signal;
	}

	it.each([
		[
			"rg",
			"grep",
			`${match}\n`,
			"Search",
			"1 match",
			'or file (avoid broad roots like ~ or /), add a glob filter (for example glob: "*.ts" or "src/**/*.ts"), or use a more specific pattern.',
		],
		[
			"fd",
			"find",
			"file.ts\0",
			"File search",
			"1 result",
			'(avoid broad roots like ~ or /), use a more specific glob pattern with a leading directory (for example "src/**/*.ts"), or inspect top-level directories with ls first.',
		],
	] as const)(
		"terminates a SIGTERM-resistant %s process group on timeout",
		async (name, tool, output, status, count, guidance) => {
			// Start the real process tree before advancing Pi's clock. The worker processes use real time.
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
			installProcessTree(name, output);
			const create = tool === "grep" ? createGrepTool : createFindTool;
			const agentTool = create(root, { timeoutSeconds });
			const caller = new AbortController();
			const launches = vi.spyOn(toolsManager, "spawnSearchTool");
			const outcome = agentTool
				.execute(tool, { path: ".", pattern: "needle" }, caller.signal)
				.catch((error: unknown) => error);
			await waitForFile(readyFile);
			const signal = watchedSignal(launches.mock.calls.at(-1)?.[2]);
			await vi.advanceTimersByTimeAsync(2250);
			vi.useRealTimers();
			expect(await outcome).toEqual(
				new Error(
					`${status} timed out after 2 seconds while scanning . (${count} found before timeout). The search process group was terminated.\n\nNarrow the search before retrying: set path to a specific subdirectory ${guidance}`,
				),
			);
			expect(getEventListeners(signal, "abort")).toHaveLength(0);
			expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
			await expectTreeGone();
		},
	);

	it("kills the same tree on caller abort and leaves no abort listeners", async () => {
		installProcessTree("rg", `${match}\n`);
		const controller = new AbortController();
		const outcome = createGrepTool(root)
			.execute("grep", { pattern: "needle" }, controller.signal)
			.catch((error: unknown) => error);
		await waitForFile(workerFile);
		controller.abort();
		expect(await outcome).toEqual(new Error("Operation aborted"));
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		await expectTreeGone();
	});

	it("releases active search and caller abort listeners after a successful find", async () => {
		const ready = join(root, "release");
		install(
			"fd",
			`
			const { existsSync, writeFileSync } = require('node:fs');
			writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
			const wait = setInterval(() => {
				if (!existsSync(${JSON.stringify(ready)})) return;
				clearInterval(wait);
				process.stdout.write('file.ts\\0');
			}, 5);
		`,
		);
		const launches = vi.spyOn(toolsManager, "spawnSearchTool");
		const caller = new AbortController();
		const pending = createFindTool(root).execute("find", { pattern: "*.ts" }, caller.signal);
		await waitForFile(pidFile);
		const signal = watchedSignal(launches.mock.calls.at(-1)?.[2]);
		expect(getEventListeners(caller.signal, "abort")).not.toHaveLength(0);
		writeFileSync(ready, "");
		await expect(pending).resolves.toMatchObject({ content: [{ type: "text", text: "file.ts" }] });
		expect(getEventListeners(signal, "abort")).toHaveLength(0);
		expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
	});

	it.each([
		["rg", "grep", `${match}\n`.repeat(2)],
		["fd", "find", "a.ts\0b.ts\0"],
	] as const)("kills the %s tree after collecting enough results", async (name, tool, output) => {
		installProcessTree(name, output);
		const create = tool === "grep" ? createGrepTool : createFindTool;
		const result = await create(root).execute(tool, { pattern: "needle", limit: 1 });
		const content = result.content.at(0);
		expect(content?.type === "text" && content.text).toContain("limit reached");
		await expectTreeGone();
	});

	it("uses the same deadline for rg --files and the subsequent content search", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const listingPid = join(root, "listing.pid");
		const releaseListing = join(root, "list");
		install(
			"rg",
			`
			const { existsSync, writeFileSync } = require('node:fs');
			if (process.argv.includes('--files')) {
				writeFileSync(${JSON.stringify(listingPid)}, String(process.pid));
				const wait = setInterval(() => {
					if (!existsSync(${JSON.stringify(releaseListing)})) return;
					clearInterval(wait);
					process.stdout.write('src/file.ts\\0');
				}, 5);
			} else {
				writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
				setTimeout(() => {}, 15_000);
			}
		`,
		);
		const agentTool = createGrepTool(root, { timeoutSeconds: 3 });
		const outcome = agentTool
			.execute("grep", { pattern: "needle", glob: "{src,lib}/**" })
			.catch((error: unknown) => error);
		await waitForFile(listingPid);
		await vi.advanceTimersByTimeAsync(1800);
		writeFileSync(releaseListing, "");
		await waitForFile(pidFile);
		await vi.advanceTimersByTimeAsync(1450);
		vi.useRealTimers();
		await expectTreeGone([pidFile]);
		const error = await outcome;
		expect(error).toBeInstanceOf(Error);
		expect(String(error)).toContain("0 matches found before timeout");
	});

	it.each(["rg", "fd"] as const)("caps multibyte %s stderr in bytes", async (name) => {
		install(name, `process.stderr.write('é'.repeat(100000) + 'TAIL', () => process.exit(2));`);
		const create = name === "rg" ? createGrepTool : createFindTool;
		await expect(create(root).execute(name, { pattern: "foo" })).rejects.toThrow(new Error("é".repeat(32768)));
	});

	it("uses normal limits for nonfinite SDK limit values", async () => {
		install("rg", `process.stdout.write(${JSON.stringify(`${match}\n`)}.repeat(101));`);
		install("fd", "process.stdout.write('file.ts\\0'.repeat(1001));");
		const matches = await createGrepTool(root).execute("grep", { pattern: "needle", limit: Number.NaN });
		const files = await createFindTool(root).execute("find", { pattern: "*.ts", limit: Number.POSITIVE_INFINITY });
		expect(matches.content[0]).toMatchObject({ type: "text" });
		const matchText = matches.content.at(0);
		const fileText = files.content.at(0);
		expect(matchText?.type === "text" && matchText.text).toContain("100 matches limit reached");
		expect(fileText?.type === "text" && fileText.text).toContain("1000 results limit reached");
	});

	it("applies the Bash search cap and tears down real subprocesses with corrective feedback", async () => {
		installProcessTree("rg", "");
		const local = createLocalShellOperations("bash", () => ({ shell, args: ["-c"] }));
		const exec = vi.fn<typeof local.exec>(async (command, cwd, options) => {
			// Exercise the real backend without a 60-second test: shorten its clock, keeping the requested tool timeout observable.
			try {
				return await local.exec(command, cwd, { ...options, timeout: 8 });
			} catch (error) {
				if (error instanceof ShellTimeoutError) {
					throw new ShellTimeoutError(options.timeout, error.shellExit);
				}
				throw error;
			}
		});
		const tool = createBashTool(root, { operations: { exec } });
		const result = await tool.execute("bash", {
			command: `${JSON.stringify(join(bin, "rg"))} needle .`,
			timeout: 180,
		});
		expect(exec.mock.calls[0]?.[2].timeout).toBe(60);
		expect(result.isError).toBe(true);
		const output = result.content.at(0);
		expect(output?.type === "text" && output.text).toMatch(
			/^Command timed out after 60 seconds \(maximum search command limit; requested 180s was capped\)\. The search process group was terminated\.\n\nThis command appears to be a filesystem or content search\./,
		);
		await expectTreeGone();
	});
});
