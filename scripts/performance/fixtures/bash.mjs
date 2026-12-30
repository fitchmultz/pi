import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { performance } from "node:perf_hooks";
import { executeBashWithOperations } from "#pi-performance-source/packages/coding-agent/src/core/bash-executor.ts";
import {
	createBashTool,
	createLocalBashOperations,
} from "#pi-performance-source/packages/coding-agent/src/core/tools/bash.ts";
import { witness } from "../proof.mjs";

const [sink = "normal", mib = "8", owner = "tool"] = process.argv.slice(2);
const totalBytes = Number(mib) * 1024 * 1024;
assert.ok(Number.isSafeInteger(totalBytes) && totalBytes > 51200, "Use a payload exceeding the spill threshold");
assert.ok(sink === "normal" || sink === "slow");
assert.ok(owner === "tool" || owner === "executor");
const unit = Buffer.from("0123456789abcdef\n");
const tile = Buffer.alloc(65536);
for (let i = 0; i < tile.length; i++) {
	tile[i] = unit.readUInt8(i % unit.length);
}
const hash = createHash("sha256");
for (let remaining = totalBytes; remaining > 0; remaining -= tile.length) {
	hash.update(tile.subarray(0, Math.min(remaining, tile.length)));
}
const expectedHash = hash.digest("hex");
const producer = `const unit=Buffer.from('0123456789abcdef\\n');const tile=Buffer.alloc(65536);for(let i=0;i<tile.length;i++)tile[i]=unit[i%unit.length];let left=${totalBytes};function pump(){while(left>0){const part=tile.subarray(0,Math.min(left,tile.length));left-=part.length;if(!process.stdout.write(part)){process.stdout.once('drain',pump);return;}}}pump();`;
/** @param {string} s */
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const command = `${quote(process.execPath)} -e ${quote(producer)}`;
/** @type {fs.WriteStream[]} */
const streams = [];
const original = fs.createWriteStream;
let maxWritableLength = 0;
let maxRSS = 0;
let maxExternal = 0;
let maxArrayBuffers = 0;
let falseWrites = 0;
let closedAt = Number.NaN;
/** @param {fs.WriteStream} stream */
const observe = (stream) => {
	maxWritableLength = Math.max(maxWritableLength, stream.writableLength);
	const memory = process.memoryUsage();
	maxRSS = Math.max(maxRSS, memory.rss);
	maxExternal = Math.max(maxExternal, memory.external);
	maxArrayBuffers = Math.max(maxArrayBuffers, memory.arrayBuffers);
};
fs.createWriteStream = function (path, options) {
	const stream = original.call(this, path, options);
	if (basename(String(path)).startsWith("pi-bash-")) {
		streams.push(stream);
		stream.once("close", () => {
			closedAt = performance.now();
		});
		const writeOne = stream._write.bind(stream);
		stream._write = (...args) => {
			if (sink === "slow") {
				setTimeout(writeOne, 20, ...args);
			} else {
				writeOne(...args);
			}
		};
		const writeMany = stream._writev?.bind(stream);
		if (writeMany !== undefined) {
			stream._writev = (...args) => {
				if (sink === "slow") {
					setTimeout(writeMany, 20, ...args);
				} else {
					writeMany(...args);
				}
			};
		}
		const write = stream.write.bind(stream);
		/** @param {unknown} chunk @param {BufferEncoding | ((error?: Error | null) => void)} [encoding] @param {(error?: Error | null) => void} [callback] */
		stream.write = (chunk, encoding, callback) => {
			let result;
			if (typeof encoding === "function") {
				result = write(chunk, encoding);
			} else if (typeof encoding === "string") {
				result = callback !== undefined ? write(chunk, encoding, callback) : write(chunk, encoding);
			} else {
				result = callback !== undefined ? write(chunk, callback) : write(chunk);
			}
			if (!result) {
				falseWrites++;
			}
			observe(stream);
			return result;
		};
	}
	return stream;
};
syncBuiltinESMExports();
const sourcePaths = [
	"packages/coding-agent/src/core/tools/bash.ts",
	"packages/coding-agent/src/core/tools/output-accumulator.ts",
	"packages/coding-agent/src/core/bash-executor.ts",
	"packages/coding-agent/src/utils/child-process.ts",
	"packages/coding-agent/src/utils/output-files.ts",
	"packages/coding-agent/src/utils/shell.ts",
];
const sourceHashes = Object.fromEntries(
	sourcePaths.map((path) => [path, createHash("sha256").update(fs.readFileSync(path)).digest("hex")]),
);
console.log(
	JSON.stringify({
		kind: "environment",
		note: "native operation clock excludes fixture setup, hashing and process startup; compare persisted completion",
		node: process.version,
		platform: process.platform,
		arch: process.arch,
		sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
		sourceHashes,
		sink,
		owner,
		fixture: { totalBytes, tileBytes: tile.length, sha256: expectedHash },
		sinkDelayMs: sink === "slow" ? 20 : 0,
		highWaterMark: "unchanged Node fs default",
	}),
);
const before = process.memoryUsage();
const started = performance.now();

