// Controlled filesystem and esbuild timing for plugin component tests.

import { EventEmitter } from "node:events";
import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { afterEachTest } from "../../../../../vitest.support-hooks.ts";
import type * as Build from "../../../src/node/plugins/build.ts";

/**
 * The next read of a file held after its bytes arrived until `resume` resolves (`reached` says it got there): a save
 * or a discovery made during a build, between its read of a file and its end (`holdRead`); `counts` counts the reads
 * of each path, `opens` the opens (the watcher's content reads).
 */
export const reads = {
	path: "",
	reached: Promise.withResolvers<undefined>(),
	resume: Promise.withResolvers<undefined>(),
	counts: new Map<string, number>(),
	opens: new Map<string, number>(),
};

const touched: string[] = [];
const calls: string[] = [];

/**
 * `deaf` makes `fs.watch` deliver nothing (every event lost: only an apply's sweep sees changes), `exhausted` makes it
 * throw for want of watches (ENOSPC: watching stops, sweeps still see everything); an lstat, stat or
 * open of a path in `gates` waits until the test releases it (`statGate`); `touched` lists the paths every stat, lstat,
 * realpath, readdir, open and readFile named, `calls` each such call as `"<call> <path>"`; a call in `unavailable`
 * (`"<call> <path>"`, `"readFile /x/package.json"`) finds no descriptor (EMFILE).
 */
export const io = {
	deaf: false,
	exhausted: false,
	gates: new Map<
		string,
		{ readonly entered: () => void; readonly wait: Promise<void>; readonly release: () => void }
	>(),
	touched,
	calls,
	unavailable: new Set<string>(),
};

/** Wraps the real filesystem for the timing tests. */
export function mockFs(actual: typeof Fs): Omit<typeof Fs, "watch"> & {
	watch: (
		...args: Parameters<typeof Fs.watch>
	) => ReturnType<typeof Fs.watch> | (EventEmitter & { close: () => void });
} {
	return {
		...actual,
		watch: (...args: Parameters<typeof Fs.watch>) => {
			// The test runner's FSEvents probes must still hear their own writes.
			if (basename(String(args[0])).startsWith("chord-probe-")) {
				return actual.watch(...args);
			}
			if (io.exhausted) {
				throw Object.assign(new Error("test: no watches left"), { code: "ENOSPC" });
			}
			return io.deaf ? Object.assign(new EventEmitter(), { close() {} }) : actual.watch(...args);
		},
	};
}

/** Wraps the real filesystem for the timing tests. */
export function mockFileReads(original: typeof FsPromises): Omit<
	typeof FsPromises,
	"open" | "readFile" | "readdir" | "stat" | "lstat" | "realpath"
