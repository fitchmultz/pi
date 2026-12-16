/**
 * Drives one QuickJS VM through one script, independent of the transport that connects it to the
 * host. The worker thread, the in-thread launcher, and the remote server all run the VM through
 * this module, so the bridge between prelude and host exists once.
 *
 * Contract with the caller:
 * - `post` receives every message for the host, synchronously from inside VM callbacks. The
 *   caller must not re-enter the VM from `post` (no `deliver`, no `dispose`); a worker posts to
 *   another thread, and the in-thread launcher defers delivery to a microtask.
 * - `deliver` hands the VM a tool result and runs the script until it waits again. It must only be
 *   called while the VM is idle, which holds for any caller that never re-enters from `post`.
 * - `shouldInterrupt` is polled by QuickJS while the script runs, and here between batches of
 *   promise jobs. Returning true throws an uncatchable error in the script; the VM then reports
 *   `crash` or a failed `done`. The job batches matter for a script such as `while (true) await
 *   null`: every iteration is a separate job that executes only a few opcodes, so QuickJS's own
 *   polling, which counts opcodes, would let it run for a long time between polls.
 * - The VM never decides on its own when it is finished: after `done` or `crash` it stays alive
 *   until the caller disposes it (or terminates the worker that hosts it).
 *
 * Failures after the VM exists are reported as a `crash` message; `startVm` only rejects when the
 * VM cannot be created at all.
 *
 * Deterministic mode (`data.deterministic`, used by `CodemodeSandboxBase.start()`): a script must make the same
 * calls with the same arguments every time it runs with the same results, so a host can replay it after a restart.
 * The VM is otherwise deterministic, because it only runs when the host delivers something and has no timers.
 * What remains is fixed here:
 * - Time: every WASI clock reads virtual time, `startedAt` and then the `now` of the result being processed, never going backwards.
 *   While the context is created, the realtime clock reads a value derived from the seed instead, because QuickJS
 *   seeds `Math.random()` from the first clock read, and which read comes first is the engine's business.
 * - Randomness: `random_get` draws from a PRNG over the seed.
 * - Timezone: UTC, not the host's.
 * - Garbage collection: `WeakRef` and `FinalizationRegistry` are not available; collection timing is not.
 * - Delivery order: results carry a `seq` and are applied strictly in that order, buffering early ones, because a
 *   transport (RPC replies) may deliver them in another order than the host sent them.
 * The VM reports `started` with its fingerprint before the script runs, and `idle` with the number of calls issued
 * after each drain, so the host can check a replay step by step.
 */
import { Intrinsics, JSException, type JSValueHandle, MAX_STACK_SIZE, QuickJS } from "quickjs-wasi";
import type { CodemodeWasmModule } from "../wasm.ts";
import {
	LOCKDOWN_SOURCE,
	MAX_OUTPUT_CHARS,
	MAX_OUTPUT_IMAGE_CHARS,
	MAX_OUTPUT_IMAGES,
	MAX_OUTPUT_ITEMS,
	PRELUDE_POST_LOCKDOWN_SOURCE,
	PRELUDE_SOURCE,
} from "./prelude-source.ts";
import type { HostToWorkerMessage, VmStartData, WorkerToHostMessage } from "./protocol.ts";

export interface VmSession {
	deliver(message: HostToWorkerMessage): void;
	/** Releases the VM's wasm instance. The session must not be used afterwards. */
	dispose(): void;
}

interface VmOptions {
	wasm: CodemodeWasmModule;
	/**
	 * QuickJS's guard on its own stack, which turns deep recursion into a catchable `RangeError`.
	 * The wasm frames also use the host thread's native stack, so the guard must trip before that
	 * stack runs out: a host overflow fails the whole execution instead. Default: `MAX_STACK_SIZE`
	 * (512 KiB), which fits the 4 MB stack of a Node worker thread but not a 1 MB main thread.
	 */
	maxStackSize?: number;
	shouldInterrupt(): boolean;
}

export interface PrepareVmOptions extends VmOptions {
	memoryLimitBytes?: number;
}

export interface PreparedVm {
	start(data: VmStartData, post: (message: WorkerToHostMessage) => void): VmSession;
	dispose(): void;
}

export interface StartVmOptions extends VmOptions {
	data: VmStartData;
	/** Interrupt polls this VM may use, if the launcher counts them; part of the fingerprint. */
	interruptBudget?: number;
	post(message: WorkerToHostMessage): void;
}

