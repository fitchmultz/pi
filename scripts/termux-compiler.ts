import { realpathSync } from "node:fs";

// TypeScript ships Android arm64 only. On x64 the Termux installer links the compiler at .bin/tsc.
export const termuxCompiler =
	process.platform === "android" && process.arch === "x64"
		? realpathSync(new URL("../node_modules/.bin/tsc", import.meta.url))
		: undefined;
