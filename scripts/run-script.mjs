// Run a workspace script without starting npm. Keep the configured shell
// (notably Termux Bash) and the exact exit code, which node --run loses.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * @param {unknown} manifest
 * @param {string} name
 */
export function scriptCommand(manifest, name) {
	if (
		typeof manifest === "object" &&
		manifest !== null &&
		"scripts" in manifest &&
		typeof manifest.scripts === "object" &&
		manifest.scripts !== null
	) {
		/** @type {unknown} */
		const command = Reflect.get(manifest.scripts, name);
		if (typeof command === "string") {
			return command;
		}
	}
	return;
}

/**
 * @param {string} cwd
 * @param {string | undefined} command
 * @returns {Promise<number>}
 */
export function runScript(cwd, command) {
	const shell = process.env["npm_config_script_shell"] ?? "";
	return new Promise((resolve) => {
		// Preserve Node's native ERR_INVALID_ARG_TYPE for a missing workspace script.
		if (command === undefined) {
			Reflect.apply(spawn, undefined, [command]);
			return;
		}
		const child = spawn(command, {
			cwd,
			shell: shell === "" ? true : shell,
			stdio: "inherit",
			env: {
				...process.env,
				// Go's os.Getwd honors inherited PWD even if its casing differs from native realpath.
				PWD: cwd,
				PATH: [join(cwd, "node_modules/.bin"), join(cwd, "../../node_modules/.bin"), process.env["PATH"]].join(
					delimiter,
				),
			},
		});
		/** @type {number | undefined} */
		let spawnErrorCode;
		child.once("error", (error) => {
			console.error(error.message);
			switch ("code" in error ? error.code : undefined) {
				case "ENOENT":
					spawnErrorCode = 127;
					break;
				case "EACCES":
				case "EISDIR":
					spawnErrorCode = 126;
					break;
				default:
					spawnErrorCode = 1;
			}
		});
		child.once("close", (code) => resolve(spawnErrorCode ?? code ?? 1));
	});
}

if (import.meta.main) {
	const command = scriptCommand(JSON.parse(readFileSync("package.json", "utf8")), process.argv[2] ?? "");
	process.exitCode = await runScript(process.cwd(), command);
}