/**
 * Bumped whenever this module or the prelude changes what a deterministic script observes, beyond what the
 * fingerprint's other parts (engine versions, prelude hash, limits) already capture.
 */
const DETERMINISTIC_VERSION = 1;

/** FNV-1a over UTF-16 code units, as 8 hex digits: identifies the prelude in the fingerprint. */
function fnv1a(text: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

const PRELUDE_HASH = fnv1a(PRELUDE_SOURCE);

/** mulberry32: a small, fast PRNG; one 32-bit draw per call. */
function prng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
		return (value ^ (value >>> 14)) >>> 0;
	};
}

/** The deterministic VM's clock: seed-derived while the context is created, then virtual time. */
interface VirtualClock {
	creating: boolean;
	startedAt: number;
	now: number;
	seed: number;
}

/** WASI clock and random functions for deterministic mode, on top of {@link discardOutput}. */
function deterministicWasi(clock: VirtualClock) {
	const random = prng(clock.seed ^ 0x9e3779b9);
	return (memory: { readonly buffer: ArrayBufferLike }) => ({
		...discardOutput(memory),
		clock_time_get(clockId: number, _precision: bigint, resultPtr: number): number {
			let nanoseconds: bigint;
			// QuickJS seeds Math.random() from this reading in microseconds and turns 0 into 1, so seed s reads s + 1.
			if (clock.creating) nanoseconds = clockId === 0 ? BigInt(clock.seed + 1) * 1000n : 0n;
			else if (clockId === 0) nanoseconds = BigInt(Math.round(clock.now)) * 1_000_000n;
			else nanoseconds = BigInt(Math.round(clock.now - clock.startedAt)) * 1_000_000n;
			new DataView(memory.buffer).setBigUint64(resultPtr, nanoseconds, true);
			return 0;
		},
		random_get(bufPtr: number, bufLen: number): number {
			const bytes = new Uint8Array(memory.buffer, bufPtr, bufLen);
			for (let index = 0; index < bufLen; index += 4) {
				const value = random();
				for (let byte = 0; byte < 4 && index + byte < bufLen; byte++) bytes[index + byte] = value >>> (byte * 8);
			}
			return 0;
		},
	});
}

/**
 * QuickJS writes engine diagnostics to fd 1 and 2, which the default shim
 * forwards to the host's stdout and stderr. That output belongs to the host
 * application (for example a TUI), so it is discarded. Reporting every byte as
 * written keeps libc from retrying.
 */
function discardOutput(memory: { readonly buffer: ArrayBufferLike }) {
	return {
		fd_write(_fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
			const view = new DataView(memory.buffer);
			let written = 0;
			for (let i = 0; i < iovsLen; i++) {
				written += view.getUint32(iovsPtr + i * 8 + 4, true);
			}
			view.setUint32(nwrittenPtr, written, true);
			return 0;
		},
	};
}

/** Wall time seeds QuickJS at creation, but performance.now() starts only when the worker is claimed. */
function rebasedClockWasi(clock: { active: boolean; handoffOriginNs: bigint; handoffHrNs: bigint }) {
	return (memory: { readonly buffer: ArrayBufferLike }) => ({
		...discardOutput(memory),
		clock_time_get(clockId: number, _precision: bigint, resultPtr: number): number {
			let ns: bigint;
			if (clockId === 0) ns = BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n);
			else ns = clock.active ? clock.handoffOriginNs + (process.hrtime.bigint() - clock.handoffHrNs) : 0n;
			new DataView(memory.buffer).setBigUint64(resultPtr, ns, true);
			return 0;
		},
	});
}

const SCRIPT_PREFIX = "(async () => {";
const EXCERPT_LENGTH = 120;

function adjustColumn(text: string): string {
	return text.replace(/codemode\.js:1:(\d+)/g, (location, digits: string) => {
		const column = Number(digits);
		return column > SCRIPT_PREFIX.length ? `codemode.js:1:${column - SCRIPT_PREFIX.length}` : location;
	});
}

