import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const C23_WARNING_FLAGS: readonly string[] = [
	"-std=c23",
	"-Wall",
	"-Wextra",
	"-Werror",
	"-Wpedantic",
	"-Wswitch-enum",
	"-Wformat=2",
	"-Wmissing-prototypes",
	"-Wundef",
	"-Wconversion",
	"-Wsign-conversion",
	"-Wshadow",
];

// Dedicated compiler checks for translation units free of valid variable-bound array parameters.
export const C23_STACK_BAN_FLAGS: readonly string[] = ["-Werror=vla", "-Werror=alloca"];

export const C23_SYNTAX_MODES: readonly (readonly string[])[] = [
	[],
	["-O2", "-DNDEBUG"],
	["-DCOMPAT_C23_FORCE_FALLBACK"],
	["-DCOMPAT_C23_FORCE_FALLBACK", "-O2", "-DNDEBUG"],
];

export interface CompilerInvocation {
	readonly command: string;
	readonly prefixArgs: readonly string[];
	readonly cFlags: readonly string[];
}

export interface StandaloneHeaderSpec {
	readonly path: string;
	readonly probe?: string;
	readonly flagSets: readonly (readonly string[])[];
}

export interface CompatRuntimeProfile {
	readonly flags: readonly string[];
	readonly env?: NodeJS.ProcessEnv;
}

export const CLIPBOARD_HEADER_PROBE = [
	"static void clipboard_execute(clipboard_job* job) { (void)job; }",
	"int main(void) {",
	"    napi_async_execute_callback callback = execute_clipboard_work;",
	"    return callback == nullptr ? 1 : 0;",
	"}",
	"",
].join("\n");

export const CLIPBOARD_WORKER_HEADER_PROBE = [
	"static void read_clipboard(clipboard_request* request) { (void)request; }",
	"int main(void) {",
	"    napi_async_execute_callback callback = execute_clipboard_work;",
	"    return callback == nullptr ? 1 : 0;",
	"}",
	"",
].join("\n");

// Follow C translation order: join continued lines before skipping comments and quoted literals.
// Format widths for scanf conversions need separate review against the destination's capacity.
export function findBannedCallsInSource(source: string): string[] {
	const tokens = source
		.replaceAll(/\\\r?\n/g, "")
		.matchAll(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\w]+|[^\s]/g);
	const banned = /^(?:alloca|__builtin_alloca|strcpy|strcat|sprintf|vsprintf|gets)$/;
	const calls: string[] = [];
	let previous = "";
	for (const [token] of tokens) {
		if (token.startsWith("/*") || token.startsWith("//")) {
			continue;
		}
		if (token === "(" && banned.test(previous)) {
			calls.push(previous);
		}
		previous = token;
	}
	return calls;
}

export function assertNoBannedCalls(filePaths: readonly string[]): void {
	for (const file of filePaths) {
		assert.deepEqual(findBannedCallsInSource(readFileSync(file, "utf8")), [], file);
	}
}

export function checkStandaloneHeaders(compiler: CompilerInvocation, headers: readonly StandaloneHeaderSpec[]): void {
	for (const header of headers) {
		const probe = header.probe ?? "static_assert(1);\n";
		for (const extraFlags of header.flagSets) {
			execFileSync(
				compiler.command,
				[
					...compiler.prefixArgs,
					...compiler.cFlags,
					...C23_STACK_BAN_FLAGS,
					...extraFlags,
					"-x",
					"c",
					"-fsyntax-only",
					"-include",
					header.path,
					"-",
				],
				{ input: probe, encoding: "utf8" },
			);
		}
	}
}

export function checkNoVlaOrAlloca(
	compiler: CompilerInvocation,
	sources: readonly string[],
	extraSourceFlags: readonly string[] = [],
): void {
	for (const source of sources) {
		for (const mode of C23_SYNTAX_MODES) {
			execFileSync(compiler.command, [
				...compiler.prefixArgs,
				...compiler.cFlags,
				...extraSourceFlags,
				...C23_STACK_BAN_FLAGS,
				...mode,
				"-fsyntax-only",
				source,
			]);
		}
	}
}

export function runCompatC23RuntimeTests(
	compiler: CompilerInvocation,
	dir: string,
	profiles: readonly CompatRuntimeProfile[],
): void {
	const sourcePath = fileURLToPath(new URL("./fixtures/compat-c23-test.c", import.meta.url));
	const executable = join(dir, "compat-c23-test");
	assertNoBannedCalls([sourcePath]);
	for (const profile of profiles) {
		execFileSync(compiler.command, [
			...compiler.prefixArgs,
			...compiler.cFlags,
			...C23_STACK_BAN_FLAGS,
			...profile.flags,
			sourcePath,
			"-o",
			executable,
		]);
		execFileSync(executable, { env: profile.env ?? process.env });
	}
}
