#!/usr/bin/env node
import { enableCompileCache } from "node:module";
import { runCliLauncher } from "./cli/launcher.ts";

enableCompileCache();
let supervised = false;
runCliLauncher(process.argv.slice(2), process.argv[1], {
	onSupervise: () => {
		supervised = true;
	},
}).then(
	(code) => {
		if (supervised && process.platform !== "win32") process.on("SIGHUP", () => {});
		process.exitCode = code;
	},
	(error: unknown) => {
		if (supervised && process.platform !== "win32") process.on("SIGHUP", () => {});
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	},
);
