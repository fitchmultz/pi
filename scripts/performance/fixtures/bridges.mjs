import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { copyJson, isJsonValue } from "#pi-performance-source/packages/chord/src/json.ts";
import { renderToolSample } from "#pi-performance-source/packages/codemode/src/declarations.ts";
import { CodemodeSandbox } from "#pi-performance-source/packages/codemode/src/runtime/host.ts";
import { loadQuickJSWasm } from "#pi-performance-source/packages/codemode/src/wasm.ts";
import {
	consumeSseStream,
	McpHttpError,
	StreamableHttpTransport,
} from "#pi-performance-source/packages/mcp/src/transports/streamable-http.ts";
import { witness } from "../proof.mjs";

const root = process.env["PI_PERF_REPO"];
assert.ok(root !== undefined);
const mode = process.argv[2] ?? "sse";
const smoke = process.argv.includes("--smoke");
/** @param {string} name @param {number} fallback */
function number(name, fallback) {
	const value = Number(process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1] ?? fallback);
	assert.ok(Number.isSafeInteger(value) && value > 0, name);
	return value;
}
const size = number("size", smoke ? 4096 : 1024 * 1024);
const chunkSize = number("chunk", smoke ? 127 : 4096);
const repeat = number("repeat", smoke ? 1 : 5);
const instrument = process.argv.includes("--instrument");
const sources = [
	"packages/codemode/src/runtime/host.ts",
	"packages/codemode/src/runtime/execution.ts",
	"packages/codemode/src/runtime/vm.ts",
	"packages/codemode/src/runtime/prelude-source.ts",
	"packages/codemode/src/declarations.ts",
	"packages/chord/src/json.ts",
	"packages/mcp/src/transports/streamable-http.ts",
];
const hashes = Object.fromEntries(
	sources.map((path) => [
		path,
		createHash("sha256")
			.update(readFileSync(`${root}/${path}`))
			.digest("hex"),
	]),
);
const payload = "x".repeat(size);
/** @param {Buffer} bytes */
const chunks = (bytes) =>
	Array.from({ length: Math.ceil(bytes.length / chunkSize) }, (_, i) =>
		bytes.subarray(i * chunkSize, (i + 1) * chunkSize),
	);
