#!/usr/bin/env node
import { enableCompileCache } from "node:module";
import { runCliLauncher } from "./cli/launcher.ts";

enableCompileCache();
const state = { supervised: false };
try {
	process.exitCode = await runCliLauncher(process.argv.slice(2), process.argv[1], {
		onSupervise: () => {
			state.supervised = true;
		},
	});
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
} finally {
	if (state.supervised) {
		process.on("SIGHUP", () => {
			/* Ignore hangups while the supervisor exits. */
		});
	}
}
