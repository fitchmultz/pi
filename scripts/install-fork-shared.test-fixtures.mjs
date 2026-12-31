import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelDataManifest } from "../packages/ai/scripts/model-data.ts";
import { smokeTestCodingAgent } from "./coding-agent-smoke.mjs";
import { isRecord, readJson, resolveBuildTools } from "./install-fork-build.mjs";
import { installFrozenConsumer, isolatedEnvironment } from "./install-fork.mjs";
import { produceArtifactSet } from "./package-artifacts.mjs";

/**
 * @import { TestContext } from "node:test"
 * @typedef {ReturnType<typeof installerWorkspace>} Workspace
 * @typedef {ReturnType<typeof fixture>} Fixture
 * @typedef {readonly (readonly [string, string, string, string])[]} CatalogEntries
 */

export const installer = fileURLToPath(new URL("./install-fork.mjs", import.meta.url));
export const name = "@earendil-works/pi-coding-agent";
export const aiName = "@earendil-works/pi-ai";
/** @type {CatalogEntries} */
export const defaultCatalog = [["fixture-provider", "fixture-model", "chat", "fixture-api"]];
export const tools = resolveBuildTools();
const stateFiles = ["settings.json", "auth.json", "sessions/real.jsonl"];

/**
 * @param {TestContext} t
 */
export function installerWorkspace(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-fork-install-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cache = join(root, "cache");
	/** @type {NodeJS.ProcessEnv} */
	const env = {
		...isolatedEnvironment(home, tools, cache),
		npm_config_offline: "true",
		npm_config_update_notifier: "false",
	};
	return { root, home, cache, env };
}

/** @param {TestContext} t */
export function fixture(t) {
	const workspace = installerWorkspace(t);
	const { root, home } = workspace;
	const selector = join(root, "npm-global/lib/node_modules", name);
	const oldPackage = join(root, "old-release");
	mkdirSync(oldPackage);
	writeFileSync(join(oldPackage, "untouched"), "previous runtime");
	writeFileSync(join(oldPackage, "package.json"), JSON.stringify({ name }));
	writeCatalogFixture(join(oldPackage, "node_modules", aiName));
	mkdirSync(dirname(selector), { recursive: true });
	symlinkSync(oldPackage, selector);
	for (const filename of stateFiles) {
		const path = join(home, ".pi/agent", filename);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `preserve ${filename}`);
	}
	return { ...workspace, selector, oldPackage, releases: join(root, "releases") };
}

/**
 * @param {CatalogEntries=} entries
 * @returns {Record<string, string>}
 */