> & {
	open: (...args: Parameters<typeof FsPromises.open>) => ReturnType<typeof FsPromises.open>;
	readFile: (...args: Parameters<typeof FsPromises.readFile>) => ReturnType<typeof FsPromises.readFile>;
	readdir: (...args: Parameters<typeof FsPromises.readdir>) => ReturnType<typeof FsPromises.readdir>;
	stat: (path: string, ...rest: [Parameters<typeof FsPromises.stat>[1]?]) => ReturnType<typeof FsPromises.stat>;
	lstat: (path: string, ...rest: [Parameters<typeof FsPromises.lstat>[1]?]) => ReturnType<typeof FsPromises.lstat>;
	realpath: (...args: Parameters<typeof FsPromises.realpath>) => ReturnType<typeof FsPromises.realpath>;
} {
	const looked = async (path: string, call: string) => {
		io.touched.push(path);
		io.calls.push(`${call} ${path}`);
		if (io.unavailable.has(`${call} ${path}`)) {
			throw Object.assign(new Error(`EMFILE: ${path}`), { code: "EMFILE" });
		}
		const gate = io.gates.get(path);
		if (gate === undefined) {
			return;
		}
		gate.entered();
		await gate.wait;
	};
	return {
		...original,
		stat: async (path: string, ...rest: [Parameters<typeof original.stat>[1]?]) => {
			await looked(path, "stat");
			return original.stat(path, ...rest);
		},
		lstat: async (path: string, ...rest: [Parameters<typeof original.lstat>[1]?]) => {
			await looked(path, "lstat");
			return original.lstat(path, ...rest);
		},
		open: async (...args: Parameters<typeof FsPromises.open>) => {
			reads.opens.set(String(args[0]), (reads.opens.get(String(args[0])) ?? 0) + 1);
			await looked(String(args[0]), "open");
			return original.open(...args);
		},
		readdir: async (...args: Parameters<typeof FsPromises.readdir>) => {
			await looked(String(args[0]), "readdir");
			return original.readdir(...args);
		},
		realpath: async (...args: Parameters<typeof FsPromises.realpath>) => {
			await looked(String(args[0]), "realpath");
			return original.realpath(...args);
		},
		readFile: async (...args: Parameters<typeof FsPromises.readFile>) => {
			const [input] = args;
			const path = pathOf(input);
			if (path !== undefined) {
				await looked(path, "readFile");
			}
			const bytes = await original.readFile(...args);
			if (path !== undefined) {
				reads.counts.set(path, (reads.counts.get(path) ?? 0) + 1);
			}
			if (args[0] === reads.path) {
				reads.path = "";
				reads.reached.resolve(undefined);
				await reads.resume.promise;
			}
			return bytes;
		},
	};
}

function pathOf(input: Parameters<typeof FsPromises.readFile>[0]): string | undefined {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return fileURLToPath(input);
	}
	return Buffer.isBuffer(input) ? input.toString() : undefined;
}

/** Holds the stats of `path` (a sweep's look) until `release`; `entered` resolves once one is held. */
export function statGate(path: string): { readonly entered: Promise<void>; readonly release: () => void } {
	const entered = Promise.withResolvers<undefined>();
	const released = Promise.withResolvers<undefined>();
	io.gates.set(path, {
		entered: () => {
			entered.resolve(undefined);
		},
		wait: released.promise,
		release: () => {
			released.resolve(undefined);
		},
	});
	return {
		entered: entered.promise,
		release: () => {
			io.gates.delete(path);
			released.resolve(undefined);
		},
	};
}

/** Runs `test` with `fs.watch` delivering nothing. */
export async function deaf(test: () => Promise<void>): Promise<void> {
	io.deaf = true;
	try {
		await test();
	} finally {
		io.deaf = false;
	}
}

/** Holds the next read of `path` (a real path) until `reads.resume` resolves. */
export function holdRead(path: string): void {
	reads.path = path;
	reads.reached = Promise.withResolvers<undefined>();
	reads.resume = Promise.withResolvers<undefined>();
}

/** How many facets were built in this file, by anyone; `fail` makes the next build reject (esbuild's service lost). */
export const builds = { count: 0, fail: false };

/** Wraps the real facet builder for the timing tests. */
export function mockBuild(original: typeof Build): typeof Build {
	return {
		...original,
		buildFacet: (...args: Parameters<typeof Build.buildFacet>) => {
			builds.count++;
			if (builds.fail) {
				builds.fail = false;
				return Promise.reject(new Error("the build service is gone"));
			}
			return original.buildFacet(...args);
		},
	};
}

// Each isolated suite imports these mocks before the component; each case starts without counts or gates.
afterEachTest(() => {
	for (const gate of io.gates.values()) {
		gate.release();
	}
	io.gates.clear();
	io.deaf = false;
	io.exhausted = false;
	io.unavailable.clear();
	io.touched.length = 0;
	io.calls.length = 0;
	reads.resume.resolve(undefined);
	reads.path = "";
	reads.counts.clear();
	reads.opens.clear();
	builds.count = 0;
	builds.fail = false;
});
