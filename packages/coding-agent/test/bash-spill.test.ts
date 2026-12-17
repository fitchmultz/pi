import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import { createBashTool, createLocalBashOperations } from "../src/core/tools/bash.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, STRUCTURED_MAX_BYTES } from "../src/core/tools/truncate.ts";

const createWriteStream = fs.createWriteStream;
let directory: string;
const spills: fs.WriteStream[] = [];
// The local shell stops reading at 1 MiB of unwritten output. The chunk that reaches the limit, one more
// when Node resumes the pipes at exit, and the in-memory prefix written at spill creation come on top.
const maximumQueuedBytes = 1048576 + 262144;

function quote(value: string): string {
	return `'${value.replace(/\\/g, "/").replace(/'/g, `'"'"'`)}'`;
}

function producer(source: string): string {
	return `${quote(process.execPath)} -e ${quote(source)}`;
}

function spillSink(delay: number, fail = false): () => number {
	let maximumQueued = 0;
	vi.spyOn(fs, "createWriteStream").mockImplementation((path, options) => {
		const stream = createWriteStream(path, options);
		spills.push(stream);
		const write = stream._write.bind(stream);
		const writev = stream._writev!.bind(stream);
		vi.spyOn(stream, "_write").mockImplementation((chunk, encoding, callback) => {
			setTimeout(() => {
				maximumQueued = Math.max(maximumQueued, stream.writableLength);
				if (fail) callback(new Error("spill ENOSPC fixture"));
				else write(chunk, encoding, callback);
			}, delay);
		});
		vi.spyOn(stream, "_writev").mockImplementation((chunks, callback) => {
			setTimeout(() => {
				maximumQueued = Math.max(maximumQueued, stream.writableLength);
				if (fail) callback(new Error("spill ENOSPC fixture"));
				else writev(chunks, callback);
			}, delay);
		});
		return stream;
	});
	syncBuiltinESMExports();
	return () => maximumQueued;
}

function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

beforeEach(() => {
	directory = fs.mkdtempSync(join(tmpdir(), "pi-native-spill-test-"));
});

afterEach(async () => {
	for (const stream of spills.splice(0)) {
		if (!stream.closed) {
			const completed = finished(stream, { cleanup: true });
			stream.end();
			await completed.catch(() => {});
		}
		fs.rmSync(String(stream.path), { force: true });
	}
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	fs.rmSync(directory, { recursive: true, force: true });
});

