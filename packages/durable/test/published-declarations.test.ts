import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { termuxCompiler } from "../../../scripts/termux-compiler.ts";

it("checks the published Chord and Durable types with exact optional properties", () => {
	const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
	const result = spawnSync(
		termuxCompiler ?? process.execPath,
		[
			...(termuxCompiler === undefined ? [tsc] : []),
			"--ignoreConfig",
			"--noEmit",
			"--module",
			"NodeNext",
			"--target",
			"ES2024",
			"--strict",
			"--skipLibCheck",
			"false",
			"--exactOptionalPropertyTypes",
			"true",
			fileURLToPath(new URL("../../chord/dist/index.d.ts", import.meta.url)),
			fileURLToPath(new URL("../dist/index.d.ts", import.meta.url)),
		],
		{ encoding: "utf8" },
	);
	expect(result.status, result.error?.message ?? `${result.stdout}${result.stderr}`).toBe(0);
});
