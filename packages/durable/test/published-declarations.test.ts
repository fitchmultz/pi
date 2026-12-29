import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { termuxCompiler } from "../../../scripts/termux-compiler.ts";

const test: (name: string, check: () => void) => void | Promise<void> = process.env.VITEST === "true" ? it : nodeTest;
const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
// The source fixture type-checks without a build. Run its compiled-only copy from the ignored dist directory.
const fixture = readFileSync(new URL("./fixtures/published-declarations.test-d.ts", import.meta.url), "utf8").replace(
	"../../src/types.ts",
	"../types.js",
);

for (const exact of ["true", "false"]) {
	await test(`checks published Chord and Durable types (exactOptionalPropertyTypes: ${exact})`, () => {
		const directory = mkdtempSync(fileURLToPath(new URL("../dist/.published-declarations-", import.meta.url)));
		try {
			const path = join(directory, "published-declarations.test-d.ts");
			writeFileSync(path, fixture);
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
					exact,
					path,
				],
				{ encoding: "utf8" },
			);
			assert(result.status === 0, result.error?.message ?? `${result.stdout}${result.stderr}`);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
}