const result =
	owner === "tool"
		? {
				kind: /** @type {const} */ ("tool"),
				value: await createBashTool(process.cwd()).execute("native-probe", { command }),
			}
		: {
				kind: /** @type {const} */ ("executor"),
				value: await executeBashWithOperations(command, process.cwd(), createLocalBashOperations()),
			};
const returnedAt = performance.now();
const atReturnStreamState = streams.map((stream) => ({
	closed: stream.closed,
	writableFinished: stream.writableFinished,
	writableLength: stream.writableLength,
	highWaterMark: stream.writableHighWaterMark,
}));
/** @type {unknown} */
const details = result.kind === "tool" ? result.value.details : undefined;
let path;
if (result.kind === "tool") {
	assert.ok(typeof details === "object" && details !== null && "fullOutputPath" in details);
	path = details.fullOutputPath;
} else {
	path = result.value.fullOutputPath;
}
assert.ok(typeof path === "string");
const atReturn = fs.existsSync(path) ? fs.statSync(path).size : 0;
// Baseline executor returns before finish. Observe both the public return and final persisted bytes.
await Promise.all(
	streams
		.filter((stream) => !stream.closed)
		.map(
			(stream) =>
				new Promise((resolve, reject) => {
					stream.once("close", () => resolve(undefined));
					stream.once("error", reject);
				}),
		),
);
assert.ok(Number.isFinite(closedAt), "The private spill file must close");
const output = fs.readFileSync(path);
const checksum = createHash("sha256").update(output).digest("hex");
const display =
	result.kind === "tool"
		? result.value.content.map((block) => (block.type === "text" ? block.text : "")).join("")
		: result.value.output;
let truncation;
let structured;
if (result.kind === "tool") {
	const data = result.value.structuredContent;
	assert.ok(typeof details === "object" && details !== null && "truncation" in details);
	const truncated = details.truncation;
	assert.ok(
		typeof truncated === "object" &&
			truncated !== null &&
			"content" in truncated &&
			typeof truncated.content === "string",
	);
	assert.ok(typeof data === "object" && data !== null && "output" in data && typeof data["output"] === "string");
	truncation = {
		...truncated,
		content: undefined,
		contentSha256: createHash("sha256").update(truncated.content).digest("hex"),
	};
	structured = {
		...data,
		outputSha256: createHash("sha256").update(data["output"]).digest("hex"),
		output: undefined,
		wall_time_seconds: undefined,
		full_output_path:
			typeof data["full_output_path"] === "string" && data["full_output_path"].length > 0
				? "<output-path>"
				: undefined,
	};
} else {
	truncation = result.value.truncated;
}
const diagnostic = {
	kind: "result",
	owner,
	sink,
	atReturnBytes: atReturn,
	atReturnStreamState,
	finalBytes: output.length,
	expectedBytes: totalBytes,
	checksum,
	exact: output.length === totalBytes && checksum === expectedHash,
	timing: { publicReturnMs: returnedAt - started, persistedCompletionMs: closedAt - started },
	maxWritableLength,
	falseWrites,
	memoryBefore: before,
	memoryAfter: process.memoryUsage(),
	maxRSS,
	maxExternal,
	maxArrayBuffers,
	maxRssKiB: process.resourceUsage().maxRSS,
	streamState: streams.map((s) => ({
		closed: s.closed,
		writableFinished: s.writableFinished,
		writableLength: s.writableLength,
		highWaterMark: s.writableHighWaterMark,
	})),
	displayChecksum: createHash("sha256").update(display.replaceAll(path, "<output-path>")).digest("hex"),
	truncation,
	structured,
};
console.log(JSON.stringify(diagnostic));
witness(
	"bash-spill",
	{ sink, owner, totalBytes, expectedHash },
	{
		finalBytes: output.length,
		checksum,
		displayChecksum: diagnostic.displayChecksum,
		truncation: diagnostic.truncation,
		structured: diagnostic.structured,
	},
);
fs.rmSync(path, { force: true });
fs.createWriteStream = original;
syncBuiltinESMExports();
if (!diagnostic.exact) {
	process.exitCode = 1;
}
