import { spawn } from "node:child_process";
import { join } from "node:path";
import { codingAgentName, smokeTestCodingAgent } from "./coding-agent-smoke.mjs";

/**
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} action
 */
export async function withInstallSignals(action) {
	const controller = new AbortController();
	/** @param {NodeJS.Signals} signal */
	const stop = (signal) => controller.abort(new Error(`Installation interrupted by ${signal}`));
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	try {
		return await action(controller.signal);
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}

/**
 * @param {string} directory
 * @param {string} source
 * @param {{node: string}} tools
 * @param {NodeJS.ProcessEnv} env
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export async function smokeTestFork(directory, source, tools, env, signal) {
	if (!signal) {
		return withInstallSignals((active) => smokeTestFork(directory, source, tools, env, active));
	}
	const cli = join(directory, "node_modules", codingAgentName, "dist/bundle/cli.js");
	/** @param {string[]} args @param {{cwd?: string, env?: NodeJS.ProcessEnv}} [options] */
	const check = async (args, options = {}) => {
		signal.throwIfAborted();
		console.log(`$ ${[tools.node, ...args].join(" ")}`);
		const child = spawn(tools.node, args, { cwd: env["HOME"], env, stdio: "inherit", ...options, signal });
		// Abort emits error before close. Keep the candidate and its lock until each child has drained.
		/** @type {{failure?: Error, force?: NodeJS.Timeout}} */
		const outcome = {};
		child.once("error", (error) => {
			outcome.failure = error;
			if (signal.aborted) {
				outcome.force = setTimeout(() => child.kill("SIGKILL"), 10_000);
			}
		});
		/** @type {NodeJS.Signals | number | null} */
		const code = await new Promise((done) => {
			child.once("close", (status, killedBy) => done(killedBy ?? status));
		});
		clearTimeout(outcome.force);
		signal.throwIfAborted();
		if (outcome.failure) {
			throw outcome.failure;
		}
		if (code !== 0) {
			throw new Error(`Command failed (${String(code)}): ${args.join(" ")}`);
		}
	};
	// The background and restart tests create private homes and the SDK smoke uses
	// its own temporary entry and HOME. Only --help uses the installer home directly.
	const checks = [
		() => check([cli, "--help"]),
		() => check([join(source, "scripts/smoke-test-background-command-bundle.mjs"), cli]),
		() =>
			check([join(source, "node_modules/vitest/vitest.mjs"), "run", "test/restart-tui.test.ts", "--maxWorkers=1"], {
				cwd: join(source, "packages/coding-agent"),
				env: { ...env, PI_TEST_CLI: cli },
			}),
		() => smokeTestCodingAgent(directory, tools.node, { signal }),
	];
	if (process.platform === "android") {
		for (const runCheck of checks) {
			signal.throwIfAborted();
			await runCheck();
		}
		return;
	}
	// Never remove a failed candidate or release its lock while another smoke still uses it.
	const results = await Promise.allSettled(checks.map(async (runCheck) => runCheck()));
	for (const result of results) {
		if (result.status === "rejected") {
			/** @type {unknown} */
			const reason = result.reason;
			throw reason instanceof Error ? reason : new Error(String(reason));
		}
	}
}
