#!/usr/bin/env node
import { enableCompileCache } from "node:module";

// Like the bundled worker, cache the runtime before loading it without opting child commands in.
enableCompileCache();
void import("./cli.ts")
	.then(({ runCli }) => runCli(process.argv.slice(2)))
	.catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
