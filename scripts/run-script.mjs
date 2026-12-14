// Run a workspace script without starting npm. Keep the configured shell
// (notably Termux Bash) and the exact exit code, which node --run loses.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

export function runScript(cwd, command) {
	return new Promise((resolve) => {
		const child = spawn(command, {
			cwd,
			shell: process.env.npm_config_script_shell || true,
			stdio: "inherit",
			env: {
				...process.env,
				// Go's os.Getwd honors inherited PWD even if its casing differs from native realpath.
				PWD: cwd,
				PATH: [join(cwd, "node_modules/.bin"), join(cwd, "../../node_modules/.bin"), process.env.PATH].join(delimiter),
			},
		});
		child.once("error", (error) => console.error(error.message));
		child.once("close", (code) => resolve(code ?? 1));
	});
}

if (import.meta.main) {
	const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
	process.exitCode = await runScript(process.cwd(), scripts[process.argv[2]]);
}
