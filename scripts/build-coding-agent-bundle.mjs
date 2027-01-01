#!/usr/bin/env node

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { build } from "esbuild";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const codingAgentDir = join(repoRoot, "packages", "coding-agent");
const aiDistDir = join(repoRoot, "packages", "ai", "dist");
const codingAgentDistDir = join(codingAgentDir, "dist");
const bundleDir = join(codingAgentDistDir, "bundle");
const banner = {
	js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);',
};
const allowedExternalPackages = new Set([
	"@silvia-odwyer/photon-node",
	"sharp",
	"jiti",
	// Optional native accelerators. Their callers fall back to JavaScript when absent.
	"bufferutil",
	"utf-8-validate",
	// Optional native proxy authentication. Its caller reports an install hint when absent.
	"kerberos",
	// Optional debug output coloring.
	"supports-color",
]);

const lazyJitiPlugin = {
	name: "lazy-jiti-transform",
	setup(build) {
		build.onResolve({ filter: /^jiti\/static$/ }, () => ({
			namespace: "lazy-jiti",
			path: "jiti/static",
		}));
		build.onLoad({ filter: /.*/, namespace: "lazy-jiti" }, () => ({
			contents: `
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let createJitiImpl;

export function createJiti(...args) {
	createJitiImpl ??= require("jiti").createJiti;
	return createJitiImpl(...args);
}
`,
			loader: "js",
		}));
	},
};

const httpsProxyAgentNamedExportPlugin = {
	name: "https-proxy-agent-named-export",
	setup(build) {
		build.onResolve({ filter: /^https-proxy-agent$/ }, (args) => {
			if (args.kind !== "dynamic-import") return undefined;
			return {
				namespace: "https-proxy-agent-named-export",
				path: args.path,
			};
		});
		build.onLoad(
			{
				filter: /^https-proxy-agent$/,
				namespace: "https-proxy-agent-named-export",
			},
			() => ({
				contents: 'export { HttpsProxyAgent } from "https-proxy-agent";',
				loader: "js",
				resolveDir: repoRoot,
			}),
		);
	},
};

const virtualShimTargets = {
	"virtual/coding-agent": { target: join(codingAgentDistDir, "index.js"), hasDefault: false },
	"virtual/pi-ai-compat": {
		target: join(codingAgentDistDir, "core", "extensions", "pi-ai-extension-view.js"),
		hasDefault: false,
	},
	"virtual/pi-ai-models": { target: join(aiDistDir, "models.js"), hasDefault: false },
	"virtual/pi-ai-oauth": { target: join(aiDistDir, "oauth.js"), hasDefault: false },
	"virtual/pi-ai-providers-all": { target: join(aiDistDir, "providers", "all.js"), hasDefault: false },
	"virtual/pi-ai-providers-openai": { target: join(aiDistDir, "providers", "openai.js"), hasDefault: false },
	"virtual/pi-ai-providers-openai-codex": {
		target: join(aiDistDir, "providers", "openai-codex.js"),
		hasDefault: false,
	},
	"virtual/pi-ai-utils-estimate": { target: join(aiDistDir, "utils", "estimate.js"), hasDefault: false },
	"virtual/pi-tui-primitives": { target: join(repoRoot, "packages", "tui", "dist", "primitives.js"), hasDefault: false },
	"virtual/pi-tui": { target: join(repoRoot, "packages", "tui", "dist", "index.js"), hasDefault: false },
	"virtual/pi-agent-core": { target: join(repoRoot, "packages", "agent", "dist", "index.js"), hasDefault: false },
	"virtual/typebox": { target: "typebox", hasDefault: true },
	"virtual/typebox-compile": { target: "typebox/compile", hasDefault: true },
	"virtual/typebox-value": { target: "typebox/value", hasDefault: true },
};

const virtualShimsPlugin = {
	name: "virtual-shims",
	setup(build) {
		build.onResolve({ filter: /^pi-bundle-virtual:/ }, (args) => ({
			namespace: "pi-bundle-virtual",
			path: args.path.slice("pi-bundle-virtual:".length),
		}));
		build.onLoad({ filter: /.*/, namespace: "pi-bundle-virtual" }, (args) => {
			const spec = virtualShimTargets[args.path];
			if (!spec) {
				throw new Error(`Unknown virtual shim entry: ${args.path}`);
			}
			const targetLiteral = JSON.stringify(spec.target);
			const lines = [`export * from ${targetLiteral};`];
			if (spec.hasDefault) {
				lines.push(`export { default } from ${targetLiteral};`);
			}
			return {
				contents: `${lines.join("\n")}\n`,
				loader: "js",
				resolveDir: codingAgentDir,
			};
		});
	},
};

