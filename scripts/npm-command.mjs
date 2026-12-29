import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

function resolveNpmCommand(args, options = {}) {
	const { node = process.execPath, npm, ...execOptions } = options;
	if (npm) {
		if (!existsSync(npm)) throw new Error(`Cannot locate the npm CLI: ${npm}`);
		return { args: [npm, ...args], command: node, options: execOptions };
	}
	if (process.platform !== "win32") return { args, command: "npm", options: execOptions };
	const npmCli = process.env.npm_execpath;
	if (!npmCli) throw new Error("Cannot locate npm on Windows. Run this command through its npm script.");
	if (!existsSync(npmCli)) throw new Error(`Cannot locate the npm CLI: ${npmCli}`);
	return { args: [npmCli, ...args], command: node, options: execOptions };
}

export function execNpmSync(args, options = {}) {
	const resolved = resolveNpmCommand(args, options);
	return execFileSync(resolved.command, resolved.args, resolved.options);
}

export function spawnNpmSync(args, options = {}) {
	const resolved = resolveNpmCommand(args, options);
	return spawnSync(resolved.command, resolved.args, resolved.options);
}
