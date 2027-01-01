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
let interposer: string;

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

function runChild(source: string, argument: string, faultFixture?: string, extra: readonly string[] = []) {
	const preload = [process.env.CHORD_DARWIN_WATCH_PRELOAD, faultFixture].filter(Boolean).join(":");
	return execFileSync(process.execPath, ["--expose-gc", "-e", source, addon, argument, ...extra], {
		encoding: "utf8",
		timeout: 10_000,
		env: preload === "" ? process.env : { ...process.env, DYLD_INSERT_LIBRARIES: preload },
	});
}

function runPathChild(source: string, root: string, faultFixture?: string) {
	return runChild(
		`
			const [nativePath, dir, pathSource] = process.argv.slice(1);
			const { createRequire } = require("node:module");
			const { dirname, join } = require("node:path");
			const fromChord = createRequire(pathSource);
			const packaged = fromChord.resolve(join(
				dirname(fromChord.resolve("@earendil-works/chord/package.json")), "native/darwin/watch-arm64.node",
			));
			const selected = require.resolve(nativePath);
			require(selected);
			require.cache[packaged] = require.cache[selected];
			const loadPathWatcher = () => import(pathSource);
			${source}
		`,
		root,
		faultFixture,
		[new URL("../../../src/node/files/darwin-paths.ts", import.meta.url).href],
	);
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
		const fixture = mkdtempSync(join(tmpdir(), "chord-kevent-"));
		interposer = join(fixture, "fault.dylib");
		const source = fileURLToPath(new URL("../../../native/darwin/test-kevent-fault.c", import.meta.url));
		const cleanup = () => rmSync(fixture, { recursive: true, force: true });
		try {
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
		} catch (error) {
			cleanup();
			throw error;
		}
		return cleanup;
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
		const notify = () => expect.unreachable("unarmed watch notified");
		expect(() => watch(dir, false, notify)).toThrow(expect.objectContaining({ code: "ENOENT" }));
		const output = runChild(
			`
				const assert = require("node:assert/strict");
				const { lstatSync, mkdirSync, readdirSync } = require("node:fs");
				const { join } = require("node:path");
				const [addon, root] = process.argv.slice(1);
				const { watch } = require(addon);
				const target = join(root, "target");
				const moved = join(root, "moved");
				mkdirSync(target);
				process.env.CHORD_DARWIN_WATCH_TEST_TARGET = target;
				process.env.CHORD_DARWIN_WATCH_TEST_MOVED = moved;
				const fdCount = () => readdirSync("/dev/fd").length;
				const baseline = fdCount();
				const original = lstatSync(target, { bigint: true }).ino;
				assert.throws(() => watch(target, false, assert.fail), { code: "ESTALE" });
				assert.equal(lstatSync(moved, { bigint: true }).ino, original);
				assert.equal(fdCount(), baseline);
				const replacement = watch(target, false, assert.fail);
				assert.equal(replacement.ino, lstatSync(target, { bigint: true }).ino);
				assert.notEqual(replacement.ino, original);
				replacement.close();
				assert.equal(fdCount(), baseline);
				console.log("rejected replaced inode");
			`,
			root,
			interposer,
		);
		expect(output).toBe("rejected replaced inode\n");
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
		expect(seen[0]).toBeUndefined();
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
							let reported = false;
							for (let i = 0; i < 200; i++) watch(dir, true, () => {
								if (reported) return;
								reported = true;
								parentPort.postMessage("observed");
							});
							parentPort.postMessage("armed");
							if (hold) parentPort.on("message", () => {});
						\`, { eval: true, workerData: { addon, dir, hold } });
						const exit = once(worker, "exit");
						assert.deepEqual(await once(worker, "message"), ["armed"]);
						if (hold) {
							const observed = once(worker, "message");
							fs.writeFileSync(dir + "/worker-event", "");
							assert.deepEqual(await observed, ["observed"]);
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

	it("suppresses a shared notification closed by the queue context's init hook", async () => {
		const root = temporaryRoot();
		const storage = new AsyncLocalStorage<string>();
		const seen: Array<string | undefined> = [];
		const first = storage.run("opening context", () => watch(root, true, () => seen.push("closed")));
		let recovered: NativeWatch | undefined;
		const hook = createHook({
			init(_id, type) {
				if (type !== "DarwinPathWatchQueue" || recovered !== undefined) {
					return;
				}
				first.close();
				recovered = storage.run("replacement context", () =>
					watch(root, true, () => seen.push(storage.getStore())),
				);
				writeFileSync(join(root, "replacement"), "");
			},
		}).enable();
		try {
			writeFileSync(join(root, "trigger"), "");
			await waitFor(() => expect(seen).toEqual([undefined]));
		} finally {
			hook.disable();
			first.close();
			recovered?.close();
		}
	});

	it("shares file descriptors and releases both the importer's and the opener's async context", () => {
		const output = runPathChild(
			`
				const assert = require("node:assert/strict");
				const { AsyncLocalStorage } = require("node:async_hooks");
				const { appendFileSync, readdirSync, writeFileSync } = require("node:fs");
				const { setImmediate } = require("node:timers/promises");
				const { MessageChannel } = require("node:worker_threads");
				const collected = async ref => {
					for (let i = 0; i < 10; i++) {
						await setImmediate();
						gc();
						if (ref.deref() === undefined) return;
					}
					assert.fail("retained a stale async context");
				};
				(async () => {
					const { port1, port2 } = new MessageChannel();
					port1.on("message", assert.fail);
					const storage = new AsyncLocalStorage();
					const [loading, importer] = (() => {
						const store = {};
						return [storage.run(store, loadPathWatcher), new WeakRef(store)];
					})();
					const { DarwinPathWatcher } = await loading;
					await collected(importer);
					const file = join(dir, "file");
					writeFileSync(file, "");
					const fdCount = () => readdirSync("/dev/fd").length;
					const baseline = fdCount();
					const deliveries = [];
					let completion = Promise.withResolvers();
					let expected = 2;
					const notify = paths => {
						assert.deepEqual(paths, [file]);
						deliveries.push(storage.getStore()?.name);
						if (deliveries.length === expected) completion.resolve();
					};
					const first = new DarwinPathWatcher(notify, assert.fail);
					const opener = (() => {
						const store = { name: "first" };
						storage.run(store, () => first.sync([file], [dir]));
						return new WeakRef(store);
					})();
					const armed = fdCount();
					assert.ok(armed > baseline);
					const other = new DarwinPathWatcher(notify, assert.fail);
					storage.run({ name: "other" }, () => other.sync([file], [dir]));
					assert.equal(fdCount(), armed);
					appendFileSync(file, "both are armed");
					await completion.promise;
					assert.deepEqual(deliveries, ["first", "other"]);
					first.close();
					assert.equal(fdCount(), armed);
					await collected(opener);
					deliveries.length = 0;
					completion = Promise.withResolvers();
					expected = 1;
					appendFileSync(file, "other remains armed");
					await completion.promise;
					assert.deepEqual(deliveries, ["other"]);
					other.close();
					assert.equal(fdCount(), baseline);
					port1.close();
					port2.close();
					console.log("shared and collected");
				})().catch(error => { throw error; });
			`,
			temporaryRoot(),
		);
		expect(output).toBe("shared and collected\n");
	});

	it("closes registrations on a kernel read failure, then lets the listener arm a fresh watch", () => {
		const root = temporaryRoot();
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
		const sharedOutput = runPathChild(
			`
				const assert = require("node:assert/strict");
				const { AsyncLocalStorage } = require("node:async_hooks");
				const { appendFileSync, readdirSync, writeFileSync } = require("node:fs");
				const { MessageChannel } = require("node:worker_threads");
				loadPathWatcher().then(({ DarwinPathWatcher }) => {
					const { port1, port2 } = new MessageChannel();
					port1.on("message", assert.fail);
					const file = join(dir, "shared");
					const peerFile = join(dir, "peer");
					for (const path of [file, peerFile]) writeFileSync(path, "");
					const fdCount = () => readdirSync("/dev/fd").length;
					const baseline = fdCount();
					const storage = new AsyncLocalStorage();
					const failures = [];
					const failure = new Error("first listener threw");
					let uncaught = 0;
					process.on("uncaughtException", error => {
						assert.equal(error, failure);
						uncaught++;
					});
					const failed = error => {
						assert.equal(error.code, "EIO");
						failures.push(storage.getStore());
						if (failures.length !== 1) return;
						const replacement = new DarwinPathWatcher(paths => {
							assert.deepEqual(paths, [file]);
							assert.deepEqual(failures.toSorted(), ["first", "second"]);
							assert.equal(uncaught, 1);
							replacement.close();
							assert.equal(fdCount(), baseline);
							port1.close();
							port2.close();
							console.log("recovered both scopes");
						}, assert.fail);
						replacement.sync([file, peerFile], [dir]);
						appendFileSync(file, "recovered");
						throw failure;
					};
					storage.run("first", () => new DarwinPathWatcher(assert.fail, failed).sync([file], [dir]));
					storage.run("second", () => new DarwinPathWatcher(assert.fail, failed).sync([peerFile], [dir]));
					appendFileSync(file, "trigger");
				}).catch(error => { throw error; });
			`,
			root,
			interposer,
		);
		expect(sharedOutput).toBe("recovered both scopes\n");
	});
});