function commonBuildOptions() {
	return {
		absWorkingDir: repoRoot,
		banner,
		bundle: true,
		define: { PI_BUNDLED_NODE: "true" },
		external: ["@silvia-odwyer/photon-node", "sharp"],
		format: "esm",
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		minifySyntax: true,
		minifyWhitespace: true,
		platform: "node",
		// The source uses jiti/static so Bun embeds its Babel transform. The Node
		// package replaces it with a synchronous lazy require so jiti loads only
		// when importing an extension; Babel remains deferred until a cache miss
		// needs transformation.
		plugins: [lazyJitiPlugin, httpsProxyAgentNamedExportPlugin],
		sourcemap: false,
		target: "node22.19",
		// Do not apply the monorepo's source-oriented path aliases while bundling
		// compiled output. Release builds must resolve the same package entries as
		// an installed npm package.
		tsconfigRaw: { compilerOptions: {} },
	};
}

function validateExternalImports(metafiles) {
	const unexpected = new Set();
	for (const metafile of metafiles) {
		for (const input of Object.values(metafile.inputs)) {
			for (const imported of input.imports) {
				if (!imported.external || isBuiltin(imported.path) || allowedExternalPackages.has(imported.path)) {
					continue;
				}
				unexpected.add(imported.path);
			}
		}
	}
	if (unexpected.size > 0) {
		throw new Error(`Bundle left unexpected external imports: ${Array.from(unexpected).sort().join(", ")}`);
	}
}

function findContainingOutput(metafile, inputSuffix) {
	const normalizedSuffix = inputSuffix.replaceAll("\\", "/");
	for (const [outputPath, output] of Object.entries(metafile.outputs)) {
		if (Object.keys(output.inputs).some((inputPath) => inputPath.replaceAll("\\", "/").endsWith(normalizedSuffix))) {
			return resolve(repoRoot, outputPath);
		}
	}
	throw new Error(`Could not locate bundled output containing ${inputSuffix}`);
}

function outputBytes(metafiles) {
	return metafiles.reduce(
		(total, metafile) => total + Object.values(metafile.outputs).reduce((subtotal, output) => subtotal + output.bytes, 0),
		0,
	);
}

for (const entry of [
	join(codingAgentDistDir, "cli.js"),
	join(codingAgentDistDir, "cli-launcher.js"),
	join(codingAgentDistDir, "index.js"),
	join(codingAgentDistDir, "rpc-entry.js"),
	join(codingAgentDistDir, "core", "extensions", "pi-ai-extension-view.js"),
	join(codingAgentDistDir, "utils", "image-resize-worker.js"),
	join(codingAgentDistDir, "extensions", "codemode", "worker.js"),
	join(codingAgentDistDir, "extensions", "background-command", "worker.js"),
	join(aiDistDir, "models.js"),
	join(aiDistDir, "oauth.js"),
	join(aiDistDir, "providers", "all.js"),
	join(aiDistDir, "providers", "openai.js"),
	join(aiDistDir, "providers", "openai-codex.js"),
	join(aiDistDir, "utils", "estimate.js"),
	join(aiDistDir, "api", "bedrock-converse-stream.js"),
	join(aiDistDir, "auth", "oauth", "anthropic.js"),
	join(repoRoot, "packages", "tui", "dist", "index.js"),
	join(repoRoot, "packages", "agent", "dist", "index.js"),
]) {
	if (!existsSync(entry)) {
		throw new Error(`Bundle input is missing: ${relative(repoRoot, entry)}. Build the workspace packages first.`);
	}
}

rmSync(bundleDir, { force: true, recursive: true });
mkdirSync(bundleDir, { recursive: true });

// Build the CLI launcher standalone so the long-lived supervisor process never
// evaluates shared worker chunks (TypeBox, providers, TUI, or session state).
const cliResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: {
		cli: join(codingAgentDistDir, "cli-launcher.js"),
	},
	outdir: bundleDir,
	splitting: false,
});

