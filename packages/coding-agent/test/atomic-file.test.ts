import { spawnSync } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { atomicWritePrivateFileSync } from "../src/utils/atomic-file.ts";

const ATOMIC_FILE_MODULE = new URL("../src/utils/atomic-file.ts", import.meta.url).href;

function runProbe(script: string): { status: number | null; detail: string } {
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
		encoding: "utf8",
	});
	return { status: result.status, detail: result.stderr !== "" ? result.stderr : result.stdout };
}

describe("atomicWriteFileSync", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-atomic-file-")));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("syncs temp file before rename and syncs and closes parent directory after rename", () => {
		const target = join(tempDir, "durable.json");
		const probe = runProbe(`
			import { strict as assert } from "node:assert";
			import fs, { constants } from "node:fs";
			import { syncBuiltinESMExports } from "node:module";
			import { atomicWriteFileSync } from ${JSON.stringify(ATOMIC_FILE_MODULE)};

			const dir = ${JSON.stringify(tempDir)};
			const target = ${JSON.stringify(target)};
			const events = [];
			const origOpen = fs.openSync;
			const origFsync = fs.fsyncSync;
			const origClose = fs.closeSync;
			const origRename = fs.renameSync;
			let fileFd = -1;
			let dirFd = -1;

			fs.openSync = (path, flags, mode) => {
				const fd = origOpen(path, flags, mode);
				if (path === dir && flags === constants.O_RDONLY) {
					dirFd = fd;
					events.push("open:dir");
				} else if (typeof path === "string" && path.startsWith(target + ".")) {
					fileFd = fd;
					events.push("open:file");
				}
				return fd;
			};
			fs.fsyncSync = (fd) => {
				if (fd === fileFd) events.push("fsync:file");
				else if (fd === dirFd) events.push("fsync:dir");
				return origFsync(fd);
			};
			fs.closeSync = (fd) => {
				if (fd === fileFd) {
					events.push("close:file");
					fileFd = -1;
				} else if (fd === dirFd) {
					events.push("close:dir");
					dirFd = -1;
				}
				return origClose(fd);
			};
			fs.renameSync = (oldPath, newPath) => {
				if (newPath === target) events.push("rename");
				return origRename(oldPath, newPath);
			};
			syncBuiltinESMExports();

			atomicWriteFileSync(target, "hello");
			assert.deepEqual(
				events,
				process.platform === "win32"
					? ["open:file", "fsync:file", "close:file", "rename"]
					: ["open:file", "fsync:file", "close:file", "rename", "open:dir", "fsync:dir", "close:dir"],
			);
		`);
		expect(probe.status, probe.detail).toBe(0);
		expect(readFileSync(target, "utf8")).toBe("hello");
	});

	it("skips file and parent-directory fsync when fsync is false", () => {
		const target = join(tempDir, "transient.txt");
		const probe = runProbe(`
			import { strict as assert } from "node:assert";
			import fs from "node:fs";
			import { syncBuiltinESMExports } from "node:module";
			import { atomicWriteFileSync } from ${JSON.stringify(ATOMIC_FILE_MODULE)};

			let fsyncCount = 0;
			const origFsync = fs.fsyncSync;
			fs.fsyncSync = (fd) => {
				fsyncCount += 1;
				return origFsync(fd);
			};
			syncBuiltinESMExports();

			atomicWriteFileSync(${JSON.stringify(target)}, "transient", 0o600, { fsync: false });
			assert.equal(fsyncCount, 0);
		`);
		expect(probe.status, probe.detail).toBe(0);
		expect(readFileSync(target, "utf8")).toBe("transient");
	});

	it.skipIf(process.platform === "win32")(
		"ignores unsupported parent-directory fsync errors and closes the directory fd deterministically",
		() => {
			const probe = runProbe(`
				import { strict as assert } from "node:assert";
				import fs, { constants, readFileSync } from "node:fs";
				import { syncBuiltinESMExports } from "node:module";
				import { atomicWriteFileSync } from ${JSON.stringify(ATOMIC_FILE_MODULE)};

				const dir = ${JSON.stringify(tempDir)};
				const origOpen = fs.openSync;
				const origFsync = fs.fsyncSync;
				const origClose = fs.closeSync;
				const ignoredCodes = ["EINVAL", "EBADF", "EPERM", "EISDIR", "ENOSYS", "EACCES", "EROFS"];

				for (const code of ignoredCodes) {
					let dirFd = -1;
					let dirClosed = false;
					fs.openSync = (path, flags, mode) => {
						const fd = origOpen(path, flags, mode);
						if (path === dir && flags === constants.O_RDONLY) dirFd = fd;
						return fd;
					};
					fs.fsyncSync = (fd) => {
						if (fd === dirFd) {
							throw Object.assign(new Error("unsupported"), { code });
						}
						return origFsync(fd);
					};
					fs.closeSync = (fd) => {
						if (fd === dirFd) dirClosed = true;
						return origClose(fd);
					};
					syncBuiltinESMExports();

					const target = dir + "/fsync-" + code + ".txt";
					atomicWriteFileSync(target, code);
					assert.equal(readFileSync(target, "utf8"), code);
					assert.equal(dirClosed, true, "dirFd must be closed after " + code);
				}

				for (const code of ignoredCodes) {
					let openThrew = false;
					fs.openSync = (path, flags, mode) => {
						if (path === dir && flags === constants.O_RDONLY) {
							openThrew = true;
							throw Object.assign(new Error("cannot open dir"), { code });
						}
						return origOpen(path, flags, mode);
					};
					fs.fsyncSync = origFsync;
					fs.closeSync = origClose;
					syncBuiltinESMExports();

					const target = dir + "/open-" + code + ".txt";
					atomicWriteFileSync(target, code);
					assert.equal(readFileSync(target, "utf8"), code);
					assert.equal(openThrew, true);
				}
			`);
			expect(probe.status, probe.detail).toBe(0);
		},
	);

	it.skipIf(process.platform === "win32")(
		"propagates unexpected parent-directory fsync errors after closing the directory fd",
		() => {
			const target = join(tempDir, "eio.txt");
			const probe = runProbe(`
				import { strict as assert } from "node:assert";
				import fs, { constants } from "node:fs";
				import { syncBuiltinESMExports } from "node:module";
				import { atomicWriteFileSync } from ${JSON.stringify(ATOMIC_FILE_MODULE)};

				const dir = ${JSON.stringify(tempDir)};
				const origOpen = fs.openSync;
				const origFsync = fs.fsyncSync;
				const origClose = fs.closeSync;
				let dirFd = -1;
				let dirClosed = false;

				fs.openSync = (path, flags, mode) => {
					const fd = origOpen(path, flags, mode);
					if (path === dir && flags === constants.O_RDONLY) dirFd = fd;
					return fd;
				};
				fs.fsyncSync = (fd) => {
					if (fd === dirFd) {
						throw Object.assign(new Error("disk error"), { code: "EIO" });
					}
					return origFsync(fd);
				};
				fs.closeSync = (fd) => {
					if (fd === dirFd) dirClosed = true;
					return origClose(fd);
				};
				syncBuiltinESMExports();

				assert.throws(
					() => atomicWriteFileSync(${JSON.stringify(target)}, "data"),
					(error) => error instanceof Error && "code" in error && error.code === "EIO",
				);
				assert.equal(dirClosed, true);
			`);
			expect(probe.status, probe.detail).toBe(0);
		},
	);

	it.skipIf(process.platform === "win32")(
		"atomicWritePrivateFileSync replaces a symlink without following it and enforces mode 0600",
		() => {
			const outsideTarget = join(tempDir, "outside.txt");
			writeFileSync(outsideTarget, "untouched", { mode: 0o644 });
			const statePath = join(tempDir, "state.json");
			symlinkSync(outsideTarget, statePath);

			atomicWritePrivateFileSync(statePath, '{"status":"succeeded"}', 0o600);

			expect(readFileSync(outsideTarget, "utf8")).toBe("untouched");
			expect(lstatSync(statePath).isSymbolicLink()).toBe(false);
			expect(lstatSync(statePath).mode & 0o777).toBe(0o600);
			expect(readFileSync(statePath, "utf8")).toBe('{"status":"succeeded"}');

			chmodSync(statePath, 0o644);
			atomicWritePrivateFileSync(statePath, '{"status":"updated"}', 0o600);
			expect(lstatSync(statePath).mode & 0o777).toBe(0o600);
			expect(readFileSync(statePath, "utf8")).toBe('{"status":"updated"}');
		},
	);
});
