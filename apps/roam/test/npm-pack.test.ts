// The JSON `npm pack --json` prints (`scripts/npm-pack.ts`): an array through npm 11, an object keyed by package name
// from npm 12. The release builder and release tests accept both and refuse output without one packed package.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { packedPackage } from "../scripts/npm-pack.ts";

const ENTRY = {
	name: "@scope/pkg",
	filename: "scope-pkg-1.0.0.tgz",
	integrity: "sha512-test",
	files: [{ path: "package.json", size: 2, mode: 0o644 }],
};

await describe("npm pack's JSON output", async () => {
	await it("reads the array npm 11 prints and the object keyed by package name npm 12 prints", () => {
		assert.deepEqual(packedPackage(JSON.stringify([ENTRY])), ENTRY);
		assert.deepEqual(packedPackage(JSON.stringify({ [ENTRY.name]: ENTRY })), ENTRY);
	});

	await it("refuses no package, several packages or an entry without its tarball and files", () => {
		for (const output of ["[]", "{}", JSON.stringify([ENTRY, ENTRY])]) {
			assert.throws(() => packedPackage(output), /npm pack reported .* packages, expected one/);
		}
		assert.throws(
			() => packedPackage(JSON.stringify({ [ENTRY.name]: { ...ENTRY, files: null } })),
			/npm pack reported a package without its name, tarball, integrity and files/,
		);
		assert.throws(
			() => packedPackage(JSON.stringify([{ ...ENTRY, files: [{ path: "package.json" }] }])),
			/npm pack reported a file without its path, size and mode/,
		);
	});
});