function formatSourceExcerpt(line: string, index: number): string {
	const start = Math.max(0, Math.min(index - EXCERPT_LENGTH / 2, line.length - EXCERPT_LENGTH));
	const end = start + EXCERPT_LENGTH;
	const prefix = start > 0 ? "…" : "";
	const suffix = end < line.length ? "…" : "";
	let sliceStart = start + prefix.length;
	let sliceEnd = Math.min(end, line.length) - suffix.length;
	const first = line.charCodeAt(sliceStart);
	const last = line.charCodeAt(sliceEnd - 1);
	if (first >= 0xdc00 && first <= 0xdfff) sliceStart++;
	if (last >= 0xd800 && last <= 0xdbff) sliceEnd--;
	const excerpt = prefix + line.slice(sliceStart, sliceEnd) + suffix;
	const indent = excerpt.slice(0, prefix.length + index - sliceStart).replace(/[^\t]/gu, " ");
	return `\n${excerpt}\n${indent}^`;
}

function sourceExcerpt(code: string, location: string): string {
	const match = /codemode\.js:(\d+):(\d+)/.exec(location);
	if (!match) return "";
	const lineNumber = Number(match[1]);
	const line = code.split(/\r\n|[\r\n\u2028\u2029]/, lineNumber)[lineNumber - 1];
	if (line === undefined) return "";
	// QuickJS counts UTF-8 bytes, not JavaScript string indices.
	const bytes = new TextEncoder().encode(line);
	const offset = Number(match[2]) - 1;
	if (offset < 0 || offset > bytes.length) return "";
	const index = new TextDecoder().decode(bytes.subarray(0, offset)).length;
	return formatSourceExcerpt(line, index);
}

const REGEX_PRECEDING_KEYWORDS = new Set([
	"return",
	"case",
	"throw",
	"else",
	"do",
	"in",
	"instanceof",
	"typeof",
	"void",
	"delete",
	"new",
	"await",
	"yield",
	"of",
]);
const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

function isLineTerminator(code: string, index: number): boolean {
	const ch = code.charCodeAt(index);
	return ch === 0x0a || ch === 0x0d || ch === 0x2028 || ch === 0x2029;
}

function hasDoubleEscapedParen(pattern: string): boolean {
	let inClass = false;
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === "\\") {
			if (!inClass && pattern[i + 1] === "\\" && (pattern[i + 2] === "(" || pattern[i + 2] === ")")) {
				return true;
			}
			i++;
			continue;
		}
		if (ch === "[") inClass = true;
		else if (ch === "]") inClass = false;
	}
	return false;
}

/**
 * QuickJS's regex compiler throws `SyntaxError` without a file/line/column frame.
 * Scan regex literals only on that cold error path to recover exact `line:col`, caret excerpt, and hints.
 */
