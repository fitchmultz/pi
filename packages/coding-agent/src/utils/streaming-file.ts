import { createHash, type Hash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { isJsonValue } from "@earendil-works/chord/json";
import { getManyValues, isFlushable, none } from "stream-chain/core";
import { Assembler } from "stream-json/core/assembler.js";
import { jsonParser } from "stream-json/core/parser.js";

const CHUNK_SIZE = 64 * 1024;
type JsonParser = ReturnType<typeof jsonParser>;
type JsonParserOutput = ReturnType<JsonParser>;

interface JsonParserAdapter {
	parse: (input: string) => JsonParserOutput;
	finish: () => JsonParserOutput;
}

// The parser checks stream-chain's end-of-input sentinel before appending text.
function acceptsEndOfInput(parse: JsonParser): parse is JsonParser & ((input: typeof none) => JsonParserOutput) {
	return isFlushable(parse);
}

function createJsonParserAdapter(options: Parameters<typeof jsonParser>[0]): JsonParserAdapter {
	const parse = jsonParser(options);
	// stream-chain's Flushable type omits the end-of-input sentinel handled by jsonParser.
	if (!acceptsEndOfInput(parse)) {
		throw new TypeError("Expected a flushable JSON parser");
	}
	return {
		parse: (input) => parse(input),
		finish: () => parse(none),
	};
}

/** Chunks share a read buffer and must be consumed before advancing the iterator. */
export function* readFileChunksSync(path: string): Generator<Buffer> {
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
		while (true) {
			const size = readSync(fd, buffer, 0, buffer.length, null);
			if (size === 0) {
				break;
			}
			yield buffer.subarray(0, size);
		}
	} finally {
		closeSync(fd);
	}
}

export function hashFileSync(path: string): string {
	const hash = createHash("sha256");
	for (const chunk of readFileChunksSync(path)) {
		hash.update(chunk);
	}
	return hash.digest("hex");
}

/** Parse a full JSON value without constructing a string for the whole document. */
export function readJsonFileSync(path: string, hash?: Hash): unknown {
	// Keep accepting files written by Pi, which does not cap their nesting or string size.
	const parser = createJsonParserAdapter({ streamValues: false, maxDepth: Infinity, maxPackedLength: Infinity });
	const assembler = new Assembler();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const state = { nonFiniteNumber: false };
	const consume = (tokens: JsonParserOutput) => {
		if (tokens === none) {
			return;
		}
		for (const token of getManyValues(tokens)) {
			if (token.name === "numberValue" && !Number.isFinite(Number(token.value))) {
				state.nonFiniteNumber = true;
			}
			// Detach parser slices without widening base64. UTF-16 preserves even unpaired surrogates.
			if (token.name === "stringValue" || token.name === "keyValue") {
				const encoding = /[^\u0000-\u007f]/u.test(token.value) ? "utf16le" : "latin1";
				token.value = Buffer.from(token.value, encoding).toString(encoding);
			}
			assembler.consume(token);
		}
	};
	for (const chunk of readFileChunksSync(path)) {
		hash?.update(chunk);
		consume(parser.parse(decoder.decode(chunk, { stream: true })));
	}
	consume(parser.parse(decoder.decode()));
	consume(parser.finish());
	// An overflowing value may have been discarded by a later duplicate key.
	if (state.nonFiniteNumber && !isJsonValue(assembler.current)) {
		throw new TypeError("Value contains a non-finite number and is not strict JSON");
	}
	return assembler.current;
}

function* jsonStringChunks(value: string): Generator<string> {
	yield '"';
	for (let start = 0; start < value.length; ) {
		let end = Math.min(start + CHUNK_SIZE, value.length);
		// Do not turn a surrogate pair across the chunk boundary into two escaped code units.
		if (
			end < value.length &&
			value.charCodeAt(end - 1) >= 0xd800 &&
			value.charCodeAt(end - 1) <= 0xdbff &&
			value.charCodeAt(end) >= 0xdc00 &&
			value.charCodeAt(end) <= 0xdfff
		) {
			end--;
		}
		yield JSON.stringify(value.slice(start, end)).slice(1, -1);
		start = end;
	}
	yield '"';
}

function stringifyScalar(value: unknown): string {
	const stringify: (input: unknown) => string | undefined = JSON.stringify;
	const text = stringify(value);
	if (text === undefined) {
		throw new TypeError("Expected a JSON value");
	}
	return text;
}

interface ArrayFrame {
	kind: "array";
	items: readonly unknown[];
	index: number;
}

interface ObjectFrame {
	kind: "object";
	object: object;
	keys: readonly string[];
	index: number;
}

type JsonFrame = ArrayFrame | ObjectFrame;

function openContainer(value: object): JsonFrame {
	if (Array.isArray(value)) {
		const items: readonly unknown[] = value;
		return { kind: "array", items, index: 0 };
	}
	return { kind: "object", object: value, keys: Object.keys(value), index: 0 };
}

/** Serialize an already validated JSON tree with JSON.stringify's ordering and escaping, in bounded chunks. */
export function* jsonChunks(value: unknown): Generator<string> {
	const stack: JsonFrame[] = [];
	let current = value;
	while (true) {
		if (typeof current === "string") {
			yield* jsonStringChunks(current);
		} else if (current !== null && typeof current === "object") {
			const frame = openContainer(current);
			yield frame.kind === "array" ? "[" : "{";
			stack.push(frame);
		} else {
			yield stringifyScalar(current);
		}
		while (true) {
			const frame = stack.at(-1);
			if (!frame) {
				return;
			}
			if (frame.kind === "array") {
				if (frame.index >= frame.items.length) {
					yield "]";
					stack.pop();
					continue;
				}
				if (frame.index > 0) {
					yield ",";
				}
				current = frame.items[frame.index];
				frame.index++;
				break;
			}
			if (frame.index >= frame.keys.length) {
				yield "}";
				stack.pop();
				continue;
			}
			const key = frame.keys[frame.index];
			if (frame.index > 0) {
				yield ",";
			}
			yield* jsonStringChunks(key);
			yield ":";
			current = Reflect.get(frame.object, key);
			frame.index++;
			break;
		}
	}
}