function catalogFiles(entries = defaultCatalog) {
	/** @type {Record<string, Record<string, Record<string, unknown>>>} */
	const providers = {};
	/** @type {Record<string, Record<string, string>>} */
	const structure = {};
	for (const [provider, id, type, api] of entries) {
		let providerGroups = providers[provider];
		if (providerGroups === undefined) {
			providerGroups = {};
			providers[provider] = providerGroups;
		}
		let apiGroup = providerGroups[api];
		if (apiGroup === undefined) {
			apiGroup = {};
			providerGroups[api] = apiGroup;
		}
		let providerStructure = structure[provider];
		if (providerStructure === undefined) {
			providerStructure = {};
			structure[provider] = providerStructure;
		}
		providerStructure[`${type}:${id}`] = api;
		apiGroup[`${type}:${id}`] = {
			provider,
			id,
			type,
			api,
			name: id,
			baseUrl: "",
			input: ["text"],
			...(type === "image" ? { output: ["image"] } : { contextWindow: 100, maxTokens: 10, reasoning: false }),
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
	}
	/** @type {Record<string, string>} */
	const files = Object.fromEntries(
		Object.entries(providers).map(([provider, groups]) => [`${provider}.json`, JSON.stringify(groups)]),
	);
	files[".manifest.json"] = JSON.stringify(createModelDataManifest(structure, files, "2026-10-03T00:00:00Z"));
	return files;
}

/**
 * @param {string} directory
 * @param {CatalogEntries=} entries
 */
function writeCatalogFixture(directory, entries = defaultCatalog) {
	mkdirSync(join(directory, "dist/providers/data"), { recursive: true });
	writeFileSync(
		join(directory, "package.json"),
		JSON.stringify({
			name: aiName,
			version: "1.0.0",
			type: "module",
			exports: { "./models": { import: "./dist/models.js" } },
		}),
	);
	writeFileSync(
		join(directory, "dist/models.js"),
		'throw new Error("Catalog comparison must not execute provider code");',
	);
	for (const [file, content] of Object.entries(catalogFiles(entries))) {
		writeFileSync(join(directory, "dist/providers/data", file), content);
	}
}

/**
 * @param {string=} commit
 * @param {CatalogEntries=} catalog
 */
export function receipt(commit = "a", catalog = defaultCatalog) {
	const manifest = catalogFiles(catalog)[".manifest.json"];
	assert.ok(manifest !== undefined);
	return {
		commit: commit.repeat(40),
		catalogSha256: createHash("sha256").update(manifest).digest("hex"),
		archiveSha256: "c".repeat(64),
		node: process.versions.node,
		npm: tools.npmVersion,
		platform: process.platform,
		arch: process.arch,
	};
}

/**
 * @param {Fixture} f
 * @param {{ brokenCli?: boolean }=} options
 */
export function packages(f, { brokenCli = false } = {}) {
	/** @type {readonly (readonly [string, string])[]} */
	const specs = [
		[name, "coding-agent"],
		["@earendil-works/chord", "chord"],
		[aiName, "ai"],
	];
	const fixturePackages = specs.map(([pkgName, folder]) => ({
		name: pkgName,
		directory: join(f.root, "source/packages", folder),
	}));
	for (const pkg of fixturePackages) {
		if (pkg.name === aiName) {
			writeCatalogFixture(pkg.directory);
			continue;
		}
		const coding = pkg.name === name;
		/** @type {Record<string, string>} */
		const files = {
			"package.json": JSON.stringify({
				name: pkg.name,
				version: "1.0.0",
				type: "module",
				exports: "./dist/index.js",
				...(coding
					? {
							exports: {
								".": "./dist/index.js",
								"./sdk": "./dist/bundle/index.js",
								"./headless": "./dist/bundle/headless.js",
							},
							dependencies: { "@earendil-works/chord": "1.0.0", [aiName]: "1.0.0" },
							bin: { pi: "dist/bundle/cli.js" },
							scripts: { postinstall: "node -e 'process.exit(27)'" },
						}
					: {}),
			}),
			"dist/index.js": coding
				? `
import { identity } from "@earendil-works/chord";
if (identity !== "fixture fork") throw new Error("Resolved public package instead of local fork");
export function createAgentSession() {}
export class SessionManager { static inMemory() {} }
export class ModelRuntime { static create() {} }
`
				: 'export const identity = "fixture fork";',
			...(coding
				? {
						"dist/bundle/index.js": 'export * from "../index.js";',
						"dist/bundle/headless.js":
							'export { SessionManager, ModelRuntime } from "../index.js"; export class AgentSession {} export function createBackgroundCommandExtension() {}',
						"dist/cli.js": brokenCli ? "process.exit(19);" : 'console.log("1.0.0");',
						"dist/bundle/cli.js": brokenCli ? "process.exit(19);" : 'console.log("1.0.0");',
						"dist/bundle/cli-worker.js": "// Native worker fixture\n",
					}
				: {}),
		};
		for (const [filename, content] of Object.entries(files)) {
			mkdirSync(dirname(join(pkg.directory, filename)), { recursive: true });
			writeFileSync(join(pkg.directory, filename), content);
		}
	}
	return fixturePackages;
}

/**
 * @param {Fixture} f
 * @param {{ brokenCli?: boolean; brokenTarball?: boolean; npm?: string }=} options
 * @returns {(directory: string) => Promise<void>}
 */
export function installFixture(f, options = {}) {
	const pkgs = packages(f, options);
	return async (directory) => {
		const lockDirectory = join(f.root, "install-lock");
		const manifest = { private: true, dependencies: { [name]: "1.0.0" } };
		/** @type {{ lockfileVersion: number; requires: boolean; packages: Record<string, unknown> }} */
		const lock = { lockfileVersion: 3, requires: true, packages: { "": manifest } };
		for (const pkg of pkgs) {
			const pkgJson = readJson(join(pkg.directory, "package.json"));
			assert.ok(isRecord(pkgJson));
			lock.packages[`node_modules/${pkg.name}`] = {
				version: pkgJson["version"],
				dependencies: pkgJson["dependencies"],
				bin: pkgJson["bin"],
			};
		}
		mkdirSync(lockDirectory, { recursive: true });
		writeFileSync(join(lockDirectory, "package.json"), JSON.stringify(manifest));
		writeFileSync(join(lockDirectory, "package-lock.json"), JSON.stringify(lock));
		const artifactSet = produceArtifactSet({
			repoRoot: join(f.root, "source"),
			outDir: join(directory, "artifacts"),
			build: false,
			source: null,
			npmOptions: { node: tools.node, npm: tools.npm, env: f.env },
		});
		if (options.brokenTarball === true) {
			/** @type {unknown} */
			const artifact = artifactSet.getPackage(name);
			assert.ok(isRecord(artifact) && typeof artifact["tarballPath"] === "string");
			writeFileSync(artifact["tarballPath"], "not an npm tarball");
			// A matching digest forces npm to read the unusable archive instead of its valid pack cache.
			artifact["integrity"] =
				`sha512-${createHash("sha512").update(readFileSync(artifact["tarballPath"])).digest("base64")}`;
		}
		installFrozenConsumer(directory, artifactSet, lockDirectory, { ...tools, npm: options.npm ?? tools.npm }, f.env);
		await smokeTestCodingAgent(directory, tools.node);
	};
}

/** @param {Fixture} f */
export function assertPreserved(f) {
	assert.equal(readlinkSync(f.selector), f.oldPackage);
	assert.equal(readFileSync(join(f.oldPackage, "untouched"), "utf8"), "previous runtime");
	for (const file of stateFiles) {
		assert.equal(readFileSync(join(f.home, ".pi/agent", file), "utf8"), `preserve ${file}`);
	}
}

/**
 * @param {string} directory
 * @param {CatalogEntries=} catalog
 */
export function writePackageFixture(directory, catalog = defaultCatalog) {
	const pkg = join(directory, "node_modules", name);
	mkdirSync(join(pkg, "dist/bundle"), { recursive: true });
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ name }));
	writeFileSync(join(pkg, "dist/bundle/cli-worker.js"), "");
	writeCatalogFixture(join(directory, "node_modules", aiName), catalog);
}