// Keep the bundled catalogs compact and defer inflation and parsing per provider.
// First lookups do not depend on files from an install that may have been replaced.
const modelCatalogPlugin = {
	name: "model-catalog-json",
	setup(build) {
		const dataDir = join(aiDistDir, "providers", "data");
		build.onLoad({ filter: /\.json$/ }, ({ path }) => {
			if (dirname(path) !== dataDir) return;
			const raw = readFileSync(path);
			if (path.endsWith(".manifest.json")) {
				return {
					contents: `export default JSON.parse(${JSON.stringify(raw.toString("utf8"))})`,
					loader: "js",
				};
			}
			const compressed = JSON.stringify(deflateRawSync(raw).toString("base64"));
			return {
				contents: `
import { Buffer } from "node:buffer";
import { inflateRawSync } from "node:zlib";

let parsed;
export default {
	[Symbol.for("pi.ai.lazyCatalog")]: () =>
		(parsed ??= JSON.parse(inflateRawSync(Buffer.from(${compressed}, "base64")).toString("utf8"))),
};
`,
				loader: "js",
			};
		});
	},
};

// esbuild splits shared code by the set of entry points that reach it. Without a
// common base, each lazy command fragments the session runtime into more files
// for Node to load at startup. These entries run inside a host that already
// loaded the session graph. Keep the features themselves independently lazy.
const sessionFeaturesPlugin = {
	name: "session-features",
	setup(build) {
		const directories = new Set([join(codingAgentDistDir, "cli"), join(codingAgentDistDir, "core")]);
		const session = JSON.stringify(join(codingAgentDistDir, "headless.js"));
		build.onResolve({ filter: /^\./, namespace: "file" }, ({ kind, importer, resolveDir, path }) => {
			if (kind !== "dynamic-import" || !importer.endsWith(".lazy.js") || !directories.has(resolveDir)) return;
			return { namespace: "session-feature", path: resolve(resolveDir, path) };
		});
		build.onLoad({ filter: /.*/, namespace: "session-feature" }, ({ path }) => ({
			contents: `import ${session}; export * from ${JSON.stringify(path)};`,
			resolveDir: codingAgentDistDir,
		}));
	},
};

const mainBuildOptions = commonBuildOptions();
const mainResult = await build({
	...mainBuildOptions,
	entryNames: "[dir]/[name]",
	entryPoints: {
		"cli-runtime": join(codingAgentDistDir, "cli.js"),
		index: join(codingAgentDistDir, "index.js"),
		headless: join(codingAgentDistDir, "headless.js"),
		"rpc-entry": join(codingAgentDistDir, "rpc-entry.js"),
		...Object.fromEntries(Object.keys(virtualShimTargets).map((name) => [name, `pi-bundle-virtual:${name}`])),
	},
	outdir: bundleDir,
	chunkNames: "chunks/[name]-[hash]",
	plugins: [...mainBuildOptions.plugins, virtualShimsPlugin, modelCatalogPlugin, sessionFeaturesPlugin],
	splitting: true,
});

const bedrockLoaderOutput = findContainingOutput(mainResult.metafile, "packages/ai/dist/api/bedrock-converse-stream.lazy.js");
const oauthLoaderOutput = findContainingOutput(mainResult.metafile, "packages/ai/dist/auth/oauth/load.js");
const imageResizeOutput = findContainingOutput(mainResult.metafile, "packages/coding-agent/dist/utils/image-resize.js");
const configOutput = findContainingOutput(mainResult.metafile, "packages/coding-agent/dist/config.js");
if (dirname(bedrockLoaderOutput) !== dirname(oauthLoaderOutput)) {
	throw new Error("Bedrock and OAuth lazy loaders were emitted into different directories");
}

// These implementations are reached through variable-specifier imports or a
// worker URL, so the main bundle cannot follow them. Emit one self-contained
// file per implementation beside the code that resolves it.
const lazyEntryPoints = {
	anthropic: join(aiDistDir, "auth", "oauth", "anthropic.js"),
	"bedrock-converse-stream": join(aiDistDir, "api", "bedrock-converse-stream.js"),
	"background-command-worker": join(codingAgentDistDir, "extensions", "background-command", "worker.js"),
	"github-copilot": join(aiDistDir, "auth", "oauth", "github-copilot.js"),
	"google-ai-ultra": join(aiDistDir, "auth", "oauth", "google-ai-ultra.js"),
	"image-resize-worker": join(codingAgentDistDir, "utils", "image-resize-worker.js"),
	"kimi-coding": join(aiDistDir, "auth", "oauth", "kimi-coding.js"),
	meta: join(aiDistDir, "auth", "oauth", "meta.js"),
	"openai-chatgpt": join(aiDistDir, "auth", "oauth", "openai-chatgpt.js"),
	"openai-codex": join(aiDistDir, "auth", "oauth", "openai-codex.js"),
	openrouter: join(aiDistDir, "auth", "oauth", "openrouter.js"),
	radius: join(aiDistDir, "auth", "oauth", "radius.js"),
	xai: join(aiDistDir, "auth", "oauth", "xai.js"),
};

