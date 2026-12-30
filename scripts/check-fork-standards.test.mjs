import assert from "node:assert/strict";
import test from "node:test";
import { checkSourceEntries, checkStaleExceptions, readDocumentedExceptions } from "./check-fork-standards.mjs";

const documented = readDocumentedExceptions("**QX-001:** synthetic exception\n");

await test("reads exception links and inline code without treating fenced examples as documentation", () => {
	const records = readDocumentedExceptions(
		[
			'**QX-001: Config exception.** [`safeCall` \\[example\\]](src/call(v2).ts#L5 "source") in [config](.oxlintrc.json).',
			"",
			"~~~md",
			"**QX-999: Not an exception.** [config](.oxlintrc.json) `fakeCall`",
			"~~~",
			"",
			"## Next section",
			"",
			"[Unrelated link](other.ts) `otherCall`",
		].join("\n"),
	);
	assert.deepEqual(
		records,
		new Map([
			[
				"QX-001",
				{ kind: "config", files: new Set(["src/call(v2).ts", ".oxlintrc.json"]), tokens: new Set(["safeCall"]) },
			],
		]),
	);
});

await test("rejects explicit any in TypeScript syntax and in JSDoc across TypeScript and JavaScript", () => {
	const { failures } = checkSourceEntries(
		[
			{ file: "packages/example/src/prod.ts", text: "export const value: any = 1;\n" },
			{
				file: "packages/example/src/doc.ts",
				text: "/** @param {any} value */\nexport function take(value: unknown) {}\n",
			},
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
	const { failures } = checkSourceEntries(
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
	const { failures } = checkSourceEntries(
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
	const { failures, used } = checkSourceEntries(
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
			{
				file: "packages/example/src/component.test-d.tsx",
				text: [
					"// @ts-expect-error intentionally invalid property",
					'export const value = <Component count="invalid" />;',
				].join("\n"),
			},
		],
		documented,
	);
	assert.deepEqual(failures, []);
	assert.deepEqual(checkStaleExceptions(documented, used, {}), []);
});

await test("requires source-backed exceptions to have an inline suppression and rejects config IDs in source", () => {
	const records = readDocumentedExceptions(
		[
			"**QX-001: Inline fixture.**",
			"**QX-002: Config exception.** [The config](.oxlintrc.json) disables `react/iframe-missing-sandbox` for [view.tsx](src/view.tsx).",
			"**QX-003: Another inline fixture.**",
		].join("\n"),
	);
	const { failures, used } = checkSourceEntries(
		[
			{
				file: "packages/example/test/sample.test.ts",
				text: [
					"// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-001: runtime fixture",
					"export const value = 1;",
					"// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-002: config only",
					"export const invalid = 2;",
					'export const reference = "QX-003";',
				].join("\n"),
			},
		],
		records,
	);
	assert.deepEqual(failures, ["packages/example/test/sample.test.ts:3: inline suppression oxlint-disable"]);
	const config = { overrides: [{ files: ["src/view.tsx"], rules: { "react/iframe-missing-sandbox": "off" } }] };
	assert.deepEqual(checkStaleExceptions(records, used, config), [
		"FORK.md: stale QX-003: no matching inline suppression in a fork-added runtime test",
	]);
});

await test("rejects a documented config exception after its file-scoped rule override is removed", () => {
	const records = readDocumentedExceptions(
		"**QX-003: PDF viewer.** [`.oxlintrc.json`](.oxlintrc.json) disables `react/iframe-missing-sandbox` for [view.tsx](src/view.tsx).",
	);
	const used = new Set();
	const unrelated = { files: ["src/view.tsx"], rules: { "react/jsx-key": "off" } };
	const exception = { files: ["src/view.tsx"], rules: { "react/iframe-missing-sandbox": "off" } };
	assert.deepEqual(checkStaleExceptions(records, used, { overrides: [unrelated, exception] }), []);
	assert.deepEqual(checkStaleExceptions(records, used, { overrides: [unrelated] }), [
		"FORK.md: stale QX-003: no matching exception in .oxlintrc.json",
	]);
});

await test("requires a safe call to match the documented file and symbol", () => {
	const records = readDocumentedExceptions(
		"**QX-002: Async listeners.** [`.oxlintrc.json`](.oxlintrc.json) uses `allowForKnownSafeCalls` for `observeCallback` defined in [session.ts](src/session.ts).",
	);
	const used = new Set();
	const specifier = { from: "file", name: "observeCallback", path: "src/session.ts" };
	/** @param {readonly (typeof specifier)[]} calls */
	function config(calls) {
		return { rules: { "typescript/no-floating-promises": ["error", { allowForKnownSafeCalls: calls }] } };
	}
	assert.deepEqual(checkStaleExceptions(records, used, config([specifier])), []);
	assert.deepEqual(
		checkStaleExceptions(
			records,
			used,
			config([
				{ ...specifier, path: "src/other.ts" },
				{ ...specifier, name: "anotherCallback" },
			]),
		),
		["FORK.md: stale QX-002: no matching exception in .oxlintrc.json"],
	);
});