const sseBytes = Buffer.from(`id: item\r\ndata: ${payload}\r\n\r\n`);
const sseChunks = chunks(sseBytes);
const tools = Array.from({ length: number("tools", smoke ? 2 : 200) }, (_, i) => ({
	name: `mcp__example__tool_${i}`,
	description: `Example tool ${i}`,
	inputSchema: {
		type: "object",
		properties: Object.fromEntries(
			Array.from({ length: number("properties", smoke ? 2 : 20) }, (_property, j) => [
				`p${j}`,
				{ type: "integer", minimum: 0, maximum: 100, description: `Argument ${j}` },
			]),
		),
	},
	outputSchema: {
		type: "object",
		properties: { content: { type: "array", items: { type: "object", properties: { text: { type: "string" } } } } },
	},
}));
const jsonFixture = {
	messages: Array.from({ length: number("objects", smoke ? 2 : 10000) }, (_, i) => ({
		id: i,
		text: "example",
		nested: [true, null, { value: i }],
	})),
};
/** @type {ReturnType<typeof copyJson> | undefined} */
let copiedJson;
/** @type {CodemodeSandbox | undefined} */
let sandbox;
if (mode === "sandbox") {
	const started = performance.now();
	await loadQuickJSWasm();
	console.log(JSON.stringify({ mode: "wasm-load-and-compile", ms: performance.now() - started }));
	sandbox = new CodemodeSandbox({ tools: [{ name: "echo", execute: (args) => args }], timeoutMs: 30000 });
}
/** @type {unknown} */
let httpError;
/** @param {ReturnType<typeof copyJson> | undefined} copied */
function verifyCopy(copied) {
	assert.ok(typeof copied === "object" && copied !== null && !Array.isArray(copied));
	assert.ok(Array.isArray(copied["messages"]) && copied["messages"].length === jsonFixture.messages.length);
	assert.notEqual(copied, jsonFixture);
}
/** @param {unknown} error */
function verifyHttpError(error) {
	assert.ok(error instanceof McpHttpError);
	assert.equal(error.status, 503);
	assert.ok(error.body === payload.slice(0, 8192));
}
async function work() {
	switch (mode) {
		case "sse": {
			let at = 0;
			let received = 0;
			let byteLengthCharacters = 0;
			/** @type {{byteLength:typeof Buffer.byteLength}} */
			const buffer = Buffer;
			const byteLength = buffer.byteLength;
			if (instrument) {
				Buffer.byteLength = (value, encoding) => {
					if (typeof value === "string") {
						byteLengthCharacters += value.length;
					}
					return Reflect.apply(byteLength, Buffer, [value, encoding]);
				};
			}
			try {
				/** @type {ReadableStream<Uint8Array>} */
				const stream = new ReadableStream({
					pull(controller) {
						const chunk = sseChunks[at++];
						if (chunk !== undefined) {
							controller.enqueue(chunk);
						} else {
							controller.close();
						}
					},
				});
				await consumeSseStream(stream, {
					onEvent(event) {
						received++;
						assert.ok(event.data === payload);
						assert.equal(event.id, "item");
					},
				});
				assert.equal(received, 1);
			} finally {
				Buffer.byteLength = byteLength;
			}
			return {
				chunks: sseChunks.length,
				wireBytes: sseBytes.length,
				...(instrument ? { byteLengthCharacters } : {}),
			};
		}

		case "http-error": {
			let pulledBytes = 0;
			let at = 0;
			const bytes = chunks(Buffer.from(payload));
			const transport = new StreamableHttpTransport({
				url: "http://unused.invalid/mcp",
				fetch: async () =>
					new Response(
						new ReadableStream({
							pull(controller) {
								const chunk = bytes[at++];
								if (chunk !== undefined) {
									pulledBytes += chunk.length;
									controller.enqueue(chunk);
								} else {
									controller.close();
								}
							},
						}),
						{ status: 503 },
					),
			});
			httpError = undefined;
			try {
				await transport.start();
				await assert.rejects(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" }), (error) => {
					httpError = error;
					return true;
				});
			} finally {
				await transport.close();
			}
			return { pulledBytes, bodyCharacters: Math.min(size, 8192) };
		}
		case "metadata": {
			let characters = 0;
			for (const tool of tools) {
				characters += renderToolSample(tool).length;
			}
			return { tools: tools.length, characters };
		}
		case "sandbox": {
			assert.ok(sandbox !== undefined);
			const result = await sandbox.execute(
				`const outputs = await Promise.all(Array.from({length:${number("calls", smoke ? 1 : 100)}}, (_, i) => tools.echo({i}))); return outputs.length;`,
			);
			assert.equal(result.ok, true, result.ok ? undefined : result.error.message);
			assert.equal(result.value, number("calls", smoke ? 1 : 100));
			return { calls: result.calls.length };
		}
		case "json": {
			assert.equal(isJsonValue(jsonFixture), true);
			const copied = copyJson(jsonFixture);
			copiedJson = copied;
			return { objects: jsonFixture.messages.length };
		}
		default:
			throw new Error(`Unknown mode ${mode}`);
	}
}
console.log(
	JSON.stringify({
		mode,
		node: process.version,
		size,
		chunkSize,
		repeat,
		instrument,
		sourceHashes: hashes,
	}),
);
try {
	for (let trial = -1; trial < repeat; trial++) {
		global.gc?.();
		const before = process.memoryUsage();
		const started = performance.now();
		const result = await work();
		const ms = performance.now() - started;
		const after = process.memoryUsage();
		if (mode === "json") {
			verifyCopy(copiedJson);
		}
		if (mode === "http-error") {
			verifyHttpError(httpError);
		}
		const output = Object.fromEntries(
			Object.entries(result).filter(([key]) => !["byteLengthCharacters", "pulledBytes"].includes(key)),
		);
		if (trial < 0) {
			continue;
		}
		if (mode === "json") {
			assert.deepEqual(copiedJson, jsonFixture);
		}
		/** @type {unknown} */
		let proof = output;
		if (mode === "json") {
			proof = { ...output, copied: copiedJson };
		}
		if (mode === "metadata") {
			proof = { ...output, samples: tools.map((tool) => renderToolSample(tool)) };
		}
		witness(mode, { size, chunkSize, tools, jsonFixture }, proof);
		console.log(
			JSON.stringify({
				trial,
				ms,
				heapDelta: after.heapUsed - before.heapUsed,
				externalDelta: after.external - before.external,
				maxRssKiB: process.resourceUsage().maxRSS,
				...result,
			}),
		);
	}
} finally {
	await sandbox?.close();
}
