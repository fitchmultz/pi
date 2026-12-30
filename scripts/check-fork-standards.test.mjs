import assert from "node:assert/strict";
import test from "node:test";
import { checkSourceEntries, checkWaivers, readDocumentedExceptions } from "./check-fork-standards.mjs";

const documented = readDocumentedExceptions("**QX-001:** synthetic exception\n");

await test("rejects explicit any in TypeScript syntax and in JSDoc across TypeScript and JavaScript", () => {
	const failures = checkSourceEntries(
		[
			{ file: "packages/example/src/prod.ts", text: "export const value: any = 1;\n" },
			{ file: "packages/example/src/doc.ts", text: "/** @param {any} value */\nexport function take(value: unknown) {}\n" },
			{ file: "packages/example/src/view.tsx", text: "/** @type {Array<any>} */\nexport const value = <div />;\n" },
			{ file: "scripts/example.mjs", text: "/** @type {any} */\nexport const value = 1;\n" },
		],
		documented,
	);
	assert.deepEqual(failures, [
		"packages/example/src/prod.ts:1: explicit any",
		"packages/example/src/doc.ts:1: explicit any",
		"packages/example/src/view.tsx:1: explicit any",
		"scripts/example.mjs:1: explicit any",
	]);
});

await test("rejects inline suppressions in production files", () => {
	const failures = checkSourceEntries(
		[
			{
				file: "packages/example/src/prod.ts",
				text: [
					"// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-001: nope",
					"export const a = 1;",
					"// @ts-expect-error not allowed in prod",
					"export const b = 2;",
				].join("\n"),
			},
		],
		documented,
	);
	assert.deepEqual(failures, [
		"packages/example/src/prod.ts:1: inline suppression oxlint-disable",
		"packages/example/src/prod.ts:3: inline suppression @ts-expect-error",
	]);
});

await test("rejects non-adjacent directives and undocumented QX IDs in runtime tests", () => {
	const failures = checkSourceEntries(
		[
			{
				file: "packages/example/test/sample.test.ts",
				text: [
					"// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-001: detached",
					"",
					"const detached = 1;",
					"// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-999: undocumented",
					"const unknownId = 2;",
					"export { detached, unknownId };",
				].join("\n"),
			},
		],
		documented,
	);
	assert.deepEqual(failures, [
		"packages/example/test/sample.test.ts:1: inline suppression oxlint-disable",
		"packages/example/test/sample.test.ts:4: inline suppression oxlint-disable",
	]);
});

await test("accepts adjacent documented QX-001 in runtime tests and described @ts-expect-error in type tests", () => {
	const failures = checkSourceEntries(
		[
			{
				file: "packages/example/test/sample.test.ts",
				text: [
					"// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-001: boundary fixture",
					"export const value = 1;",
				].join("\n"),
			},
			{
				file: "packages/example/test/sample.test-d.ts",
				text: [
					"// @ts-expect-error intentionally invalid assignment",
					'export const value: number = "invalid";',
				].join("\n"),
			},
		],
		documented,
	);
	assert.deepEqual(failures, []);
});

await test("rejects duplicate waiver IDs and expired waivers", () => {
	const base = {
		id: "W-001",
		rule: "example/rule",
		scope: "scripts/example.mjs",
		reason: "temporary exception",
		compensatingCheck: "unit test",
		expiry: "2026-12-31",
	};
	assert.throws(
		() => checkWaivers([base, { ...base }], "scripts/waivers.json", "2026-12-27"),
		/duplicate waiver id W-001/,
	);
	assert.deepEqual(
		checkWaivers([{ ...base, id: "W-002", expiry: "2026-12-26" }], "scripts/waivers.json", "2026-12-27"),
		["scripts/waivers.json: W-002 expired on 2026-12-26"],
	);
	assert.deepEqual(checkWaivers([base], "scripts/waivers.json", "2026-12-27"), []);
});