// Every OAuth flow loaded through importOAuthModule() must have a lazy entry,
// otherwise the flow fails at runtime with a missing module error.
const oauthLoadSource = readFileSync(join(repoRoot, "packages", "ai", "src", "auth", "oauth", "load.ts"), "utf8");
for (const match of oauthLoadSource.matchAll(/importOAuthModule\("\.\/([^"]+)\.ts"\)/g)) {
	if (!(match[1] in lazyEntryPoints)) {
		throw new Error(`OAuth flow "${match[1]}" is lazily imported but has no lazy bundle entry`);
	}
}

const lazyResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: lazyEntryPoints,
	outdir: dirname(bedrockLoaderOutput),
	splitting: false,
});

// getCodemodeWorkerSpecifier() in config.ts spawns the codemode worker from an in-memory data: URL
// so codemode survives an update that replaces or deletes the install (#10439). A data: URL module
// has no file location, so the worker must not use the createRequire(import.meta.url) banner,
// require(), or imports other than Node builtins.
const codemodeWorkerResult = await build({
	...commonBuildOptions(),
	banner: undefined,
	entryNames: "[name]",
	entryPoints: { "codemode-worker": join(codingAgentDistDir, "extensions", "codemode", "worker.js") },
	outdir: dirname(bedrockLoaderOutput),
	splitting: false,
});
for (const [outputPath, output] of Object.entries(codemodeWorkerResult.metafile.outputs)) {
	const invalid = output.imports.filter((imported) => imported.kind !== "import-statement" || !isBuiltin(imported.path));
	if (invalid.length > 0) {
		throw new Error(
			`Codemode worker must only import Node builtins: ${invalid.map((imported) => imported.path).join(", ")}`,
		);
	}
	if (readFileSync(resolve(repoRoot, outputPath), "utf8").includes("import.meta")) {
		throw new Error("Codemode worker must not use import.meta");
	}
}

const imageResizeWorkerOutput = resolve(dirname(bedrockLoaderOutput), "image-resize-worker.js");
if (dirname(imageResizeOutput) !== dirname(imageResizeWorkerOutput)) {
	throw new Error("Image resize implementation and worker were emitted into different directories");
}
// getCodemodeWorkerUrl() in config.ts resolves the worker next to its own chunk.
if (dirname(configOutput) !== dirname(bedrockLoaderOutput)) {
	throw new Error("config.ts and the codemode worker were emitted into different directories");
}

for (const [label, metafile, suffix, maxBytes] of [
	["CLI launcher", cliResult.metafile, "/cli.js", 128 * 1024],
	["Background command worker", lazyResult.metafile, "/background-command-worker.js", 64 * 1024],
]) {
	const entry = Object.entries(metafile.outputs).find(([outputPath]) => outputPath.replaceAll("\\", "/").endsWith(suffix));
	if (!entry) throw new Error(`Missing bundled output for ${label}`);
	const [, output] = entry;
	if (output.bytes > maxBytes) {
		throw new Error(`${label} bundle grew to ${output.bytes} bytes (budget ${maxBytes})`);
	}
	const typeboxInputs = Object.keys(output.inputs).filter((inputPath) =>
		inputPath.replaceAll("\\", "/").includes("node_modules/typebox/"),
	);
	if (typeboxInputs.length > 0) {
		throw new Error(`${label} bundle must not include TypeBox: ${typeboxInputs[0]}`);
	}
}

const metafiles = [cliResult.metafile, mainResult.metafile, lazyResult.metafile, codemodeWorkerResult.metafile];
validateExternalImports(metafiles);
// Cache the runtime in this worker only. Setting NODE_COMPILE_CACHE would opt every tool subprocess in.
const cliWorker = `#!/usr/bin/env node
import { createRequire, enableCompileCache } from "node:module";

enableCompileCache();
createRequire(import.meta.url)("./cli-runtime.js");
`;
writeFileSync(join(bundleDir, "cli-worker.js"), cliWorker);
chmodSync(join(bundleDir, "cli.js"), 0o755);
chmodSync(join(bundleDir, "cli-worker.js"), 0o755);
chmodSync(join(bundleDir, "rpc-entry.js"), 0o755);

const files = new Set(metafiles.flatMap((metafile) => Object.keys(metafile.outputs))).size + 1;
const mib = (outputBytes(metafiles) + cliWorker.length) / (1024 * 1024);
console.log(`Built ${relative(repoRoot, bundleDir)} (${files} files, ${mib.toFixed(1)} MiB)`);
