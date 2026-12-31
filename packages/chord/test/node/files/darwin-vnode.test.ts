// Live Darwin vnode flags, registration races, descriptor ownership, and Worker teardown.
import { AsyncLocalStorage, createHook } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	ftruncateSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { waitFor } from "../../wait-for.ts";

type NativeWatch = {
	close: () => void;
	dev: bigint;
	ino: bigint;
};
type Watch = (
	path: string,
	changes: boolean,
	notify: (identity: boolean, error?: NodeJS.ErrnoException) => void,
) => NativeWatch;

const addon =
	process.env.CHORD_DARWIN_WATCH_ADDON ??
	fileURLToPath(new URL("../../../native/darwin/watch-arm64.node", import.meta.url));
let watch: Watch;

function temporaryRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "chord-vnode-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function observe(path: string, changes: boolean) {
	const events: Array<[boolean, NodeJS.ErrnoException | undefined]> = [];
	const handle = watch(path, changes, (identity, error) => events.push([identity, error]));
	onTestFinished(handle.close);
	return { handle, events };
}

function runChild(source: string, argument: string, interposer?: string) {
	const preload = [process.env.CHORD_DARWIN_WATCH_PRELOAD, interposer].filter(Boolean).join(":");
	return execFileSync(process.execPath, ["-e", source, addon, argument], {
		encoding: "utf8",
		timeout: 10_000,
		env: preload === "" ? process.env : { ...process.env, DYLD_INSERT_LIBRARIES: preload },
	});
}

function isNativeBinding(value: unknown): value is { watch: Watch } {
	return typeof value === "object" && value !== null && "watch" in value && typeof value.watch === "function";
}

describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")("Darwin vnode addon", () => {
	beforeAll(() => {
		const requireAddon = createRequire(import.meta.url);
		// This suite exercises the native ABI before the path guard interprets events.
		const binding: unknown = requireAddon(addon);
		if (!isNativeBinding(binding)) {
			throw new Error(`Invalid Darwin vnode addon: ${addon}`);
		}
		watch = binding.watch;
	});

	it("reports direct entries and persistent identity changes without observing descendants or siblings", async () => {
		const root = temporaryRoot();
		const dir = join(root, "watched");
		mkdirSync(join(dir, "nested"), { recursive: true });
		const direct = observe(dir, true);
		const identity = observe(dir, false);
		const outside = observe(root, false);
		writeFileSync(join(dir, "nested", "file"), "");
		mkdirSync(join(root, "sibling"));
		mkdirSync(join(dir, "entry"));
		await waitFor(() => expect(direct.events).toEqual([[false, undefined]]));
		expect(identity.events).toEqual([]);
		expect(outside.events).toEqual([]);

		direct.events.length = 0;
		const moved = join(root, "moved");
		renameSync(dir, moved);
		writeFileSync(join(moved, "nested", "file"), "changed while away");
		renameSync(moved, dir);
		writeFileSync(join(dir, "other-entry"), "");
		await waitFor(() => {
			expect(direct.events).toEqual([[true, undefined]]);
			expect(identity.events).toEqual([[true, undefined]]);
		});
	});

	it("observes permissions on search-only directories and writes to write-only regular files", async () => {
		const root = temporaryRoot();
		const file = join(root, "file");
		writeFileSync(file, "already here");
		chmodSync(file, 0o200);
		chmodSync(root, 0o111);
		try {
			const topology = observe(root, false);
			const contents = observe(file, true);
			expect(lstatSync(file).size).toBe("already here".length);
			appendFileSync(file, " plus an append");
			await waitFor(() => expect(contents.events).toEqual([[false, undefined]]));
			const fd = openSync(file, "a");
			try {
				ftruncateSync(fd, 8192);
				await waitFor(() => expect(contents.events).toHaveLength(2));
				ftruncateSync(fd, 3);
				await waitFor(() => expect(contents.events).toHaveLength(3));
			} finally {
				closeSync(fd);
			}
			expect(contents.events.map(([, error]) => error)).toEqual([undefined, undefined, undefined]);

			chmodSync(root, 0);
			await waitFor(() => expect(topology.events).toEqual([[true, undefined]]));
			chmodSync(root, 0o111);
			await waitFor(() =>
				expect(topology.events).toEqual([
					[true, undefined],
					[true, undefined],
				]),
			);
		} finally {
			chmodSync(root, 0o700);
		}
	});

	it("reports the inode of a dangling link and its own replacement, and sees hard-link removal", async () => {
		const root = temporaryRoot();
		const target = join(root, "target");
		const link = join(root, "symlink");
		symlinkSync(target, link);
		const alias = observe(link, false);
		const { dev, ino } = lstatSync(link, { bigint: true });
		expect([alias.handle.dev, alias.handle.ino]).toEqual([dev, ino]);

		const parent = observe(root, true);
		writeFileSync(target, "");
		const hardLink = join(root, "hardlink");
		linkSync(target, hardLink);
		const file = observe(target, false);
		unlinkSync(target);
		await waitFor(() => {
			expect(parent.events).toEqual([[false, undefined]]);
			expect(file.events).toEqual([[true, undefined]]);
		});
		expect(alias.events).toEqual([]);
		const replacement = join(root, "replacement");
		symlinkSync("missing-target", replacement);
		renameSync(replacement, link);
		await waitFor(() => expect(alias.events).toEqual([[true, undefined]]));
	});

	it("throws with a code for missing paths and catches an inode replacement before registration", () => {
		const root = temporaryRoot();
		const dir = join(root, "target");
		const moved = join(root, "moved");
		const notify = () => expect.unreachable("unarmed watch notified");
		expect(() => watch(dir, false, notify)).toThrow(expect.objectContaining({ code: "ENOENT" }));
		mkdirSync(dir);
		const hook = createHook({
			init(_id, type) {
				if (type !== "DarwinPathWatch") {
					return;
				}
				renameSync(dir, moved);
				mkdirSync(dir);
			},
		});
		hook.enable();
		try {
			expect(() => watch(dir, false, notify)).toThrow(expect.objectContaining({ code: "ESTALE" }));
		} finally {
			hook.disable();
		}
		expect(observe(dir, false).handle.ino).toBe(lstatSync(dir, { bigint: true }).ino);
	});

	it("does not block the Node loop when the tracked path is a FIFO", () => {
		const fifo = join(temporaryRoot(), "fifo");
		execFileSync("/usr/bin/mkfifo", [fifo], { timeout: 10_000 });
		expect(runChild("require(process.argv[1]).watch(process.argv[2], false, () => {});", fifo)).toBe("");
	});

	it("suppresses pending events when a callback closes and replaces registrations on the same queue", async () => {
		const root = temporaryRoot();
		const targets = [join(root, "a"), join(root, "b")];
		const replacement = join(root, "replacement");
		for (const dir of [...targets, replacement]) {
			mkdirSync(dir);
		}
		observe(root, false); // Keep the same queue alive across the close/reopen.
		const storage = new AsyncLocalStorage<string>();
		const seen: Array<string | undefined> = [];
		const watches: NativeWatch[] = [];
		storage.run("watch context", () => {
			for (const target of targets) {
				const handle = watch(target, true, () => {
					seen.push(storage.getStore());
					for (const current of watches) {
						current.close();
						current.close();
					}
					for (const dir of targets) {
						const reopened = watch(replacement, true, () => seen.push(dir));
						onTestFinished(reopened.close);
					}
					writeFileSync(join(replacement, "entry"), "");
				});
				watches.push(handle);
				onTestFinished(handle.close);
			}
		});
		for (const target of targets) {
			writeFileSync(join(target, "entry"), "");
		}
		await waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(3));
		expect(seen).toHaveLength(3);
		expect(seen[0]).toBe("watch context");
		expect(new Set(seen.slice(1))).toEqual(new Set(targets));
	});

	it("does not keep Node alive and closes its shared queue through fd churn and Worker teardown", () => {
		const output = runChild(
			`
				const assert = require("node:assert/strict");
				const fs = require("node:fs");
				const { once } = require("node:events");
				const { Worker } = require("node:worker_threads");
				const [addon, dir] = process.argv.slice(1);
				const { watch } = require(addon);
				const fdCount = () => fs.readdirSync("/dev/fd").length;
				const baseline = fdCount();
				const handles = Array.from({ length: 240 }, () => watch(dir, true, assert.fail));
				assert.equal(fdCount() - baseline, 241);
				for (const handle of handles) handle.close();
				for (let i = 0; i < 2000; i++) watch(dir, true, assert.fail).close();
				assert.equal(fdCount(), baseline);
				(async () => {
					for (const hold of [false, true]) {
						const worker = new Worker(\`
							const { parentPort, workerData } = require("node:worker_threads");
							const { addon, dir, hold } = workerData;
							const { watch } = require(addon);
							for (let i = 0; i < 200; i++) watch(dir, true, () => {});
							parentPort.postMessage("armed");
							if (hold) setInterval(() => {}, 1000);
						\`, { eval: true, workerData: { addon, dir, hold } });
						const exit = once(worker, "exit");
						assert.deepEqual(await once(worker, "message"), ["armed"]);
						if (hold) {
							fs.writeFileSync(dir + "/worker-event", "");
							await worker.terminate();
						}
						assert.deepEqual(await exit, [hold ? 1 : 0]);
						assert.equal(fdCount(), baseline);
					}
					// The subprocess exits with an open watch and without another referenced handle.
					watch(dir, true, assert.fail);
					console.log("closed workers");
				})().catch(error => { throw error; });
			`,
			temporaryRoot(),
		);
		expect(output).toBe("closed workers\n");
	});

	it("routes a thrown notification through Node's uncaughtException handler", () => {
		const output = runChild(
			`
				const fs = require("node:fs");
				const [addon, dir] = process.argv.slice(1);
				const { watch } = require(addon);
				process.on("uncaughtException", error => { console.log(error.message); clearTimeout(timer); });
				const timer = setTimeout(() => { process.exitCode = 1; }, 5000);
				watch(dir, true, () => { throw new Error("vnode failure"); });
				fs.writeFileSync(dir + "/event", "");
			`,
			temporaryRoot(),
		);
		expect(output).toBe("vnode failure\n");
	});

	it("closes registrations on a kernel read failure, then lets the listener arm a fresh watch", () => {
		const root = temporaryRoot();
		const interposer = join(root, "fault.dylib");
		const source = fileURLToPath(new URL("../../../native/darwin/test-kevent-fault.c", import.meta.url));
		execFileSync(
			"/usr/bin/xcrun",
			[
				"clang",
				"-std=c23",
				"-Wall",
				"-Wextra",
				"-Wpedantic",
				"-Wmissing-prototypes",
				"-Wundef",
				"-Werror",
				"-dynamiclib",
				source,
				"-o",
				interposer,
			],
			{ timeout: 10_000 },
		);
		const output = runChild(
			`
				const assert = require("node:assert/strict");
				const fs = require("node:fs");
				const [addon, dir] = process.argv.slice(1);
				const { watch } = require(addon);
				const fdCount = () => fs.readdirSync("/dev/fd").length;
				const baseline = fdCount();
				let failed = 0;
				const onFailure = (identity, error) => {
					assert.equal(identity, false);
					assert.equal(error.code, "EIO");
					if (++failed !== 1) return;
					const recovered = watch(dir, true, (identity, error) => {
						assert.equal(identity, false);
						assert.equal(error, undefined);
						assert.equal(failed, 2);
						recovered.close();
						assert.equal(fdCount(), baseline);
						clearTimeout(timer);
						console.log("recovered");
					});
					fs.writeFileSync(dir + "/new", "");
				};
				const first = watch(dir, true, onFailure);
				watch(dir, true, onFailure);
				Object.defineProperty(Error.prototype, "code", { set() { first.close(); } });
				const timer = setTimeout(() => { process.exitCode = 1; }, 5000);
				fs.writeFileSync(dir + "/trigger", "");
			`,
			root,
			interposer,
		);
		expect(output).toBe("recovered\n");
	});
});