function locateRegexSyntaxError(code: string):
	| {
			line: number;
			column: number;
			index: number;
			lineText: string;
			doubleEscapedParen: boolean;
	  }
	| undefined {
	let line = 1;
	let lineStart = 0;
	let regexAllowed = true;
	let prevKeyword = "";
	const parenStack: boolean[] = [];
	const braceStack: Array<"block" | "template"> = [];

	const advanceLine = (index: number): number => {
		const next = code[index] === "\r" && code[index + 1] === "\n" ? index + 2 : index + 1;
		line++;
		lineStart = next;
		return next;
	};

	const scanTemplate = (start: number): number => {
		let i = start;
		while (i < code.length) {
			const ch = code[i];
			if (ch === "\\") {
				i++;
				if (i < code.length) i = isLineTerminator(code, i) ? advanceLine(i) : i + 1;
				continue;
			}
			if (ch === "`") {
				regexAllowed = false;
				prevKeyword = "";
				return i + 1;
			}
			if (ch === "$" && code[i + 1] === "{") {
				braceStack.push("template");
				regexAllowed = true;
				prevKeyword = "";
				return i + 2;
			}
			i = isLineTerminator(code, i) ? advanceLine(i) : i + 1;
		}
		return i;
	};

	let i = 0;
	while (i < code.length) {
		const ch = code[i];
		if (isLineTerminator(code, i)) {
			i = advanceLine(i);
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\v" || ch === "\f" || ch === "\u00a0" || ch === "\ufeff") {
			i++;
			continue;
		}
		// Single-line comment.
		if (ch === "/" && code[i + 1] === "/") {
			i += 2;
			while (i < code.length && !isLineTerminator(code, i)) i++;
			continue;
		}
		// Block comment.
		if (ch === "/" && code[i + 1] === "*") {
			i += 2;
			while (i < code.length) {
				if (code[i] === "*" && code[i + 1] === "/") {
					i += 2;
					break;
				}
				i = isLineTerminator(code, i) ? advanceLine(i) : i + 1;
			}
			continue;
		}
		// String literal.
		if (ch === "'" || ch === '"') {
			const quote = ch;
			i++;
			while (i < code.length) {
				if (code[i] === "\\") {
					i++;
					if (i < code.length) i = isLineTerminator(code, i) ? advanceLine(i) : i + 1;
					continue;
				}
				if (code[i] === quote) {
					i++;
					break;
				}
				if (isLineTerminator(code, i)) {
					i = advanceLine(i);
					break;
				}
				i++;
			}
			regexAllowed = false;
			prevKeyword = "";
			continue;
		}
		// Template literal.
		if (ch === "`") {
			i = scanTemplate(i + 1);
			continue;
		}
		// Candidate regex literal.
		if (ch === "/" && regexAllowed) {
			let j = i + 1;
			let inClass = false;
			let closed = false;
			while (j < code.length && !isLineTerminator(code, j)) {
				const c = code[j];
				if (c === "\\") {
					j += 2;
					continue;
				}
				if (c === "[") inClass = true;
				else if (c === "]") inClass = false;
				else if (c === "/" && !inClass) {
					closed = true;
					break;
				}
				j++;
			}
			if (closed) {
				const pattern = code.slice(i + 1, j);
				let flagsEnd = j + 1;
				while (flagsEnd < code.length && /[A-Za-z0-9_$]/.test(code[flagsEnd])) flagsEnd++;
				const flags = code.slice(j + 1, flagsEnd);
				try {
					new RegExp(pattern, flags);
				} catch {
					let lineEnd = i;
					while (lineEnd < code.length && !isLineTerminator(code, lineEnd)) lineEnd++;
					const index = i - lineStart;
					return {
						line,
						column: index + 1,
						index,
						lineText: code.slice(lineStart, lineEnd),
						doubleEscapedParen: hasDoubleEscapedParen(pattern),
					};
				}
				i = flagsEnd;
				regexAllowed = false;
				prevKeyword = "";
				continue;
			}
		}
		// Identifier or keyword.
		if (/[A-Za-z_$]/.test(ch) || ch.charCodeAt(0) >= 0x80) {
			const start = i;
			i++;
			while (i < code.length && (/[A-Za-z0-9_$]/.test(code[i]) || code.charCodeAt(i) >= 0x80)) i++;
			const word = code.slice(start, i);
			regexAllowed = REGEX_PRECEDING_KEYWORDS.has(word);
			prevKeyword = word;
			continue;
		}
		// Number literal.
		if (ch >= "0" && ch <= "9") {
			i++;
			while (i < code.length && /[A-Za-z0-9_.]/.test(code[i])) i++;
			regexAllowed = false;
			prevKeyword = "";
			continue;
		}
		// Braces, parens, brackets, and operators.
		if (ch === "(") {
			parenStack.push(CONTROL_PAREN_KEYWORDS.has(prevKeyword));
			regexAllowed = true;
		} else if (ch === ")") {
			regexAllowed = parenStack.pop() === true;
		} else if (ch === "{") {
			braceStack.push("block");
			regexAllowed = true;
		} else if (ch === "}") {
			if (braceStack.pop() === "template") {
				i = scanTemplate(i + 1);
				continue;
			}
			regexAllowed = true;
		} else if (ch === "]") {
			regexAllowed = false;
		} else if ((ch === "+" && code[i + 1] === "+") || (ch === "-" && code[i + 1] === "-")) {
			i += 2;
			regexAllowed = false;
			prevKeyword = "";
			continue;
		} else {
			regexAllowed = ch !== ".";
		}
		prevKeyword = "";
		i++;
	}
	return undefined;
}

