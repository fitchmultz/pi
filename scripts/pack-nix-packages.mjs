#!/usr/bin/env node

import { readFileSync, realpathSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packWorkspacePackages } from "./package-artifacts.mjs";

const [output, ...names] = process.argv.slice(2);
if (
	output === undefined ||
	output === "" ||
	names.length === 0 ||
	new Set(names).size !== names.length ||
	names.some((name) => !/^[a-z0-9-]+$/.test(name))
) {
	throw new Error("Usage: node scripts/pack-nix-packages.mjs OUTPUT PACKAGE_DIRECTORY...");
}
const root = realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));
const packages = names.map((name) => {
	const directory = join(root, "packages", name);
	/** @type {unknown} */
	const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
	if (typeof manifest !== "object" || manifest === null) {
		throw new Error(`Invalid workspace manifest: ${name}`);
	}
	if ("private" in manifest && manifest.private === true) {
		throw new Error(`Cannot pack private workspace: ${name}`);
	}
	if (
		!("name" in manifest) ||
		typeof manifest.name !== "string" ||
		!("version" in manifest) ||
		typeof manifest.version !== "string"
	) {
		throw new Error(`Invalid workspace manifest: ${name}`);
	}
	return { directory, name: manifest.name, version: manifest.version };
});
const tarballDirectory = resolve(output);
/** @type {unknown} */
const packed = packWorkspacePackages(packages, tarballDirectory, { cwd: root });
if (!Array.isArray(packed)) {
	throw new Error("Invalid workspace pack result");
}
for (const [index, name] of names.entries()) {
	/** @type {unknown} */
	const pkg = packed[index];
	if (typeof pkg !== "object" || pkg === null || !("filename" in pkg) || typeof pkg.filename !== "string") {
		throw new Error(`Missing tarball for ${name}`);
	}
	renameSync(join(tarballDirectory, pkg.filename), join(tarballDirectory, `${name}.tgz`));
}
