// Check the declarations users get from npm, without the workspace's source conditions or path mappings.
import { execFileSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codingAgentName } from "./coding-agent-smoke.mjs";
import { wireConsumer } from "./local-package-install.mjs";
import { execNpmSync } from "./npm-command.mjs";
import { produceArtifactSet } from "./package-artifacts.mjs";

const ai = "@earendil-works/pi-ai";
const roam = "@earendil-works/pi-roam";
const durable = "@earendil-works/pi-durable";
const nodeSubpaths = [
	`${codingAgentName}/sdk`,
	`${codingAgentName}/headless`,
	`${roam}/v1/server`,
	`${roam}/v1/worker`,
	`${roam}/v1/harness`,
	`${roam}/v1/mentions`,
	`${roam}/v1/worker/mentions`,
	`${roam}/v1/testing`,
	`${durable}/storage/sqlite/cloudflare`,
	`${durable}/images/cloudflare`,
	`${durable}/images/pi-images/cloudflare`,
];
// Durable's Workers use nodejs_compat. Import the actual binding without installing a second set of globals.
const nodeProof = `
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { openDurableObjectSqliteStorage } from "${durable}/storage/sqlite/cloudflare";
import type { JsonValue } from "${roam}/v1";
import type { ProviderRows } from "${roam}/v1/providers";
declare const storage: DurableObjectStorage;
void openDurableObjectSqliteStorage(storage);
declare const rows: ProviderRows["models"];
const replacement: JsonValue = rows;
`;
const replayProof = `
import type { AssistantMessage } from "${ai}";
import type { Interactions } from "@google/genai";

type ModelStep = NonNullable<AssistantMessage["googleInteractionsReplay"]>["steps"][number];
type Expected = Exclude<Interactions.Step, { type: "user_input" | "function_result" | "system_input" }>;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
export type ReplayMatchesProvider = Assert<Equal<ModelStep, Expected>>;
`;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readObject(path: string): Record<string, unknown> {
	const value: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!isObject(value)) {
		throw new Error(`Expected a JSON object in ${path}`);
	}
	return value;
}

function dependencyVersion(path: string, section: string, name: string): string {
	const dependencies = readObject(path)[section];
	const version = isObject(dependencies) ? dependencies[name] : undefined;
	if (typeof version !== "string") {
		throw new Error(`Missing ${name} in ${path} ${section}`);
	}
	return version;
}

function installedArtifacts(directory: string, artifacts: unknown): string[] {
	const lock = readObject(join(directory, "package-lock.json"))["packages"];
	if (!isObject(lock) || !Array.isArray(artifacts)) {
		throw new Error("Missing npm lockfile packages or packed artifacts");
	}
	const entries: readonly unknown[] = artifacts;
	const resolutions = Object.entries(lock);
	return entries.map((artifact) => {
		if (!isObject(artifact)) {
			throw new Error("Invalid packed artifact");
		}
		const { name, integrity } = artifact;
		if (typeof name !== "string" || typeof integrity !== "string") {
			throw new Error("Invalid packed artifact");
		}
		const pkgPath = `node_modules/${name}`;
		const installed = resolutions.filter(([path]) => path === pkgPath || path.endsWith(`/${pkgPath}`));
		if (installed.length === 0 || installed.some(([, pkg]) => !isObject(pkg) || pkg["integrity"] !== integrity)) {
			throw new Error(`${name} did not resolve from the packed artifact throughout the consumer install`);
		}
		return name;
	});
}

function typedExports(directory: string, name: string): string[] {
	const cwd = join(directory, "node_modules", name);
	const manifest = readObject(join(cwd, "package.json"));
	const exports = manifest["exports"];
	const specifiers: string[] = [];
	let declarations: string[] | undefined;
	if (isObject(exports)) {
		for (const [key, conditions] of Object.entries(exports)) {
			if (!isObject(conditions)) {
				continue;
			}
			const target = conditions["types"];
			if (typeof target !== "string") {
				continue;
			}
			const specifier = key === "." ? name : `${name}${key.slice(1)}`;
			if (!key.includes("*")) {
				specifiers.push(specifier);
				continue;
			}
			const [prefix, suffix, ...rest] = target.slice(2).split("*");
			if (prefix === undefined || suffix === undefined || rest.length !== 0) {
				throw new Error(`Cannot expand typed export ${specifier}: ${target}`);
			}
			declarations ??= globSync("**/*.d.{ts,mts,cts}", { cwd }).map((path) => path.replaceAll("\\", "/"));
			const matches = declarations.filter((path) => path.startsWith(prefix) && path.endsWith(suffix));
			if (matches.length === 0) {
				throw new Error(`No packaged declarations match ${specifier}: ${target}`);
			}
			for (const path of matches) {
				specifiers.push(specifier.replace("*", () => path.slice(prefix.length, path.length - suffix.length)));
			}
		}
	} else if (typeof manifest["types"] === "string") {
		specifiers.push(name);
	}
	if (specifiers.length === 0) {
		throw new Error(`No typed exports in ${name}`);
	}
	return specifiers;
}