function describeException(error: JSException, code?: string): string {
	const { name } = error;
	let message = error.message;
	let frames = error.stack?.trimEnd();
	if (code !== undefined) {
		message = adjustColumn(message);
		frames = frames && adjustColumn(frames);
	}
	const head = message ? `${name}: ${message}` : name;
	let stack = frames ? `${head}\n${frames}` : head;
	if (code !== undefined) {
		const excerpt = sourceExcerpt(code, frames ? `${frames}\n${message}` : message);
		if (excerpt) {
			stack += excerpt;
		} else if (name === "SyntaxError") {
			const located = locateRegexSyntaxError(code);
			if (located) {
				const location = `    at codemode.js:${located.line}:${located.column}`;
				stack = frames ? `${stack}\n${location}` : `${head}\n${location}`;
				stack += formatSourceExcerpt(located.lineText, located.index);
				if (located.doubleEscapedParen) {
					stack += `\n${String.raw`Hint: regex literal contains double-escaped \\( or \\); inside /.../ literals, use \( or \) instead.`}`;
				}
			}
		}
	}
	return JSON.stringify({ name, message, stack });
}

/** Promise jobs run between two `shouldInterrupt` polls while draining the job queue. */
const JOBS_PER_POLL = 50;

function crashMessage(error: unknown): WorkerToHostMessage {
	return { type: "crash", message: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
}

// Base64 signatures of the formats providers accept inline (excluding JPEG-LS).
const IMAGE_SIGNATURES = [
	["image/png", /^iVBORw0KGg/],
	["image/jpeg", /^[/]9j[/](?!9)/],
	["image/gif", /^R0lGOD[dl]h/],
	["image/webp", /^UklG.{8}RUJQ/],
] as const;

// Performance is installed after the other intrinsics, so apply its part of lockdown at handoff.
const LOCKDOWN_PERFORMANCE = `"use strict";
	Object.defineProperty(globalThis, "performance", { writable: false, configurable: false });
	Object.freeze(performance.now);
	Object.freeze(performance);`;

/** Prepare a single-use worker VM without exposing any script-specific data. */
export async function prepareVm(options: PrepareVmOptions): Promise<PreparedVm> {
	const clock = { active: false, handoffOriginNs: 0n, handoffHrNs: 0n };
	const vm = await QuickJS.create({
		wasm: options.wasm,
		memoryLimit: options.memoryLimitBytes,
		maxStackSize: options.maxStackSize ?? MAX_STACK_SIZE,
		interruptHandler: options.shouldInterrupt,
		wasi: rebasedClockWasi(clock),
		intrinsics: Intrinsics.ALL & ~Intrinsics.PERFORMANCE,
	});
	try {
		// Compile before lockdown creates temporary objects, then reclaim those before running on a tight heap.
		const preludeFn = vm.evalCode(PRELUDE_POST_LOCKDOWN_SOURCE, "codemode-prelude.js");
		vm.evalCode(LOCKDOWN_SOURCE, "codemode-prelude.js").dispose();
		vm.runGC();
		return {
			start(data, post) {
				if (clock.active) throw new Error("Prepared VM already started");
				clock.handoffHrNs = process.hrtime.bigint();
				clock.handoffOriginNs = BigInt(Date.now()) * 1_000_000n;
				clock.active = true;
				// QuickJS records timeOrigin at installation. The pinned wasm exports this native
				// initializer, but quickjs-wasi's TypeScript declarations omit it.
				const ex = vm._getExports() as ReturnType<QuickJS["_getExports"]> & {
					JS_AddPerformance(context: number): void;
				};
				ex.JS_AddPerformance(ex.qjs_get_context_ptr());
				vm.evalCode(LOCKDOWN_PERFORMANCE, "codemode-prelude.js").dispose();
				return runVm(vm, { ...options, data, post }, undefined, preludeFn);
			},
			dispose: () => vm.dispose(),
		};
	} catch (error) {
		vm.dispose();
		throw error;
	}
}

export async function startVm(options: StartVmOptions): Promise<VmSession> {
	const { data } = options;
	const maxStackSize = options.maxStackSize ?? MAX_STACK_SIZE;
	const deterministic = data.deterministic;
	const clock: VirtualClock | undefined = deterministic && {
		creating: true,
		startedAt: deterministic.startedAt,
		now: deterministic.startedAt,
		seed: deterministic.seed >>> 0,
	};
	const vm = await QuickJS.create({
		wasm: options.wasm,
		memoryLimit: data.memoryLimitBytes,
		// Without a guard, deep recursion overflows the wasm stack and traps instead of throwing a
		// catchable RangeError.
		maxStackSize,
		interruptHandler: options.shouldInterrupt,
		wasi: clock ? deterministicWasi(clock) : discardOutput,
		...(clock ? { timezoneOffset: 0, intrinsics: Intrinsics.ALL & ~Intrinsics.WEAK_REF } : {}),
	});
	if (clock) clock.creating = false;
	return runVm(vm, options, clock);
}

function runVm(vm: QuickJS, options: StartVmOptions, clock?: VirtualClock, preludeFn?: JSValueHandle): VmSession {
	const { data, post } = options;
	let disposed = false;
	/** Calls the script has issued, tools and globals; reported with every `idle`. */
	let issued = 0;
	/** Deterministic mode: the next result to apply, and results that arrived before it. */
	let nextSeq = 1;
	/** The result being processed, 0 during the script's first run; reported with `done`. */
	let current = 0;
	const early = new Map<number, HostToWorkerMessage>();
	const apply = (message: HostToWorkerMessage): void => {
		vm.withScope(() => {
			vm.callFunction(
				settle,
				api,
				vm.newNumber(message.id),
				message.ok ? vm.true : vm.false,
				message.payload === undefined ? vm.undefined : vm.newString(message.payload),
				message.properties === undefined ? vm.undefined : vm.newString(message.properties),
				message.display === undefined ? vm.undefined : vm.newString(message.display),
			);
		});
		drain();
	};
	const session: VmSession = {
		deliver(message) {
			if (disposed) return;
			try {
				if (!clock) {
					apply(message);
					return;
				}
				const { seq } = message;
				if (seq === undefined || !Number.isInteger(seq) || seq < nextSeq || early.has(seq)) {
					throw new Error(`Result ${message.id} has sequence number ${seq}, expected ${nextSeq} or later, once`);
				}
				early.set(seq, message);
				for (let next = early.get(nextSeq); next !== undefined; next = early.get(nextSeq)) {
					early.delete(nextSeq);
					// Never backwards: a resumed host's clock may be behind the one that started the run.
					if (next.now !== undefined && Number.isFinite(next.now)) clock.now = Math.max(clock.now, next.now);
					current = nextSeq;
					apply(next);
					post({ type: "idle", seq: nextSeq, issued });
					nextSeq++;
				}
			} catch (error) {
				post(crashMessage(error));
			}
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			vm.dispose();
		},
	};

	let api: JSValueHandle;
	let settle: JSValueHandle;
	let stalled: JSValueHandle;
	// `executePendingJobs()` runs the queue to empty without a chance to interrupt, so jobs run one at a
	// time through the (internal, but public) exports; quickjs-wasi is pinned to an exact version.
	const exports = vm._getExports();
	/** Run queued jobs, then fail a script that waits on nothing that can ever resume it. */
	const drain = () => {
		let jobs = 0;
		while (exports.qjs_is_job_pending()) {
			// A job only fails for uncatchable errors, such as an interrupt.
			if (exports.qjs_execute_pending_job() < 0) throw new Error("Promise job failed");
			if (++jobs % JOBS_PER_POLL === 0 && options.shouldInterrupt()) throw new Error("Execution interrupted");
		}
		vm.callFunction(stalled, api).dispose();
	};

	try {
		// Validate in the worker's native engine when extracting the string. QuickJS's wasm regexes
		// otherwise dominate multi-megabyte images. Count only normalized base64 against the shared budget.
		const invalidBase64 = vm.newString(
			"invalid image output. The image data is not valid base64 (truncated or corrupted?)",
		);
		const invalidImage = vm.newString("invalid image output. The image data is not a PNG, JPEG, GIF, or WebP image");
		let outputChars = 0;
		let outputItems = 0;
		let outputImageChars = 0;
		let outputImages = 0;
		const output = (kind: string, value: JSValueHandle, length: number, mime?: JSValueHandle): JSValueHandle => {
			if (kind === "image") {
				if (outputImages + 1 > MAX_OUTPUT_IMAGES) return vm.null;
				const raw = value.toString();
				// quickjs-wasi returns "<null>" when UTF-8 extraction fails. A literal "<null>" has no exception.
				if (raw === "<null>") {
					const exception = vm.getException();
					if (exception.isError) throw new JSException(exception);
					exception.dispose();
				}
				const data = raw.replace(/\s+/g, "");
				if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return invalidBase64;
				// Providers reject the whole request on a MIME mismatch. Ignore the declared type.
				const head = data.slice(0, 16);
				const signature = IMAGE_SIGNATURES.find(([, pattern]) => pattern.test(head));
				if (!signature) return invalidImage;
				outputImageChars += data.length;
				outputImages++;
				if (outputImageChars > MAX_OUTPUT_IMAGE_CHARS) return vm.null;
				post({ type: "output", item: { type: "image", data, mimeType: signature[0] } });
				return vm.true;
			}
			if (kind === "imageField" && mime) {
				outputImageChars += length;
				outputImages++;
				if (outputImageChars > MAX_OUTPUT_IMAGE_CHARS || outputImages > MAX_OUTPUT_IMAGES) return vm.null;
				// This is not an image attachment until the host decodes these exact bytes.
				post({ type: "output", item: { type: "imageField", data: value.toString(), mimeType: mime.toString() } });
				return vm.true;
			}
			// Check text length before copying an oversized string out of the VM.
			outputChars += length;
			outputItems++;
			if (outputChars > MAX_OUTPUT_CHARS || outputItems > MAX_OUTPUT_ITEMS) return vm.false;
			const text = value.toString();
			post({
				type: "output",
				item: kind === "console" ? { type: "text", text, console: true } : { type: "text", text },
			});
			return vm.true;
		};

		// Called from the prelude with primitives only.
		const bridge = vm.newFunction("bridge", (kind, a, b, c, d) => {
			switch (kind.toString()) {
				case "call":
				case "global":
					issued++;
					post({
						type: "call",
						id: a.toNumber(),
						target: kind.toString() === "call" ? "tool" : "global",
						name: b.toString(),
						args: c === undefined || c.isUndefined ? undefined : c.toString(),
					});
					break;
				case "output":
					return output(a.toString(), b, c.toNumber(), d);
				case "done": {
					// The host stops the VM on `done`, so the `idle` of this drain never arrives: report its numbers here.
					const during = clock ? { during: { seq: current, issued } } : {};
					if (a.toBoolean()) {
						post({
							type: "done",
							ok: true,
							value: b === undefined || b.isUndefined ? undefined : b.toString(),
							writes: c.toString(),
							...during,
						});
					} else {
						post({ type: "done", ok: false, error: b.toString(), ...during });
					}
					break;
				}
			}
			return vm.undefined;
		});

		// These handles live as long as the VM, which the caller disposes as a whole.
		api = vm.withScope((scope) =>
			scope.escape(
				vm.callFunction(
					preludeFn ?? vm.evalCode(PRELUDE_SOURCE, "codemode-prelude.js"),
					vm.undefined,
					bridge,
					vm.newString(JSON.stringify(data.tools)),
					vm.newString(JSON.stringify(data.globals)),
					vm.newString(JSON.stringify(data.store)),
					vm.newString(JSON.stringify(data.pendingNamespaces)),
					vm.newString(JSON.stringify(data.nonCallable ?? [])),
					data.prepareImageFields ? vm.true : vm.false,
				),
			),
		);
		preludeFn?.dispose();
		settle = api.getProp("settle");
		const run = api.getProp("run");
		stalled = api.getProp("stalled");
		if (clock) {
			const versions = vm.versions;
			const maxStackSize = options.maxStackSize ?? MAX_STACK_SIZE;
			const budget = options.interruptBudget ?? "none";
			post({
				type: "started",
				fingerprint: `quickjs-wasi ${versions["quickjs-wasi"]}, quickjs ${versions.quickjs}, prelude ${PRELUDE_HASH}, deterministic ${DETERMINISTIC_VERSION}, stack ${maxStackSize}, heap ${data.memoryLimitBytes ?? "none"}, budget ${budget}`,
			});
		}

		// The prefix shares the first line with the script so reported line numbers
		// match the script as written.
		let fn: JSValueHandle;
		try {
			fn = vm.evalCode(`${SCRIPT_PREFIX}${data.code}\n})`, "codemode.js");
		} catch (error) {
			if (!(error instanceof JSException)) throw error;
			// Replays retain their original diagnostics as well as the original prelude.
			post({ type: "done", ok: false, error: describeException(error, clock ? undefined : data.code) });
			return session;
		}
		vm.callFunction(run, api, fn).dispose();
		fn.dispose();
		drain();
		if (clock) post({ type: "idle", seq: 0, issued });
	} catch (error) {
		post(crashMessage(error));
	}
	return session;
}
