import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CodemodeSandbox } from "../../src/runtime/host.ts";

const scenario = process.argv[2];
const originalCwd = process.cwd();
const base = mkdtempSync(join(tmpdir(), "codemode-deleted-cwd-"));
const rootRealpath = realpathSync.native(parse(tmpdir()).root);

function assertMissingKernelCwd(): void {
	try {
		realpathSync.native(".");
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
			return;
		}
		throw error;
	}
	throw new Error("Expected realpathSync.native('.') to fail with ENOENT");
}

try {
	if (scenario === "deleted") {
		const executeDir = join(base, "execute-launch");
		const startDir = join(base, "start-launch");
		const sandbox = new CodemodeSandbox({
			tools: [{ name: "ping", execute: (args) => ({ echoed: args }) }],
		});
		try {
			mkdirSync(executeDir);
			process.chdir(executeDir);
			const cachedExecuteCwd = process.cwd();
			rmSync(executeDir, { recursive: true, force: true });
			if (process.cwd() !== cachedExecuteCwd) {
				throw new Error("Expected cached process.cwd() before execute()");
			}
			assertMissingKernelCwd();
			const executed = await sandbox.execute('return await tools.ping({ from: "execute" });');
			const executeRecoveredCwd = realpathSync.native(".");

			mkdirSync(startDir);
			process.chdir(startDir);
			const cachedStartCwd = process.cwd();
			rmSync(startDir, { recursive: true, force: true });
			if (process.cwd() !== cachedStartCwd) {
				throw new Error("Expected cached process.cwd() before start()");
			}
			assertMissingKernelCwd();
			const run = sandbox.start('return await tools.ping({ from: "start" });', {
				startedAt: 0,
				seed: 0,
				tools: [{ name: "ping" }],
				onCall: (call) => {
					run.deliver(1, 1, call.id, { ok: true, value: { echoed: call.args } });
				},
			});
			const started = await run.result;
			const startRecoveredCwd = realpathSync.native(".");
			console.log(
				JSON.stringify({
					executed,
					executeRecoveredCwd,
					started,
					startRecoveredCwd,
					rootRealpath,
				}),
			);
		} finally {
			await sandbox.close();
		}
	} else if (scenario === "recreated") {
		const launchDir = join(base, "recreated");
		const sandbox = new CodemodeSandbox();
		try {
			mkdirSync(launchDir);
			process.chdir(launchDir);
			const cachedCwd = process.cwd();
			rmSync(launchDir, { recursive: true, force: true });
			mkdirSync(launchDir);
			if (process.cwd() !== cachedCwd) {
				throw new Error("Expected cached process.cwd()");
			}
			assertMissingKernelCwd();
			const result = await sandbox.execute("return 42");
			console.log(
				JSON.stringify({
					result,
					recoveredCwd: realpathSync.native("."),
					expectedCwd: realpathSync.native(launchDir),
				}),
			);
		} finally {
			await sandbox.close();
		}
	} else if (scenario === "renamed") {
		const launchDir = join(base, "before");
		const renamedDir = join(base, "after");
		const sandbox = new CodemodeSandbox();
		try {
			mkdirSync(launchDir);
			process.chdir(launchDir);
			process.cwd();
			renameSync(launchDir, renamedDir);
			const expectedCwd = realpathSync.native(renamedDir);
			if (realpathSync.native(".") !== expectedCwd) {
				throw new Error("Expected kernel cwd to follow rename");
			}
			const result = await sandbox.execute("return 7");
			console.log(
				JSON.stringify({
					result,
					cwdAfter: realpathSync.native("."),
					expectedCwd,
				}),
			);
		} finally {
			await sandbox.close();
		}
	} else if (scenario === "relative-worker") {
		const launchDir = join(base, "relative-worker");
		const rootDir = parse(tmpdir()).root;
		const realWorkerPath = fileURLToPath(new URL("../../src/runtime/worker.ts", import.meta.url));
		const relativeFromRoot = `./${relative(rootDir, realWorkerPath)}`;
		if (resolve(rootDir, relativeFromRoot) !== realWorkerPath) {
			throw new Error("Expected relativeFromRoot to resolve to realWorkerPath from root");
		}
		const sandbox = new CodemodeSandbox({ workerUrl: relativeFromRoot });
		try {
			mkdirSync(launchDir);
			process.chdir(launchDir);
			const cachedCwd = process.cwd();
			rmSync(launchDir, { recursive: true, force: true });
			if (process.cwd() !== cachedCwd) {
				throw new Error("Expected cached process.cwd()");
			}
			assertMissingKernelCwd();
			const result = await sandbox.execute("return 1");
			console.log(
				JSON.stringify({
					result,
					cachedCwd,
					recoveredCwd: realpathSync.native("."),
					rootRealpath,
				}),
			);
		} finally {
			await sandbox.close();
		}
	} else {
		throw new Error(`Unknown scenario: ${scenario}`);
	}
} finally {
	process.chdir(originalCwd);
	rmSync(base, { recursive: true, force: true });
}