function compile(directory: string, file: string, specifiers: readonly string[], libs: string, types: string, proof = ""): void {
	const imports = specifiers.map((name) => `import type {} from ${JSON.stringify(name)};`).join("\n");
	writeFileSync(join(directory, file), `${imports}\n${proof}`);
	console.log(`Checking ${file}: ${specifiers.length} package imports`);
	execFileSync(
		process.execPath,
		[
			join(directory, "node_modules", "typescript", "bin", "tsc"),
			"--ignoreConfig",
			"--noEmit",
			"--module",
			"nodenext",
			"--target",
			"es2025",
			"--lib",
			libs,
			"--types",
			types,
			"--strict",
			"--skipLibCheck",
			"false",
			"--exactOptionalPropertyTypes",
			"true",
			"--pretty",
			"false",
			file,
		],
		{ cwd: directory, stdio: "inherit" },
	);
}

// npm resolves relative file: specs from the real cwd, including on macOS where tmpdir can be behind a symlink.
const temporary = mkdtempSync(join(realpathSync(tmpdir()), "pi-packed-declarations-"));
try {
	const artifactSet = produceArtifactSet({
		build: false,
		includeRoam: true,
		outDir: join(temporary, "artifacts"),
		repoRoot: process.cwd(),
		source: undefined,
	});
	const consumer = join(temporary, "consumer");
	mkdirSync(consumer);
	const devDependencies = {
		"@cloudflare/workers-types": "5.20261229.1",
		"@google/genai": dependencyVersion("packages/ai/package.json", "dependencies", "@google/genai"),
		"@testing-library/dom": dependencyVersion("apps/roam/package.json", "devDependencies", "@testing-library/dom"),
		"@types/node": "26.6.12",
		typescript: dependencyVersion("package.json", "devDependencies", "typescript"),
	};
	writeFileSync(
		join(consumer, "package.json"),
		`${JSON.stringify({ private: true, type: "module", devDependencies }, null, "\t")}\n`,
	);
	wireConsumer({ artifactSet, consumerDirectory: consumer, packageNames: [roam, codingAgentName] });
	execNpmSync(
		[
			"install",
			"--ignore-scripts",
			"--include=dev",
			"--legacy-peer-deps=false",
			"--strict-peer-deps",
			"--no-audit",
			"--no-fund",
		],
		{ cwd: consumer, stdio: "inherit" },
	);
	const names = installedArtifacts(consumer, artifactSet.packages);
	// Keep the plugin base's files (stylesheet declarations) and include only what npm actually shipped.
	const include = ["examples", "docs/recipes"].flatMap((folder) => {
		const files = globSync(`node_modules/${roam}/${folder}/**/*.{ts,tsx}`, { cwd: consumer });
		if (files.length === 0) {
			throw new Error(`Missing Pi Roam ${folder}`);
		}
		return files;
	});
	const pluginConfig = { extends: `${roam}/tsconfig.plugin.json`, include, exclude: [] };
	writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify(pluginConfig));
	execFileSync(process.execPath, [join(consumer, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"], {
		cwd: consumer,
		stdio: "inherit",
	});
	const sdkExports = [...new Set(names.flatMap((name) => typedExports(consumer, name)))];
	sdkExports.sort((a, b) => a.localeCompare(b));
	const nodeLibs = "es2025,esnext.disposable";
	const nodeRoots = names.filter((name) => name !== roam);
	compile(consumer, "node.mts", [...nodeRoots, ...nodeSubpaths], nodeLibs, "node", nodeProof);
	// Workers supplies cloudflare:workers and its own globals, which conflict with browser types.
	const workers = ["@earendil-works/chord/sqlite/cloudflare", "@earendil-works/pi-codemode/cloudflare"];
	compile(consumer, "worker.mts", workers, nodeLibs, "@cloudflare/workers-types");
	// Roam's web SDK and the provider's own declarations intentionally require the DOM.
	compile(consumer, "sdk.mts", sdkExports.filter((entry) => !workers.includes(entry)), `${nodeLibs},dom,dom.iterable`, "node", replayProof);
	console.log(`Verified packed declarations for ${names.length} packages.`);
} finally {
	rmSync(temporary, { recursive: true, force: true });
}