describe("failed Bash output", () => {
	it.each([
		["lines", `setup failed\n${"progress\n".repeat(3000)}final diagnostic\nEND\n`, DEFAULT_MAX_LINES - 1],
		["bytes", `setup failed\n${"progress\n".repeat(1000)}${"界".repeat(17000)}final diagnostic\nEND\n`, 82],
		["single line", `setup failed:${"😀".repeat(300000)}final diagnostic END`, 1],
		["padded long line", `setup failed:${"😀".repeat(300000)}final diagnostic END\n${"\t\n".repeat(1950)}`, 1],
	])("keeps the opening and the end within the display budget: %s", async (_, output, shownLines) => {
		const input = join(directory, "input");
		fs.writeFileSync(input, output);
		const result = await createBashTool(directory).execute("failed", {
			command: `cat ${quote(input)}; exit 7`,
		});
		const path = result.details!.fullOutputPath!;
		try {
			const preview = result.details!.truncation!;
			expect(preview.content.startsWith("setup failed")).toBe(true);
			expect(preview.content).toContain("[... middle omitted ...]");
			expect(preview.content).toMatch(/final diagnostic\sEND$/);
			expect(preview.content).not.toContain("�");
			expect(preview.outputBytes).toBe(Buffer.byteLength(preview.content));
			expect(preview.outputBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
			expect(preview.content.split("\n").length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
			const [opening] = preview.content.split("\n[... middle omitted ...]\n");
			expect(Buffer.byteLength(opening)).toBeLessThanOrEqual(2 * 1024);
			expect(preview.outputLines).toBe(shownLines);
			expect(result.isError).toBe(true);
			expect(result.content[0]).toMatchObject({
				text: `${preview.content}\n\n[Full output: ${path}]\n\nCommand exited with code 7`,
			});
			expect(fs.readFileSync(path, "utf8")).toBe(output);
			expect(result.structuredContent).toMatchObject({
				exit_code: 7,
				...(Buffer.byteLength(output) > STRUCTURED_MAX_BYTES
					? { truncated: true, full_output_path: path }
					: { truncated: false, output }),
			});
		} finally {
			fs.rmSync(path, { force: true });
		}
	});

	it("does not label a retained tail as the beginning when the log could not be saved", async () => {
		spillSink(0, true);
		const result = await createBashTool(directory).execute("unsaved", {
			command: "seq 50000; exit 7",
		});
		expect(result.details?.fullOutputError).toContain("spill ENOSPC fixture");
		expect(result.details?.truncation?.content.startsWith("48001\n")).toBe(true);
		expect(result.structuredContent).toMatchObject({ exit_code: 7, truncated: true });
	});

	it.each([
		["lines", "\n".repeat(1950)],
		["bytes", " ".repeat(50000)],
	])("does not spend the remaining %s on blank lines after the diagnostic", async (_, padding) => {
		const text = `${"checking input\n".repeat(100)}FAIL`;
		const output = `${text}\n${padding}`;
		fs.writeFileSync(join(directory, "input"), output);
		const result = await createBashTool(directory).execute("blank-tail", { command: "cat input; exit 1" });
		const path = result.details!.fullOutputPath!;
		try {
			expect(result.details!.truncation!).toMatchObject({
				content: text,
				totalBytes: Buffer.byteLength(output),
				outputBytes: Buffer.byteLength(text),
				outputLines: 101,
			});
			expect(fs.readFileSync(path, "utf8")).toBe(output);
			expect(result.structuredContent).toMatchObject({ output, exit_code: 1 });
		} finally {
			fs.rmSync(path, { force: true });
		}
	});
});

describe("native Bash spill backpressure", () => {
	it.each(["tool", "executor"] as const)(
		"preserves all %s bytes with bounded slow-file queuing and a closed result",
		async (owner) => {
			const maximumQueued = spillSink(10);
			const rows = Array.from({ length: 262144 }, (_, index) => `${String(index).padStart(6, "0")}abcdefghij\n`);
			const expected = `BEGIN\n${rows.join("")}END\n`;
			const input = join(directory, "input");
			fs.writeFileSync(input, expected);
			const command = producer(`require('fs').createReadStream(${JSON.stringify(input)}).pipe(process.stdout)`);
			let path: string;
			if (owner === "tool") {
				const result = await createBashTool(directory).execute("spill", { command });
				path = result.details!.fullOutputPath!;
				expect(result.structuredContent).toMatchObject({
					exit_code: 0,
					truncated: true,
					full_output_path: path,
					output: `${expected.slice(0, 524288)}\n\n[... 3407882 bytes omitted ...]\n\n${expected.slice(-524288)}`,
				});
				expect(result.details!.truncation).toMatchObject({
					totalBytes: 4456458,
					totalLines: 262146,
					outputLines: 2000,
				});
			} else {
				const result = await executeBashWithOperations(command, directory, createLocalBashOperations());
				path = result.fullOutputPath!;
				expect(result).toMatchObject({ exitCode: 0, cancelled: false, truncated: true });
				expect(result.output).toBe(`${rows.slice(-1999).join("")}END`);
			}
			expect(fs.readFileSync(path, "utf8")).toBe(expected);
			// The budget is independent of total output size.
			expect(maximumQueued()).toBeLessThanOrEqual(maximumQueuedBytes);
			// The command is read while earlier chunks are written. Waiting for each chunk's write queues two chunks.
			expect(maximumQueued()).toBeGreaterThan(262144);
			expect(spills.every((stream) => stream.closed && stream.writableFinished)).toBe(true);
		},
	);

	it("preserves each pipe's byte order when stdout and stderr share a slow spill", async () => {
		const maximumQueued = spillSink(10);
		const stdout = Array.from({ length: 262144 }, (_, index) => String(index).padStart(6, "0")).join("");
		const stderr = stdout.replace(/\d/g, (digit) => String.fromCharCode(65 + Number(digit)));
		const stdoutPath = join(directory, "stdout");
		const stderrPath = join(directory, "stderr");
		fs.writeFileSync(stdoutPath, stdout);
		fs.writeFileSync(stderrPath, stderr);
		const result = await createBashTool(directory).execute("both-pipes", {
			command: producer(
				`require('fs').createReadStream(${JSON.stringify(stdoutPath)}).pipe(process.stdout);require('fs').createReadStream(${JSON.stringify(stderrPath)}).pipe(process.stderr)`,
			),
		});
		const combined = fs.readFileSync(result.details!.fullOutputPath!, "utf8");
		expect(combined.replace(/[A-J]/g, "")).toBe(stdout);
		expect(combined.replace(/\d/g, "")).toBe(stderr);
		expect(maximumQueued()).toBeLessThanOrEqual(maximumQueuedBytes);
	});

	it("drains a slow final spill after the child exits without invoking the orphan-stdio cutoff", async () => {
		spillSink(150);
		const expected = `${"last chunk\n".repeat(200000)}END\n`;
		const input = join(directory, "input");
		fs.writeFileSync(input, expected);
		const result = await createBashTool(directory).execute("final-drain", {
			command: producer(`require('fs').createReadStream(${JSON.stringify(input)}).pipe(process.stdout)`),
		});
		expect(fs.readFileSync(result.details!.fullOutputPath!, "utf8")).toBe(expected);
		expect(result.structuredContent).toMatchObject({
			output: `${expected.slice(0, 524288)}\n\n[... 1151428 bytes omitted ...]\n\n${expected.slice(-524288)}`,
			exit_code: 0,
			truncated: true,
		});
	});

	it("retains literal raw binary bytes while decoding the structured result", async () => {
		spillSink(5);
		const input = join(directory, "binary");
		const expected = Buffer.concat([
			Buffer.from("row\n".repeat(20000)),
			Buffer.from([0xff, 0, 0xe2, 0x82, 0xac, 10]),
		]);
		fs.writeFileSync(input, expected);
		const result = await createBashTool(directory).execute("binary", {
			command: producer(
				`require('fs').createReadStream(${JSON.stringify(input)}, {highWaterMark:8191}).pipe(process.stdout)`,
			),
		});
		expect(fs.readFileSync(result.details!.fullOutputPath!)).toEqual(expected);
		expect(result.structuredContent).toMatchObject({ output: `${"row\n".repeat(20000)}�\0€\n`, truncated: false });
	});

	it.each(["tool", "executor"] as const)(
		"reaps an aborted %s producer, closes its partial spill and permits recovery",
		async (owner) => {
			spillSink(10);
			const controller = new AbortController();
			let collectedBytes = 0;
			const pidPath = join(directory, "producer.pid");
			const input = join(directory, "input");
			const expected = "cancel row\n".repeat(200000);
			fs.writeFileSync(input, expected);
			const command = producer(
				`require('fs').writeFileSync(${JSON.stringify(pidPath)},String(process.pid));require('fs').createReadStream(${JSON.stringify(input)}).pipe(process.stdout);setInterval(()=>{},1000);`,
			);
			const abortOnSpill = () => {
				if (spills.length > 0) controller.abort();
			};
			const timer = setInterval(abortOnSpill, 1);
			try {
				if (owner === "tool") {
					await expect(
						createBashTool(directory).execute("cancel", { command }, controller.signal, (update) => {
							collectedBytes = update.details?.truncation?.totalBytes ?? collectedBytes;
						}),
					).rejects.toThrow("Command aborted");
				} else {
					const result = await executeBashWithOperations(command, directory, createLocalBashOperations(), {
						signal: controller.signal,
						onChunk: (chunk) => {
							collectedBytes += Buffer.byteLength(chunk);
						},
					});
					expect(result).toMatchObject({ cancelled: true, exitCode: undefined });
				}
			} finally {
				clearInterval(timer);
				controller.abort();
			}
			const pid = Number(fs.readFileSync(pidPath, "utf8"));
			await expect.poll(() => processExists(pid)).toBe(false);
			const path = String(spills[0].path);
			const partial = fs.readFileSync(path);
			expect(partial.length).toBe(collectedBytes);
			expect(partial.length).toBeGreaterThan(0);
			expect(partial.length).toBeLessThan(Buffer.byteLength(expected));
			expect(partial).toEqual(Buffer.from(expected).subarray(0, partial.length));
			expect(spills[0].closed).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(fs.statSync(path).size).toBe(partial.length);
			const recovery = await createBashTool(directory).execute("recovery", { command: "printf recovered" });
			expect(recovery.structuredContent).toMatchObject({ output: "recovered", exit_code: 0 });
		},
	);

	it.each(["tool", "executor"] as const)(
		"resumes backpressure, drops the partial file and reports fullOutputError when a %s spill fails",
		async (owner) => {
			spillSink(5, true);
			// Output over 1 MiB so backpressure engages before the write error arrives.
			const rows = "failed row\n".repeat(150_000);
			const expected = `${rows}END\n`;
			const input = join(directory, "input");
			fs.writeFileSync(input, expected);
			const command = producer(`require('fs').createReadStream(${JSON.stringify(input)}).pipe(process.stdout)`);
			if (owner === "tool") {
				const result = await createBashTool(directory).execute("fail", { command });
				expect(result.details?.fullOutputPath).toBeUndefined();
				expect(result.details?.fullOutputError).toContain("spill ENOSPC fixture");
				expect(result.structuredContent).toMatchObject({
					exit_code: 0,
					truncated: true,
					full_output_error: expect.stringContaining("spill ENOSPC fixture"),
				});
				expect(result.content[0]?.type === "text" ? result.content[0].text : "").toContain("END");
			} else {
				const result = await executeBashWithOperations(command, directory, createLocalBashOperations());
				expect(result).toMatchObject({
					exitCode: 0,
					cancelled: false,
					truncated: true,
					fullOutputPath: undefined,
					fullOutputError: expect.stringContaining("spill ENOSPC fixture"),
				});
				expect(result.output.endsWith("END")).toBe(true);
			}
			expect(spills.length).toBeGreaterThan(0);
			expect(spills.every((stream) => stream.closed && !stream.writableFinished)).toBe(true);
			expect(spills.every((stream) => !fs.existsSync(String(stream.path)))).toBe(true);
		},
	);

	it.skipIf(process.platform === "win32").each(["symlink", "hardlink"] as const)(
		"never overwrites a spill-path %s alias",
		async (alias) => {
			const target = join(directory, "private-existing");
			fs.writeFileSync(target, "DO NOT OVERWRITE\n", { mode: 0o600 });
			vi.spyOn(fs, "createWriteStream").mockImplementation((path, options) => {
				if (alias === "symlink") fs.symlinkSync(target, String(path));
				else fs.linkSync(target, String(path));
				const stream = createWriteStream(path, options);
				spills.push(stream);
				return stream;
			});
			syncBuiltinESMExports();
			const result = await createBashTool(directory).execute("alias", {
				command: producer("process.stdout.write('private row\\n'.repeat(10000))"),
			});
			expect(result.details?.fullOutputPath).toBeUndefined();
			expect(result.details?.fullOutputError).toMatch(/EEXIST/);
			expect(fs.readFileSync(target, "utf8")).toBe("DO NOT OVERWRITE\n");
			expect(fs.statSync(target).mode & 0o777).toBe(0o600);
		},
	);
});
