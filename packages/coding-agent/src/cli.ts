#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setupCli } from "./cli/setup.ts";
import { isBunBinary } from "./config.ts";
import { runBackgroundCommandWorker } from "./extensions/background-command/jobs.ts";
import { main } from "./main.ts";

export async function runCli(cliArgs: string[]): Promise<number> {
	if (cliArgs[0] === "--internal-background-command") {
		await runBackgroundCommandWorker(cliArgs[1]);
		return Number(process.exitCode ?? 0);
	}
	setupCli();
	await main(cliArgs);
	return Number(process.exitCode ?? 0);
}

function isCliEntrypoint(): boolean {
	if (isBunBinary) return true;
	const invokedPath = process.argv[1];
	if (!invokedPath) return false;
	try {
		const selfPath = realpathSync(fileURLToPath(import.meta.url));
		const entryPath = realpathSync(invokedPath);
		if (entryPath === selfPath) return true;
		// dist/bundle/cli-worker.js evaluates ./cli-runtime.js via createRequire(import.meta.url).
		return basename(selfPath) === "cli-runtime.js" && entryPath === join(dirname(selfPath), "cli-worker.js");
	} catch {
		return false;
	}
}

if (isCliEntrypoint()) {
	if (process.argv[2] === "--internal-background-command") {
		runBackgroundCommandWorker(process.argv[3]).catch((error) => {
			console.error(error instanceof Error ? error.message : error);
			process.exitCode = 1;
		});
	} else {
		setupCli();
		main(process.argv.slice(2));
	}
}
