/**
 * Extension loader - loads TypeScript extension modules using jiti.
 *
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as nodeModule from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { MessageOrigin, Provider } from "@earendil-works/pi-ai";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import type { KeyId } from "@earendil-works/pi-tui";
import type { createJiti } from "jiti";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	isBunBinary,
	isBundledNode,
	isBunRuntime,
	runtimePackageDir,
} from "../../config.ts";
import { pinGitImport } from "../../utils/git-checkout.ts";
import { canonicalizePath, pathsEqual, resolvePath } from "../../utils/paths.ts";
import { createEventBus, type EventBus } from "../event-bus.ts";
import type { ExecOptions } from "../exec.ts";
import { execCommand } from "../exec.ts";
import {
	type ImportedExtension,
	LoadedSources,
	rememberExtensionSource,
	type SourceFiles,
	withObservedInputs,
} from "../loaded-sources.ts";
import { type McpServerConfig, McpServerRegistry, validateMcpServerConfig } from "../mcp-servers.ts";
import { getLocalPackageSourceForFile, readPiManifest } from "../pi-manifest.ts";
import type { ProviderAuthFallback } from "../provider-composer.ts";
import {
	BUILTIN_PATH_PREFIX,
	createSourceInfo,
	getResourcePathKey,
	getSyntheticPathSource,
	hasPackageRoot,
	isSyntheticPath,
	ResourcePathCache,
	type SourceInfo,
} from "../source-info.ts";
import { time } from "../timings.ts";
import type { ModelRouteRequest, VirtualModelDefinition } from "../virtual-models.ts";
import { isLocalPackageImport, NativeSourceInputs } from "./native-source-inputs.ts";
import { settledHandler } from "./settled-handler.ts";
import type {
	ContextWithSystemSubscriptionOptions,
	EntryRenderer,
	Extension,
	ExtensionAPI,
	ExtensionFactory,
	ExtensionFlag,
	ExtensionRuntime,
	ExtensionVirtualModel,
	LoadExtensionsResult,
	MarkdownMessageType,
	MarkdownRenderDecoratorFactory,
	MarkdownTransformer,
	MarkdownTransformerOptions,
	MessageRenderer,
	MessageUpdateSubscriptionOptions,
	PendingNamespace,
	ProviderConfig,
	ProviderStreamEventSubscriptionOptions,
	RegisteredCommand,
	ToolDefinition,
	ToolNamespace,
	ToolRendererResolver,
	UsageRecord,
} from "./types.ts";

const require = nodeModule.createRequire(import.meta.url);

const isNodeSeaBinary =
	("sea" in process.features && process.features.sea === true) ||
	process.getBuiltinModule("node:sea")?.isSea() === true;
const isTypeScriptSourceRuntime = !isBunBinary && path.extname(fileURLToPath(import.meta.url)) === ".ts";
const usesEmbeddedModules = isBunBinary || isNodeSeaBinary || isBundledNode;
const usesNativeExtensionImport = !isBunBinary && !isNodeSeaBinary && !isTypeScriptSourceRuntime;

let createJitiPromise: Promise<typeof createJiti> | undefined;

function getCreateJiti(): Promise<typeof createJiti> {
	createJitiPromise ??= (usesEmbeddedModules ? import("./jiti-static-loader.ts") : import("./jiti-loader.ts")).then(
		(module) => module.createJiti,
	);
	return createJitiPromise;
}

let virtualModulesPromise: Promise<Record<string, unknown>> | undefined;

function getVirtualModules(): Promise<Record<string, unknown>> {
	virtualModulesPromise ??= import("./virtual-modules.ts").then((module) => module.VIRTUAL_MODULES);
	return virtualModulesPromise;
}

type NodeExtensionHookMode =
	| { kind: "virtual"; modules: Record<string, unknown> }
	| { kind: "virtual-fallback"; modules: Record<string, unknown> }
	| { kind: "alias"; aliases: Record<string, string> };

interface NodeExtensionHookState {
	registered: boolean;
	generation: number;
	mode?: NodeExtensionHookMode;
	nativeEntry?: AsyncLocalStorage<NativeEntryScope>;
	jitiParents?: Set<string>;
	packageCode?: NativeSourceInputs;
}

interface NativeEntryScope {
	url: string;
	generation: string;
	kind: "native" | "jiti";
	commonJs: boolean;
	module?: NodeJS.Module;
}

interface ExtensionModule extends ImportedExtension {
	nativeEntry?: NativeEntryScope;
	packageRoot?: string;
}

const VIRTUAL_MODULE_URL_PREFIX = "pi-virtual:";
const JS_IDENTIFIER_RE = /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u;
const EXTENSION_HOOK_STATE_KEY = Symbol.for("pi.codingAgent.extensionHookState");
const RELATIVE_JS_SPECIFIER_RE = /^([^?#]+)\.(js|mjs)([?#].*)?$/;
const NATIVE_IMPORT_FALLBACK_CODES = new Set([
	"ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
	"ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING",
	"ERR_UNSUPPORTED_DIR_IMPORT",
	"ERR_UNKNOWN_FILE_EXTENSION",
	"ERR_MODULE_NOT_FOUND",
	"ERR_IMPORT_ATTRIBUTE_MISSING",
	"ERR_REQUIRE_ESM",
]);

function canAttemptNativeExtensionImport(canonicalPath: string): boolean {
	const ext = path.extname(canonicalPath).toLowerCase();
	if (!usesNativeExtensionImport) {
		// In the Node source runtime, Jiti delegates these to Node without a generation in the URL.
		return isTypeScriptSourceRuntime && !isNodeSeaBinary && !isBunRuntime && (ext === ".mjs" || ext === ".cjs");
	}
	if (ext === ".tsx" || ext === ".jsx") {
		return false;
	}
	if ((ext === ".ts" || ext === ".mts" || ext === ".cts") && canonicalPath.split(path.sep).includes("node_modules")) {
		return false;
	}
	return true;
}

function getReloadGeneration(url: string | undefined): string | undefined {
	if (!url?.startsWith("file:") || !url.includes("?")) {
		return undefined;
	}
	try {
		return new URL(url).searchParams.get("piReload") ?? undefined;
	} catch {
		return undefined;
	}
}

function isOutsideNodeModulesFileUrl(url: string): boolean {
	if (!url.startsWith("file:")) {
		return false;
	}
	try {
		return !fileURLToPath(url).split(path.sep).includes("node_modules");
	} catch {
		return false;
	}
}

function withReloadGeneration(resolvedUrl: string, reloadGeneration: string | undefined): string {
	if (!reloadGeneration || !isOutsideNodeModulesFileUrl(resolvedUrl)) {
		return resolvedUrl;
	}
	const parsed = new URL(resolvedUrl);
	if (!parsed.searchParams.has("piReload")) {
		parsed.searchParams.set("piReload", reloadGeneration);
	}
	return parsed.href;
}

function resolveRelativeTsFallback(specifier: string, parentURL: string | undefined): string | undefined {
	if (!parentURL?.startsWith("file:")) {
		return undefined;
	}
	if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
		return undefined;
	}
	const match = RELATIVE_JS_SPECIFIER_RE.exec(specifier);
	if (!match) {
		return undefined;
	}
	let parentPath: string;
	try {
		parentPath = fileURLToPath(parentURL);
	} catch {
		return undefined;
	}
	const parentExt = path.extname(parentPath);
	if (parentExt !== ".ts" && parentExt !== ".mts") {
		return undefined;
	}
	if (parentPath.split(path.sep).includes("node_modules")) {
		return undefined;
	}
	const baseDir = path.dirname(parentPath);
	const jsCandidate = path.resolve(baseDir, `${match[1]}.${match[2]}`);
	if (fs.statSync(jsCandidate, { throwIfNoEntry: false })?.isFile()) {
		return undefined;
	}
	const tsExt = match[2] === "js" ? ".ts" : ".mts";
	const tsCandidate = path.resolve(baseDir, `${match[1]}${tsExt}`);
	if (!fs.statSync(tsCandidate, { throwIfNoEntry: false })?.isFile()) {
		return undefined;
	}
	return `${pathToFileURL(canonicalizePath(tsCandidate)).href}${match[3] ?? ""}`;
}

const alternatePiPackageParentCache = new Map<string, boolean>();

function isAlternatePiPackageParent(parentURL: string | undefined): boolean {
	if (!parentURL?.startsWith("file:")) {
		return false;
	}
	let parentDir: string;
	try {
		parentDir = path.dirname(fileURLToPath(parentURL));
	} catch {
		return false;
	}
	const cached = alternatePiPackageParentCache.get(parentDir);
	if (cached !== undefined) {
		return cached;
	}
	let result = false;
	const manifest = nodeModule.findPackageJSON("./", parentURL);
	if (manifest && path.basename(manifest) === "package.json") {
		try {
			if (fs.statSync(manifest, { throwIfNoEntry: false })?.isFile()) {
				const parsed = JSON.parse(fs.readFileSync(manifest, "utf8")) as { name?: unknown };
				result =
					parsed?.name === "@earendil-works/pi-coding-agent" &&
					!pathsEqual(canonicalizePath(path.dirname(manifest)), runtimePackageDir);
			}
		} catch {
			result = false;
		}
	}
	alternatePiPackageParentCache.set(parentDir, result);
	return result;
}

function getExtensionHookState(): NodeExtensionHookState {
	const proc = process as unknown as Record<symbol, NodeExtensionHookState | undefined>;
	proc[EXTENSION_HOOK_STATE_KEY] ??= { registered: false, generation: -1 };
	return proc[EXTENSION_HOOK_STATE_KEY];
}

// A bare require can resolve to a workspace realpath outside node_modules.
const linkedRequireEntries = new Set<string>();
const cjsLoadGenerations = new Map<string, number>();

function evictCommonJsTree(mod: NodeJS.Module, generation: number): void {
	// An ES module translator can have linked this CommonJS instance without evaluating
	// it yet. Node still needs that exact cache entry when the wrapper evaluates.
	if (!mod.loaded || (cjsLoadGenerations.get(mod.filename) ?? -1) >= generation || require.cache[mod.filename] !== mod)
		return;
	delete require.cache[mod.filename];
	for (const child of mod.children) {
		if (
			path.isAbsolute(child.filename) &&
			!child.filename.split(path.sep).includes("node_modules") &&
			!linkedRequireEntries.has(child.filename)
		)
			evictCommonJsTree(child, generation);
	}
}

/**
 * Map Pi's host packages in Node's native ESM and CommonJS loaders. Jiti delegates `.mjs` and
 * `"type": "module"` `.js` entrypoints and dynamic `import()` calls to Node's native loader,
 * bypassing Jiti's `virtualModules`/`alias` table.
 *
 * In embedded/bundled runtimes (`kind: "virtual"`), short-circuit before `nextResolve` so native
 * ESM/CJS extensions reuse the host's bundled `VIRTUAL_MODULES` even when the host project has
 * `@earendil-works/pi-coding-agent` physically installed in `node_modules` (preventing split
 * class identities and double-loading unbundled `dist/index.js`). In source/unbundled runtimes
 * (`virtual-fallback` / `alias`), try `nextResolve` first and fall back on missing modules (#9863).
 */
function ensureNodeExtensionHooks(mode: NodeExtensionHookMode): void {
	const state = getExtensionHookState();
	state.mode = mode;
	// Bun's node:module omits registerHooks at runtime; guard before property access.
	if (state.registered || isBunRuntime || !("registerHooks" in nodeModule)) {
		return;
	}
	state.registered = true;
	state.packageCode ??= new NativeSourceInputs();
	const code = state.packageCode;
	nodeModule.registerHooks({
		resolve(specifier, context, nextResolve) {
			const current = getExtensionHookState().mode;
			if (!current) {
				return nextResolve(specifier, context);
			}
			const hostModules = current.kind === "alias" ? current.aliases : current.modules;
			if (!Object.hasOwn(hostModules, specifier)) {
				const requiring = context.conditions.includes("require");
				// Native CommonJS can pass the parent's filename URL without its reload query.
				const cjsParentGeneration =
					requiring && context.parentURL && isOutsideNodeModulesFileUrl(context.parentURL)
						? cjsLoadGenerations.get(fileURLToPath(context.parentURL))
						: undefined;
				const entry = state.nativeEntry?.getStore();
				// A dynamic import in a CommonJS factory does not carry its generation in
				// Node's parent URL. Use that factory's own scope, not the latest cache entry.
				const dynamicGeneration =
					!requiring && entry?.commonJs && context.parentURL === entry.url ? entry.generation : undefined;
				const parentGeneration =
					getReloadGeneration(context.parentURL) ?? cjsParentGeneration?.toString() ?? dynamicGeneration;
				const local =
					specifier.startsWith("./") ||
					specifier.startsWith("../") ||
					specifier.startsWith("file:") ||
					path.isAbsolute(specifier);
				if (!local) {
					const resolved = nextResolve(specifier, context);
					if ((parentGeneration || code.tracks(context.parentURL)) && isOutsideNodeModulesFileUrl(resolved.url)) {
						// Package-local imports are part of the extension graph. A # alias may
						// also resolve to an external package, whose instance must stay shared.
						if (
							specifier.startsWith("#") &&
							isLocalPackageImport(specifier, context.parentURL, resolved.url, context.conditions)
						) {
							if (!parentGeneration) code.resolveDelegated(resolved.url, context.parentURL, false);
							return { ...resolved, url: withReloadGeneration(resolved.url, parentGeneration) };
						}
						if (parentGeneration && requiring) linkedRequireEntries.add(fileURLToPath(resolved.url));
					}
					return resolved;
				}
				const reloadGeneration =
					parentGeneration &&
					isOutsideNodeModulesFileUrl(
						path.isAbsolute(specifier)
							? pathToFileURL(specifier).href
							: new URL(specifier, context.parentURL).href,
					)
						? parentGeneration
						: undefined;
				const tsFallbackUrl =
					usesNativeExtensionImport || parentGeneration
						? resolveRelativeTsFallback(specifier, context.parentURL)
						: undefined;
				if (tsFallbackUrl) {
					return {
						url: withReloadGeneration(tsFallbackUrl, reloadGeneration),
						shortCircuit: true,
					};
				}
				const resolved = nextResolve(specifier, context);
				const jitiDelegation =
					context.parentURL !== undefined && state.jitiParents?.has(context.parentURL) === true;
				if (
					jitiDelegation &&
					entry?.kind === "jiti" &&
					resolved.url === entry.url &&
					resolved.format === "module"
				) {
					// A .js ES module selected as the entry reaches Node through Jiti in the
					// source runtime. This exact URL is known, unlike Jiti's dependency requests.
					return { ...resolved, url: withReloadGeneration(resolved.url, entry.generation) };
				}
				const reloadedUrl = withReloadGeneration(resolved.url, reloadGeneration);
				if (
					(jitiDelegation || code.tracks(context.parentURL)) &&
					!getReloadGeneration(reloadedUrl) &&
					isOutsideNodeModulesFileUrl(reloadedUrl)
				) {
					code.resolveDelegated(reloadedUrl, context.parentURL, jitiDelegation);
				}
				return reloadedUrl === resolved.url ? resolved : { ...resolved, url: reloadedUrl };
			}
			if (current.kind === "virtual") {
				// An SDK consumer resolving from another Pi install wants that install's exports.
				if (isAlternatePiPackageParent(context.parentURL)) {
					return nextResolve(specifier, context);
				}
				return {
					url: `${VIRTUAL_MODULE_URL_PREFIX}${encodeURIComponent(specifier)}`,
					shortCircuit: true,
				};
			}
			try {
				const resolved = nextResolve(specifier, context);
				// Keep extensions in an unbundled host on the host's graph instead of double-loading
				// the bundled SDK. Another installation's own exports still take precedence.
				if (
					current.kind === "alias" &&
					(specifier === "@earendil-works/pi-coding-agent/sdk" ||
						specifier === "@earendil-works/pi-coding-agent/headless") &&
					resolved.url.startsWith("file:") &&
					pathsEqual(
						canonicalizePath(fileURLToPath(resolved.url)),
						canonicalizePath(
							path.resolve(
								path.dirname(current.aliases[specifier]),
								"bundle",
								path.basename(current.aliases[specifier]),
							),
						),
					)
				) {
					return {
						url: pathToFileURL(current.aliases[specifier]).href,
						shortCircuit: true,
					};
				}
				return resolved;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") {
					throw error;
				}
			}
			if (current.kind === "virtual-fallback") {
				return {
					url: `${VIRTUAL_MODULE_URL_PREFIX}${encodeURIComponent(specifier)}`,
					shortCircuit: true,
				};
			}
			return {
				url: pathToFileURL(current.aliases[specifier]).href,
				shortCircuit: true,
			};
		},
		load(url, context, nextLoad) {
			if (!url.startsWith(VIRTUAL_MODULE_URL_PREFIX)) {
				const generation = getReloadGeneration(url);
				if (
					(generation === undefined &&
						!code.tracks(url) &&
						!code.currentImport &&
						!state.nativeEntry?.getStore()) ||
					!isOutsideNodeModulesFileUrl(url)
				)
					return nextLoad(url, context);
				// Node keys CommonJS by filename even when the importing ES module uses a fresh URL.
				const filename = fileURLToPath(url);
				code.settleCommonJs(filename);
				// CommonJS inserts its new module before invoking load hooks. Only the
				// ESM loader consults this filename cache after running these hooks.
				const requiring = context.conditions?.includes("require") === true;
				const existing = require.cache[filename];
				if (generation !== undefined && !requiring && existing) {
					evictCommonJsTree(existing, Number(generation));
				}
				const cached = require.cache[filename];
				const loaded = nextLoad(url, context);
				const commonJs = loaded.format === "commonjs" || loaded.format === "commonjs-typescript";
				const scope = state.nativeEntry?.getStore();
				const entry =
					commonJs && scope?.kind === "native" && url === withReloadGeneration(scope.url, scope.generation)
						? scope
						: undefined;
				if (entry) {
					entry.commonJs = true;
				}
				if (commonJs && generation !== undefined) {
					cjsLoadGenerations.set(filename, Math.max(cjsLoadGenerations.get(filename) ?? -1, Number(generation)));
				}
				code.observe(url, filename, loaded.source, commonJs, cached, requiring, entry);
				return loaded;
			}
			const current = getExtensionHookState().mode;
			const specifier = decodeURIComponent(url.slice(VIRTUAL_MODULE_URL_PREFIX.length));
			if (current?.kind !== "virtual" && current?.kind !== "virtual-fallback") {
				return nextLoad(url, context);
			}
			if (!Object.hasOwn(current.modules, specifier)) {
				return nextLoad(url, context);
			}
			const mod = current.modules[specifier] as Record<string, unknown>;
			if (context.conditions?.includes("require")) {
				return {
					format: "commonjs",
					shortCircuit: true,
					source: `module.exports = globalThis.process[globalThis.Symbol.for("pi.codingAgent.extensionHookState")].mode.modules[${JSON.stringify(specifier)}];`,
				};
			}
			const namedExports = Object.keys(mod).filter(
				(key) => key !== "default" && key !== "__piMod" && JS_IDENTIFIER_RE.test(key),
			);
			const exportLine = namedExports.length > 0 ? `export const { ${namedExports.join(", ")} } = __piMod;\n` : "";
			const defaultLine = "default" in mod ? "export default __piMod.default;\n" : "export default __piMod;\n";
			return {
				format: "module",
				shortCircuit: true,
				source: `const __piMod = globalThis.process[globalThis.Symbol.for("pi.codingAgent.extensionHookState")].mode.modules[${JSON.stringify(specifier)}];\n${exportLine}${defaultLine}`,
			};
		},
	});
}

let cachedJitiLoader: { cacheDir: string; instance: ReturnType<typeof createJiti> } | undefined;
let cachedJitiLoaderPromise: { cacheDir: string; promise: Promise<ReturnType<typeof createJiti>> } | undefined;

let bundleVirtualModules: Record<string, unknown> | undefined;

function getBundleVirtualModules(): Record<string, unknown> {
	if (bundleVirtualModules) return bundleVirtualModules;

	const selfDir = path.dirname(fileURLToPath(import.meta.url));
	const bundleDir = path.basename(selfDir) === "chunks" ? path.dirname(selfDir) : selfDir;
	const virtualDir = path.join(bundleDir, "virtual");

	const codingAgentShim = path.join(virtualDir, "coding-agent.js");
	const piAgentCoreShim = path.join(virtualDir, "pi-agent-core.js");
	const piTuiShim = path.join(virtualDir, "pi-tui.js");
	const piAiCompatShim = path.join(virtualDir, "pi-ai-compat.js");
	const piAiModelsShim = path.join(virtualDir, "pi-ai-models.js");
	const piAiOauthShim = path.join(virtualDir, "pi-ai-oauth.js");
	const piAiProvidersAllShim = path.join(virtualDir, "pi-ai-providers-all.js");
	const piAiProvidersOpenaiShim = path.join(virtualDir, "pi-ai-providers-openai.js");
	const piAiProvidersOpenaiCodexShim = path.join(virtualDir, "pi-ai-providers-openai-codex.js");
	const piAiUtilsEstimateShim = path.join(virtualDir, "pi-ai-utils-estimate.js");
	const typeboxShim = path.join(virtualDir, "typebox.js");
	const typeboxCompileShim = path.join(virtualDir, "typebox-compile.js");
	const typeboxValueShim = path.join(virtualDir, "typebox-value.js");

	const entries = {
		typebox: typeboxShim,
		"typebox/compile": typeboxCompileShim,
		"typebox/value": typeboxValueShim,
		"@sinclair/typebox": typeboxShim,
		"@sinclair/typebox/compile": typeboxCompileShim,
		"@sinclair/typebox/value": typeboxValueShim,
		"@earendil-works/pi-agent-core": piAgentCoreShim,
		"@earendil-works/pi-tui": piTuiShim,
		"@earendil-works/pi-tui/primitives": path.join(virtualDir, "pi-tui-primitives.js"),
		"@earendil-works/pi-ai": piAiCompatShim,
		"@earendil-works/pi-ai/compat": piAiCompatShim,
		"@earendil-works/pi-ai/models": piAiModelsShim,
		"@earendil-works/pi-ai/oauth": piAiOauthShim,
		"@earendil-works/pi-ai/providers/all": piAiProvidersAllShim,
		"@earendil-works/pi-ai/providers/openai": piAiProvidersOpenaiShim,
		"@earendil-works/pi-ai/providers/openai-codex": piAiProvidersOpenaiCodexShim,
		"@earendil-works/pi-ai/utils/estimate": piAiUtilsEstimateShim,
		"@earendil-works/pi-coding-agent": codingAgentShim,
		"@earendil-works/pi-coding-agent/sdk": codingAgentShim,
		"@earendil-works/pi-coding-agent/headless": path.join(bundleDir, "headless.js"),
		"@mariozechner/pi-agent-core": piAgentCoreShim,
		"@mariozechner/pi-tui": piTuiShim,
		"@mariozechner/pi-ai": piAiCompatShim,
		"@mariozechner/pi-ai/compat": piAiCompatShim,
		"@mariozechner/pi-ai/models": piAiModelsShim,
		"@mariozechner/pi-ai/oauth": piAiOauthShim,
		"@mariozechner/pi-ai/providers/all": piAiProvidersAllShim,
		"@mariozechner/pi-ai/providers/openai": piAiProvidersOpenaiShim,
		"@mariozechner/pi-ai/providers/openai-codex": piAiProvidersOpenaiCodexShim,
		"@mariozechner/pi-ai/utils/estimate": piAiUtilsEstimateShim,
		"@mariozechner/pi-coding-agent": codingAgentShim,
	};

	const modules: Record<string, unknown> = {};
	for (const [specifier, shimPath] of Object.entries(entries)) {
		Object.defineProperty(modules, specifier, {
			enumerable: true,
			configurable: true,
			get() {
				// Both Node and Jiti must finish loading this shim before either links its exports.
				const loaded = require(shimPath);
				Object.defineProperty(modules, specifier, { value: loaded, enumerable: true, configurable: true });
				return loaded;
			},
		});
	}
	bundleVirtualModules = modules;
	return modules;
}

/**
 * Get aliases for jiti (used in built Node.js mode).
 * In compiled binary mode, virtualModules is used instead.
 */
let _aliases: Record<string, string> | null = null;

function getAliases(): Record<string, string> {
	if (_aliases) return _aliases;

	const selfDir = path.dirname(fileURLToPath(import.meta.url));
	const packageIndex = path.resolve(selfDir, "../..", "index.js");

	const typeboxEntry = require.resolve("typebox");
	const typeboxCompileEntry = require.resolve("typebox/compile");
	const typeboxValueEntry = require.resolve("typebox/value");

	const packagesRoot = path.resolve(selfDir, "../../../../");
	const resolveWorkspaceOrImport = (workspaceRelativePath: string, specifier: string): string => {
		const workspacePath = path.join(packagesRoot, workspaceRelativePath);
		if (fs.existsSync(workspacePath)) {
			return workspacePath;
		}
		return fileURLToPath(import.meta.resolve(specifier));
	};

	const piCodingAgentEntry = packageIndex;
	const piAgentCoreEntry = resolveWorkspaceOrImport("agent/dist/index.js", "@earendil-works/pi-agent-core");
	const piTuiEntry = resolveWorkspaceOrImport("tui/dist/index.js", "@earendil-works/pi-tui");
	// Extensions resolve the pi-ai root to the extension view: the compat
	// entrypoint (a strict superset of the core entrypoint) plus TypeBox's Type,
	// Static and TSchema, so extensions using the old global API and pi-ai's
	// former TypeBox re-exports keep working.
	const piAiCompatEntry = path.resolve(selfDir, "pi-ai-extension-view.js");
	const piAiModelsEntry = resolveWorkspaceOrImport("ai/dist/models.js", "@earendil-works/pi-ai/models");
	const piAiOauthEntry = resolveWorkspaceOrImport("ai/dist/oauth.js", "@earendil-works/pi-ai/oauth");
	const piAiProvidersEntry = resolveWorkspaceOrImport(
		"ai/dist/providers/all.js",
		"@earendil-works/pi-ai/providers/all",
	);
	const piAiProvidersOpenaiEntry = resolveWorkspaceOrImport(
		"ai/dist/providers/openai.js",
		"@earendil-works/pi-ai/providers/openai",
	);
	const piAiProvidersOpenaiCodexEntry = resolveWorkspaceOrImport(
		"ai/dist/providers/openai-codex.js",
		"@earendil-works/pi-ai/providers/openai-codex",
	);
	const piAiUtilsEstimateEntry = resolveWorkspaceOrImport(
		"ai/dist/utils/estimate.js",
		"@earendil-works/pi-ai/utils/estimate",
	);

	_aliases = {
		"@earendil-works/pi-coding-agent/sdk": piCodingAgentEntry,
		"@earendil-works/pi-coding-agent/headless": path.resolve(selfDir, "../..", "headless.js"),
		"@earendil-works/pi-coding-agent": piCodingAgentEntry,
		"@earendil-works/pi-agent-core": piAgentCoreEntry,
		"@earendil-works/pi-tui": piTuiEntry,
		"@earendil-works/pi-tui/primitives": resolveWorkspaceOrImport(
			"tui/dist/primitives.js",
			"@earendil-works/pi-tui/primitives",
		),
		"@earendil-works/pi-ai/providers/all": piAiProvidersEntry,
		"@earendil-works/pi-ai/providers/openai": piAiProvidersOpenaiEntry,
		"@earendil-works/pi-ai/providers/openai-codex": piAiProvidersOpenaiCodexEntry,
		"@earendil-works/pi-ai/utils/estimate": piAiUtilsEstimateEntry,
		"@earendil-works/pi-ai/compat": piAiCompatEntry,
		"@earendil-works/pi-ai/models": piAiModelsEntry,
		"@earendil-works/pi-ai/oauth": piAiOauthEntry,
		"@earendil-works/pi-ai": piAiCompatEntry,
		"@mariozechner/pi-coding-agent": piCodingAgentEntry,
		"@mariozechner/pi-agent-core": piAgentCoreEntry,
		"@mariozechner/pi-tui": piTuiEntry,
		"@mariozechner/pi-ai/providers/all": piAiProvidersEntry,
		"@mariozechner/pi-ai/providers/openai": piAiProvidersOpenaiEntry,
		"@mariozechner/pi-ai/providers/openai-codex": piAiProvidersOpenaiCodexEntry,
		"@mariozechner/pi-ai/utils/estimate": piAiUtilsEstimateEntry,
		"@mariozechner/pi-ai/compat": piAiCompatEntry,
		"@mariozechner/pi-ai/models": piAiModelsEntry,
		"@mariozechner/pi-ai/oauth": piAiOauthEntry,
		"@mariozechner/pi-ai": piAiCompatEntry,
		typebox: typeboxEntry,
		"typebox/compile": typeboxCompileEntry,
		"typebox/value": typeboxValueEntry,
		"@sinclair/typebox": typeboxEntry,
		"@sinclair/typebox/compile": typeboxCompileEntry,
		"@sinclair/typebox/value": typeboxValueEntry,
	};

	return _aliases;
}

type HandlerFn = (...args: unknown[]) => Promise<unknown>;

const contextProjections = new WeakSet<HandlerFn>();
const streamFilters = new WeakMap<HandlerFn, ReadonlySet<string>>();

export function getStreamFilter(handler: HandlerFn): ReadonlySet<string> | undefined {
	return streamFilters.get(handler);
}

export function isContextProjection(handler: HandlerFn): boolean {
	return contextProjections.has(handler);
}

let extensionCache: ExtensionCache | undefined;
let extensionCacheEpoch = 0;

export interface ExtensionCache {
	cwd: string;
	generation: number;
	trackSources: boolean;
	/** The first selected source claims the entry's original group. */
	entries: Map<string, { owner: ImportOwner; group: ImportGroup }>;
	groups: Map<ImportOwner, { shared: ImportGroup; separate?: ImportGroup }>;
}

type ImportOwner = string | undefined;

interface ImportGroup {
	generation: number;
	sources?: LoadedSources;
	imports: Map<string, Promise<ExtensionModule | undefined>>;
}

export function clearExtensionCache(): void {
	extensionCacheEpoch++;
	extensionCache = undefined;
	alternatePiPackageParentCache.clear();
	cachedJitiLoader = undefined;
	cachedJitiLoaderPromise = undefined;
}

function createExtensionCache(cwd: string, trackSources: boolean): ExtensionCache {
	return {
		cwd,
		generation: ++getExtensionHookState().generation,
		trackSources,
		entries: new Map(),
		groups: new Map(),
	};
}

function hasExtensionCacheKey(cache: ExtensionCache, cwd: string, trackSources: boolean): boolean {
	return cache.trackSources === trackSources && pathsEqual(cache.cwd, cwd);
}

/** A successful reload may supersede an older publication for the same key. */
export function stageExtensionCache(cwd: string, trackSources: boolean) {
	const previous = extensionCache;
	const epoch = extensionCacheEpoch;
	const cache = createExtensionCache(cwd, trackSources);
	return {
		cache,
		publish() {
			// Explicit invalidation also matters if the cache was already empty.
			if (extensionCacheEpoch !== epoch) return;
			if (
				extensionCache === previous ||
				(extensionCache &&
					extensionCache.generation < cache.generation &&
					hasExtensionCacheKey(extensionCache, cwd, trackSources))
			) {
				extensionCache = cache;
			}
		},
	};
}

/** Select a generation that can stay pinned through multiple discovery passes. */
export function selectExtensionCache(cwd: string, trackSources: boolean): ExtensionCache {
	const resolvedCwd = resolvePath(cwd);
	if (extensionCache && !hasExtensionCacheKey(extensionCache, resolvedCwd, trackSources)) {
		clearExtensionCache();
	}
	extensionCache ??= createExtensionCache(resolvedCwd, trackSources);
	return extensionCache;
}

/**
 * Create a runtime with throwing stubs for action methods.
 * Runner.bindCore() replaces these with real implementations.
 */
export function createExtensionRuntime(): ExtensionRuntime {
	const notInitialized = () => {
		throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
	};
	const state: { staleMessage?: string } = {};
	const eventBusUnsubscribers = new Set<() => void>();
	const authFallbacks = new Set<{ providerId: string; fallback: ProviderAuthFallback; dispose?: () => void }>();
	let registerAuthFallback: ((providerId: string, fallback: ProviderAuthFallback) => () => void) | undefined;
	const assertActive = () => {
		if (state.staleMessage) {
			throw new Error(state.staleMessage);
		}
	};

	const runtime: ExtensionRuntime = {
		sendMessage: notInitialized,
		sendUserMessage: notInitialized,
		appendEntry: notInitialized,
		appendUsage: notInitialized,
		setSessionName: notInitialized,
		getSessionName: notInitialized,
		setLabel: notInitialized,
		getActiveTools: notInitialized,
		getAllTools: notInitialized,
		getSettings: notInitialized,
		setActiveTools: notInitialized,
		// registerTool() is valid during extension load; refresh is only needed post-bind.
		refreshTools: () => {},
		getCommands: notInitialized,
		setModel: () => Promise.reject(new Error("Extension runtime not initialized")),
		getThinkingLevel: notInitialized,
		setThinkingLevel: notInitialized,
		flagValues: new Map(),
		registerProviderAuthFallback: (providerId, fallback) => {
			const entry = { providerId, fallback, dispose: registerAuthFallback?.(providerId, fallback) };
			authFallbacks.add(entry);
			return () => {
				if (!authFallbacks.delete(entry)) return;
				entry.dispose?.();
			};
		},
		bindProviderAuthFallbacks: (register) => {
			registerAuthFallback = register;
			let changed = false;
			for (const entry of authFallbacks) {
				if (entry.dispose) continue;
				entry.dispose = register(entry.providerId, entry.fallback);
				changed = true;
			}
			return changed;
		},
		pendingProviderRegistrations: [],
		pendingNativeProviderRegistrations: [],
		mcpServers: new McpServerRegistry(),
		pendingNamespaces: new Map(),
		pendingVirtualModelRegistrations: [],
		createContext: notInitialized,
		assertActive,
		invalidate: (message) => {
			if (state.staleMessage) return;
			state.staleMessage =
				message ??
				"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().";
			for (const unsubscribe of eventBusUnsubscribers) unsubscribe();
			eventBusUnsubscribers.clear();
			for (const entry of authFallbacks) entry.dispose?.();
			authFallbacks.clear();
		},
		trackEventBusSubscription: (unsubscribe) => {
			let active = true;
			const trackedUnsubscribe = () => {
				if (!active) return;
				active = false;
				eventBusUnsubscribers.delete(trackedUnsubscribe);
				unsubscribe();
			};
			eventBusUnsubscribers.add(trackedUnsubscribe);
			return trackedUnsubscribe;
		},
		// Nothing can show an error yet. The runner replaces this when it is created.
		reportError: () => {},
		// Pre-bind: queue registrations so bindCore() can flush them once the
		// model registry is available. bindCore() replaces both with direct calls.
		registerProvider: (name, config, extensionPath = "<unknown>") => {
			runtime.pendingProviderRegistrations.push({ name, config, extensionPath });
		},
		registerNativeProvider: (provider, extensionPath = "<unknown>") => {
			runtime.pendingNativeProviderRegistrations.push({ provider, extensionPath });
		},
		unregisterProvider: (name) => {
			runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter((r) => r.name !== name);
			runtime.pendingNativeProviderRegistrations = runtime.pendingNativeProviderRegistrations.filter(
				(r) => r.provider.id !== name,
			);
		},
		registerVirtualModel: (definition, extensionPath = "<unknown>") => {
			runtime.pendingVirtualModelRegistrations.push({ definition, extensionPath });
		},
		unregisterVirtualModel: (provider, id) => {
			runtime.pendingVirtualModelRegistrations = runtime.pendingVirtualModelRegistrations.filter(
				({ definition }) => definition.provider !== provider || definition.id !== id,
			);
		},
	};

	return runtime;
}

/**
 * Create the ExtensionAPI for an extension.
 * Registration methods write to the extension object.
 * Action methods delegate to the shared runtime.
 */
const DEFAULT_MARKDOWN_MESSAGE_TYPES: readonly MarkdownMessageType[] = ["user", "assistant", "assistant-thinking"];
const runtimeFlagNames = new WeakMap<ExtensionRuntime, Set<string>>();

/** The loaded source, rather than the custom type or text of a message, identifies its extension. */
export function extensionMessageOrigin({ path: extensionPath, sourceInfo }: Extension): MessageOrigin {
	let name: string | undefined;
	if (extensionPath.startsWith(BUILTIN_PATH_PREFIX)) {
		name = extensionPath.slice(BUILTIN_PATH_PREFIX.length);
	} else if (isSyntheticPath(extensionPath)) {
		if (/^<inline:\d+>$/.test(extensionPath)) return { kind: "extension" };
		const colon = extensionPath.indexOf(":");
		name = colon < 0 ? undefined : extensionPath.slice(colon + 1, -1);
	} else {
		const base = path.basename(extensionPath, path.extname(extensionPath));
		const packageSource = sourceInfo.packageSource ?? sourceInfo.source;
		const owner = packageSource.startsWith("npm:") ? path.posix.basename(packageSource.slice(4)) : undefined;
		name = base === "index" ? (owner ?? path.basename(path.dirname(extensionPath))) : base;
	}
	return name ? { kind: "extension", name } : { kind: "extension" };
}

function createExtensionAPI(
	extension: Extension,
	runtime: ExtensionRuntime,
	cwd: string,
	eventBus: EventBus,
): { api: ExtensionAPI; commit: () => void; discard: () => void } {
	const flagNames = runtimeFlagNames.get(runtime) ?? new Set<string>();
	runtimeFlagNames.set(runtime, flagNames);
	const pendingFlags = new Map<string, ExtensionFlag>();
	const pendingRuntimeChanges: Array<() => void> = [];
	let state: "loading" | "active" | "failed" = "loading";
	const assertActive = () => {
		if (state === "failed") {
			throw new Error(`Extension "${extension.path}" failed to load and its API is no longer active.`);
		}
		runtime.assertActive();
	};
	const applyRuntimeChange = (change: () => void) => {
		if (state === "loading") pendingRuntimeChanges.push(change);
		else {
			runtime.beforeMutation?.();
			change();
		}
	};
	const clearPending = () => {
		pendingFlags.clear();
		pendingRuntimeChanges.length = 0;
	};
	const commitFlag = (flag: ExtensionFlag) => {
		// Async factories can overlap. Only publish definitions that win ownership.
		if (flagNames.has(flag.name)) return;
		flagNames.add(flag.name);
		extension.flags.set(flag.name, flag);
		if (flag.default !== undefined && !runtime.flagValues.has(flag.name)) {
			runtime.flagValues.set(flag.name, flag.default);
		}
	};

	const api = {
		// Registration methods - write to extension
		on(
			event: string,
			handler: HandlerFn,
			options?: ContextWithSystemSubscriptionOptions &
				MessageUpdateSubscriptionOptions &
				ProviderStreamEventSubscriptionOptions,
		): () => void {
			assertActive();
			const registeredHandler: HandlerFn = (...args) => handler(...args);
			if (event === "context_with_system" && options?.readOnly === true) contextProjections.add(registeredHandler);
			const filter =
				event === "message_update"
					? options?.assistantMessageEventTypes
					: event === "provider_stream_event"
						? options?.providers
						: undefined;
			if (filter?.length) streamFilters.set(registeredHandler, new Set(filter));
			const list = extension.handlers.get(event) ?? [];
			list.push(registeredHandler);
			extension.handlers.set(event, list);
			runtime.onHandlersChanged?.(event, 1);

			return () => {
				const handlers = extension.handlers.get(event);
				if (!handlers) return;
				const handlerIndex = handlers.indexOf(registeredHandler);
				if (handlerIndex === -1) return;
				handlers.splice(handlerIndex, 1);
				if (handlers.length === 0) extension.handlers.delete(event);
				runtime.onHandlersChanged?.(event, -1);
			};
		},

		registerTool(tool: ToolDefinition): void {
			assertActive();
			runtime.beforeMutation?.();
			if (typeof tool.parameters !== "object" || tool.parameters === null || Array.isArray(tool.parameters)) {
				throw new Error(
					`Tool "${tool.name}" registered by extension "${extension.path}" must define an object parameter schema.`,
				);
			}
			extension.tools.set(tool.name, {
				definition: tool,
				sourceInfo: extension.sourceInfo,
			});
			runtime.refreshTools(tool.name);
		},

		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			assertActive();
			runtime.beforeMutation?.();
			if (typeof name !== "string" || name.length === 0) {
				throw new Error(
					`Command registered by extension "${extension.path}" must have a non-empty string name. Use pi.registerCommand("name", { description, handler }).`,
				);
			}
			if (typeof options?.handler !== "function") {
				throw new Error(`Command "/${name}" registered by extension "${extension.path}" must define handler().`);
			}
			extension.commands.set(name, {
				name,
				sourceInfo: extension.sourceInfo,
				...options,
			});
		},

		registerShortcut(
			shortcut: KeyId,
			options: {
				description?: string;
				handler: (ctx: import("./types.ts").ExtensionContext) => Promise<void> | void;
			},
		): void {
			assertActive();
			runtime.beforeMutation?.();
			extension.shortcuts.set(shortcut, {
				shortcut,
				extensionPath: extension.path,
				...options,
				handler: (ctx) =>
					runtime.runWorkingSessionActivity
						? runtime.runWorkingSessionActivity(async () => options.handler(ctx))
						: options.handler(ctx),
			});
		},

		registerFlag(
			name: string,
			options: { description?: string; type: "boolean" | "string"; default?: boolean | string },
		): void {
			assertActive();
			if (flagNames.has(name) || pendingFlags.has(name)) return;
			if (options.default !== undefined && typeof options.default !== options.type) {
				throw new Error(
					`Invalid default for flag "${name}": expected ${options.type}, got ${typeof options.default}`,
				);
			}
			const flag = { ...options, name, extensionPath: extension.path };
			if (state === "loading") {
				pendingFlags.set(name, flag);
			} else {
				commitFlag(flag);
			}
		},

		registerMessageRenderer<T>(customType: string, renderer: MessageRenderer<T>): void {
			assertActive();
			extension.messageRenderers.set(customType, renderer as MessageRenderer);
		},

		registerMarkdownTransformer(transformer: MarkdownTransformer, options?: MarkdownTransformerOptions): void {
			assertActive();
			extension.markdownTransformer = {
				transformer,
				messageTypes: new Set(options?.messageTypes ?? DEFAULT_MARKDOWN_MESSAGE_TYPES),
			};
		},

		registerMarkdownRenderDecorator(createDecorator: MarkdownRenderDecoratorFactory): void {
			assertActive();
			extension.markdownRenderDecorator = createDecorator;
		},

		registerEntryRenderer<T>(customType: string, renderer: EntryRenderer<T>): void {
			assertActive();
			extension.entryRenderers ??= new Map();
			extension.entryRenderers.set(customType, renderer as EntryRenderer);
		},

		registerToolRenderer(resolver: ToolRendererResolver): void {
			assertActive();
			extension.toolRenderers ??= [];
			extension.toolRenderers.push(resolver);
		},

		// Flag access - checks extension registered it, reads from runtime
		getFlag(name: string): boolean | string | undefined {
			assertActive();
			const pending = pendingFlags.get(name);
			if (pending && flagNames.has(name)) return undefined;
			if (!pending && !extension.flags.has(name)) return undefined;
			return runtime.flagValues.get(name) ?? pending?.default;
		},

		resetFlag(name: string): void {
			assertActive();
			if (state === "loading") throw new Error("Cannot reset flags before the extension has loaded.");
			const flag = extension.flags.get(name);
			if (!flag) throw new Error(`Flag "${name}" is not registered by this extension.`);
			runtime.beforeMutation?.();
			if (flag.default === undefined) runtime.flagValues.delete(name);
			else runtime.flagValues.set(name, flag.default);
			runtime.onFlagReset?.(name);
		},

		// Action methods - delegate to shared runtime
		sendMessage(message, options): void {
			assertActive();
			runtime.sendMessage({ ...message, origin: message.origin ?? extensionMessageOrigin(extension) }, options);
		},

		sendUserMessage(content, options): void {
			const origin = options?.origin ?? extensionMessageOrigin(extension);
			if (!options?.onResult) {
				assertActive();
				runtime.sendUserMessage(content, { ...options, origin });
				return;
			}
			// One settlement, even if an accepted turn later fails. Never await the observer in a handler.
			const { promise, resolve } = Promise.withResolvers<Parameters<typeof options.onResult>[0]>();
			void promise.then(options.onResult).catch((error) => {
				runtime.reportError({
					extensionPath: extension.path,
					event: "send_user_message",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			});
			try {
				assertActive();
				runtime.sendUserMessage(content, { ...options, origin, onResult: resolve });
			} catch (error) {
				resolve("rejected");
				throw error;
			}
		},

		appendEntry(customType: string, data?: unknown): void {
			assertActive();
			runtime.appendEntry(customType, data);
		},

		appendUsage(record: UsageRecord): void {
			assertActive();
			runtime.appendUsage(record);
		},

		setSessionName(name: string): void {
			assertActive();
			runtime.setSessionName(name);
		},

		getSessionName(): string | undefined {
			assertActive();
			return runtime.getSessionName();
		},

		setLabel(entryId: string, label: string | undefined): void {
			assertActive();
			runtime.setLabel(entryId, label);
		},

		exec(command: string, args: string[], options?: ExecOptions) {
			assertActive();
			return execCommand(command, args, options?.cwd ?? cwd, options);
		},

		getActiveTools(): string[] {
			assertActive();
			return runtime.getActiveTools();
		},

		getAllTools() {
			assertActive();
			return runtime.getAllTools();
		},

		get getModelToolDeclarations() {
			const read = runtime.getModelToolDeclarations;
			if (!read) return undefined;
			return () => {
				assertActive();
				return read();
			};
		},

		getToolRegistryVersion() {
			assertActive();
			return runtime.getToolRegistryVersion?.() ?? 0;
		},

		registerPendingNamespace(namespace: ToolNamespace, ready: Promise<unknown>) {
			assertActive();
			const entry: PendingNamespace = { namespace, ready: ready.then(() => undefined) };
			runtime.pendingNamespaces.set(namespace.name, entry);
			// A later declaration of the name replaced this one; its end is the later one's. Readers see a failure.
			const end = () => {
				if (runtime.pendingNamespaces.get(namespace.name) === entry)
					runtime.pendingNamespaces.delete(namespace.name);
			};
			entry.ready.then(end, end);
		},

		getPendingNamespaces() {
			assertActive();
			return [...runtime.pendingNamespaces.values()];
		},

		getSettings() {
			assertActive();
			return runtime.getSettings();
		},

		setActiveTools(toolNames: string[]): void {
			assertActive();
			runtime.setActiveTools(toolNames);
		},

		getCommands() {
			assertActive();
			return runtime.getCommands();
		},

		setModel(model) {
			assertActive();
			return runtime.setModel(model);
		},

		getThinkingLevel() {
			assertActive();
			return runtime.getThinkingLevel();
		},

		setThinkingLevel(level) {
			assertActive();
			runtime.setThinkingLevel(level);
		},

		registerProvider(providerOrName: Provider | string, config?: ProviderConfig) {
			assertActive();
			if (typeof providerOrName === "string") {
				if (!config) throw new Error("Provider config is required when registering by name");
				applyRuntimeChange(() => runtime.registerProvider(providerOrName, config, extension.path));
				return;
			}
			applyRuntimeChange(() => runtime.registerNativeProvider(providerOrName, extension.path));
		},

		unregisterProvider(name: string) {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterProvider(name, extension.path));
		},

		registerProviderAuthFallback(providerId: string, fallback: ProviderAuthFallback) {
			assertActive();
			let active = true;
			let dispose: (() => void) | undefined;
			applyRuntimeChange(() => {
				if (active) dispose = runtime.registerProviderAuthFallback(providerId, fallback);
			});
			return () => {
				if (!active) return;
				runtime.beforeMutation?.();
				active = false;
				dispose?.();
			};
		},

		registerMcpServer(name: string, config: McpServerConfig) {
			assertActive();
			const validated = validateMcpServerConfig(name, config);
			if (typeof validated === "string") {
				throw new Error(`Invalid MCP server registered by extension "${extension.path}": ${validated}`);
			}
			const owner = runtime.mcpServers.get(name)?.extensionPath;
			if (owner !== undefined && owner !== extension.path) {
				throw new Error(`MCP server "${name}" is already registered by extension "${owner}"`);
			}
			// Names that differ only in `-` and `_` would share a namespace.
			const clash = runtime.mcpServers
				.list()
				.find((server) => server.name !== name && mcpNamespace(server.name) === mcpNamespace(name));
			if (clash) throw new Error(`MCP server "${name}" conflicts with registered server "${clash.name}"`);
			const server = { name, config: structuredClone(validated), extensionPath: extension.path };
			applyRuntimeChange(() => runtime.mcpServers.register(server));
		},

		unregisterMcpServer(name: string) {
			assertActive();
			applyRuntimeChange(() => runtime.mcpServers.unregister(name, extension.path));
		},

		getMcpServers() {
			assertActive();
			return runtime.mcpServers.list();
		},

		registerVirtualModel<TState>(model: ExtensionVirtualModel<TState>) {
			assertActive();
			// Routing runs after the runner binds, so the context is created per request. The state
			// comes from the session branch that this router wrote.
			const definition: VirtualModelDefinition = {
				...model,
				route: (request) => model.route(request as ModelRouteRequest<TState>, runtime.createContext()),
			};
			applyRuntimeChange(() => runtime.registerVirtualModel(definition, extension.path));
		},

		unregisterVirtualModel(provider: string, id: string) {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterVirtualModel(provider, id));
		},

		events: {
			emit(channel, data) {
				assertActive();
				eventBus.emit(channel, data);
			},
			on(channel, handler) {
				assertActive();
				// Report a throwing handler like other extension errors. The event bus would print it with
				// console.error, which draws over the interactive TUI (#11264).
				const reportingHandler = async (data: unknown) => {
					try {
						await settledHandler.exit(handler, data);
					} catch (error) {
						runtime.reportError({
							extensionPath: extension.path,
							event: `events:${channel}`,
							error: error instanceof Error ? error.message : String(error),
							stack: error instanceof Error ? error.stack : undefined,
						});
					}
				};
				const off = eventBus.on(channel, reportingHandler);
				const unsubscribe = runtime.trackEventBusSubscription(() => {
					extension.factorySubscriptions?.delete(unsubscribe);
					off();
				});
				if (state === "loading") {
					extension.factorySubscriptions ??= new Set();
					extension.factorySubscriptions.add(unsubscribe);
				}
				return unsubscribe;
			},
		},
	} as ExtensionAPI;

	return {
		api,
		commit: () => {
			if (state !== "loading") return;
			runtime.assertActive();
			for (const apply of pendingRuntimeChanges) apply();
			for (const flag of pendingFlags.values()) commitFlag(flag);
			state = "active";
			clearPending();
		},
		discard: () => {
			if (state !== "loading") return;
			state = "failed";
			for (const unsubscribe of extension.factorySubscriptions ?? []) unsubscribe();
			clearPending();
		},
	};
}

function shouldFallbackToJiti(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	if ("code" in error && typeof error.code === "string" && NATIVE_IMPORT_FALLBACK_CODES.has(error.code)) return true;
	if (!("name" in error && error.name === "SyntaxError" && "stack" in error && typeof error.stack === "string")) {
		return false;
	}
	// Retry only errors originating in Node's compiler or linker. Evaluation frames can
	// appear below either kind of error and disappear entirely after a top-level await.
	const firstFrame = /^\s+at (.+)$/m.exec(error.stack)?.[1] ?? "";
	return /^(?:compileSourceTextModule|wrapSafe|\S*instantiate\S*|ModuleJobSync\.runSync) \(node:internal\/modules\//i.test(
		firstFrame,
	);
}

async function getJitiLoader(): Promise<ReturnType<typeof createJiti>> {
	const cacheRoot = process.env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), ".cache");
	const fsCache = path.join(cacheRoot, "pi", "jiti");
	if (cachedJitiLoader?.cacheDir === fsCache) {
		return cachedJitiLoader.instance;
	}
	if (cachedJitiLoaderPromise?.cacheDir === fsCache) {
		return cachedJitiLoaderPromise.promise;
	}

	const promise = (async () => {
		const createJitiImpl = await getCreateJiti();
		const mode = await extensionHookMode();
		ensureNodeExtensionHooks(mode);

		const instance = createJitiImpl(import.meta.url, {
			fsCache,
			moduleCache: false,
			...(mode.kind === "alias"
				? { alias: mode.aliases }
				: mode.kind === "virtual"
					? { virtualModules: mode.modules, tryNative: false }
					: { virtualModules: mode.modules, tsconfigPaths: true }),
		});
		cachedJitiLoader = { cacheDir: fsCache, instance };
		return instance;
	})();

	cachedJitiLoaderPromise = { cacheDir: fsCache, promise };
	try {
		return await promise;
	} catch (error) {
		if (cachedJitiLoaderPromise?.promise === promise) {
			cachedJitiLoaderPromise = undefined;
		}
		throw error;
	}
}

function extensionHookMode(): NodeExtensionHookMode | Promise<NodeExtensionHookMode> {
	// Bundled Node shares lazy shim getters with Jiti. Compiled Bun/SEA binaries use embedded modules.
	if (isBundledNode) return { kind: "virtual", modules: getBundleVirtualModules() };
	if (usesEmbeddedModules || isTypeScriptSourceRuntime) {
		return getVirtualModules().then((modules) => ({
			kind: usesEmbeddedModules ? "virtual" : "virtual-fallback",
			modules,
		}));
	}
	return { kind: "alias", aliases: getAliases() };
}

/** Runs the import of an extension's code and returns its factory and on-disk baseline. */
function nativeExtensionFactory(exported: unknown, commonJs: boolean): ExtensionFactory | undefined {
	// Node exposes module.exports as the namespace default. Its "module.exports" marker is absent on Node 22.
	if (commonJs && typeof exported === "object" && exported !== null && "default" in exported) {
		exported = exported.default;
	}
	return typeof exported === "function" ? (exported as ExtensionFactory) : undefined;
}

async function loadExtensionModule(
	extensionPath: string,
	generation: number,
	group?: ImportGroup,
	source?: SourceFiles,
	key = extensionPath,
): Promise<ExtensionModule | undefined> {
	const cached = group?.imports.get(key);
	if (cached) {
		const imported = await cached;
		const alias = source && group?.sources ? group.sources.forAlias(imported, source) : imported;
		return alias !== imported && imported ? { ...imported, ...alias } : imported;
	}

	let nativeEntry: NativeEntryScope | undefined;
	const state = getExtensionHookState();
	if (!isBunRuntime) {
		state.packageCode ??= new NativeSourceInputs();
	}
	const code = state.packageCode;
	const importFactory = async (): Promise<ExtensionFactory | undefined> => {
		const canonicalPath = pinGitImport(extensionPath);
		if (!isBunRuntime) state.nativeEntry ??= new AsyncLocalStorage();
		const url = pathToFileURL(canonicalPath).href;
		if (canAttemptNativeExtensionImport(canonicalPath)) {
			ensureNodeExtensionHooks(await extensionHookMode());
			// Even the first generation needs an owner for its CommonJS dependency edges.
			const targetUrl = `${url}?piReload=${generation}`;
			try {
				const entry: NativeEntryScope = { url, generation: String(generation), kind: "native", commonJs: false };
				const loaded = await (state.nativeEntry
					? state.nativeEntry.run(entry, () => import(targetUrl))
					: import(targetUrl));
				if (entry.commonJs) {
					nativeEntry = entry;
				}
				// An already evaluated import can skip the hook; only the same exports
				// object can establish CommonJS identity in that case.
				const commonJs = entry.commonJs || require.cache[canonicalPath]?.exports === loaded.default;
				return nativeExtensionFactory(loaded.default, commonJs);
			} catch (error) {
				if (!shouldFallbackToJiti(error)) {
					throw error;
				}
			}
		}

		const jiti = await getJitiLoader();
		if (!state.jitiParents && (!usesEmbeddedModules || isBundledNode)) {
			state.jitiParents = new Set([import.meta.resolve("jiti"), pathToFileURL(require.resolve("jiti")).href]);
		}
		const entry: NativeEntryScope = { url, generation: String(generation), kind: "jiti", commonJs: false };
		const jitiImport = () => jiti.import(canonicalPath, { default: true });
		const module = await (state.nativeEntry ? state.nativeEntry.run(entry, jitiImport) : jitiImport());
		nativeEntry = entry;
		return typeof module === "function" ? (module as ExtensionFactory) : undefined;
	};
	const packageRoot = source?.kind === "package" && code ? canonicalizePath(source.path) : undefined;
	let inputs: ReadonlyMap<string, string> = new Map();
	const importPackageFactory =
		packageRoot !== undefined && code
			? async () => {
					const captured = await code.capture(packageRoot, importFactory, () => nativeEntry?.module);
					inputs = captured.inputs;
					return captured.result;
				}
			: importFactory;
	const loaded = (
		source && group?.sources
			? group.sources.import(source, importPackageFactory, packageRoot !== undefined ? () => inputs : undefined)
			: importFactory().then((factory) => (factory ? { factory } : undefined))
	).then((imported) => (imported ? { ...imported, nativeEntry, packageRoot } : imported));
	group?.imports.set(key, loaded);
	try {
		const result = await loaded;
		if (!result) group?.imports.delete(key);
		return result;
	} catch (error) {
		group?.imports.delete(key);
		throw error;
	}
}

/**
 * Create an Extension object with empty collections.
 */
function createExtension(extensionPath: string, resolvedPath: string): Extension {
	const source = getSyntheticPathSource(extensionPath) ?? "local";
	const baseDir = isSyntheticPath(extensionPath) ? undefined : path.dirname(resolvedPath);

	return {
		path: extensionPath,
		resolvedPath,
		sourceInfo: createSourceInfo(extensionPath, {
			source,
			scope: "temporary",
			origin: "top-level",
			baseDir,
			packageSource: baseDir ? getLocalPackageSourceForFile(resolvedPath) : undefined,
		}),
		handlers: new Map(),
		tools: new Map(),
		messageRenderers: new Map(),
		entryRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

// Factories and loaders can come from different compiled package entrypoints.
const baseToolWrapperKey = Symbol.for("@earendil-works/pi-coding-agent.toolExecutionWrappers");
type WrapperRegistration = { [baseToolWrapperKey]?: Extension["wrapBaseToolDefinition"] };

export function registerBaseToolWrapper(
	pi: ExtensionAPI & WrapperRegistration,
	wrap: (definition: ToolDefinition) => ToolDefinition,
): void {
	pi[baseToolWrapperKey] = wrap;
}

async function initializeExtension(
	factory: ExtensionFactory,
	extensionPath: string,
	resolvedPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
): Promise<Extension> {
	const extension = createExtension(extensionPath, resolvedPath);
	if (factory.supportsLiveSteering === true) extension.supportsLiveSteering = true;
	const load = createExtensionAPI(extension, runtime, cwd, eventBus);
	try {
		await factory(load.api);
		const api: ExtensionAPI & WrapperRegistration = load.api;
		const baseToolWrapper = api[baseToolWrapperKey];
		if (baseToolWrapper) {
			extension.wrapBaseToolDefinition = baseToolWrapper;
		}
		load.commit();
	} catch (error) {
		load.discard();
		throw error;
	}
	time(`${extensionPath} factory`, "extensions");
	return extension;
}

/**
 * Create an Extension from an inline factory function.
 */
export async function loadExtensionFromFactory(
	factory: ExtensionFactory,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	extensionPath = "<inline>",
): Promise<Extension> {
	const resolvedCwd = resolvePath(cwd);
	return initializeExtension(factory, extensionPath, extensionPath, resolvedCwd, eventBus, runtime);
}

/**
 * Load extensions from paths.
 */
async function loadExtensionsInternal(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
	loadModule?: (resolvedPath: string) => Promise<ExtensionModule | undefined>,
): Promise<LoadExtensionsResult> {
	const extensions: Extension[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const warnings: Array<{ path: string; warning: string }> = [];
	if (!loadModule) {
		const generation = ++getExtensionHookState().generation;
		loadModule = (resolvedPath) => loadExtensionModule(resolvedPath, generation);
	}
	const resolvedCwd = resolvePath(cwd);
	const resolvedEventBus = eventBus ?? createEventBus();
	const resolvedRuntime = runtime ?? createExtensionRuntime();

	for (const extPath of paths) {
		try {
			const resolvedPath = resolvePath(extPath, resolvedCwd);
			const imported = await loadModule(resolvedPath);
			time(`${extPath} module import`, "extensions");
			if (!imported) {
				errors.push({ path: extPath, error: `Extension does not export a valid factory function: ${extPath}` });
				continue;
			}
			const initialize = () =>
				initializeExtension(
					imported.factory,
					extPath,
					resolvedPath,
					resolvedCwd,
					resolvedEventBus,
					resolvedRuntime,
				);
			const state = getExtensionHookState();
			const code = state.packageCode;
			const nativeEntry = imported.nativeEntry;
			const initializeNative = () =>
				nativeEntry && state.nativeEntry ? state.nativeEntry.run(nativeEntry, initialize) : initialize();
			const captured =
				code && imported.packageRoot !== undefined
					? await code.capture(imported.packageRoot, initializeNative, () => nativeEntry?.module)
					: undefined;
			const extension = captured?.result ?? (await initializeNative());
			if (imported.source) {
				rememberExtensionSource(
					extension,
					captured ? withObservedInputs(imported.source, captured.inputs) : imported.source,
				);
			}
			extensions.push(extension);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			errors.push({ path: extPath, error: `Failed to load extension: ${message}` });
		}
	}

	return {
		extensions,
		errors,
		warnings,
		runtime: resolvedRuntime,
	};
}

export async function loadExtensions(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
): Promise<LoadExtensionsResult> {
	return loadExtensionsInternal(paths, cwd, eventBus, runtime);
}

/**
 * Load extensions and keep their imported code for later loads in this process, until
 * `clearExtensionCache()`. In-flight imports and their source baselines stay with their generation
 * even if another loader switches directories.
 */
export async function loadExtensionsCached(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
	sourceInfoForPath?: (path: string) => SourceInfo | undefined,
	cache = selectExtensionCache(cwd, sourceInfoForPath !== undefined),
): Promise<LoadExtensionsResult> {
	type Entry = { path: string; key: string; info: SourceInfo | undefined };
	const keys = new ResourcePathCache();
	const byOwner = new Map<ImportOwner, Entry[]>();
	for (const path of paths) {
		const resolved = resolvePath(path, cache.cwd);
		const info = sourceInfoForPath?.(resolved);
		const owner = hasPackageRoot(info) ? keys.key(info.baseDir) : undefined;
		const entries = byOwner.get(owner) ?? [];
		entries.push({ path: resolved, key: keys.key(resolved), info });
		byOwner.set(owner, entries);
	}
	const newGroup = (generation: number): ImportGroup => ({
		generation,
		sources: cache.trackSources ? new LoadedSources() : undefined,
		imports: new Map(),
	});
	const byGroup = new Map<ImportGroup, Entry[]>();
	for (const [owner, entries] of byOwner) {
		let groups = cache.groups.get(owner);
		if (!groups) {
			groups = { shared: newGroup(cache.generation) };
			cache.groups.set(owner, groups);
		}
		const conflicts = entries.some(({ key }) => {
			const first = cache.entries.get(key);
			return first && first.owner !== owner;
		});
		if (conflicts) groups.separate ??= newGroup(++getExtensionHookState().generation);
		for (const entry of entries) {
			const first = cache.entries.get(entry.key);
			// Conflicting loose entries must not move any unrelated loose entry. New entries from
			// a single package can share its alternate generation with the conflicting entries.
			const group =
				first && first.owner === owner
					? first.group
					: ((first || owner !== undefined) && groups.separate) || groups.shared;
			if (!first) cache.entries.set(entry.key, { owner, group });
			const grouped = byGroup.get(group) ?? [];
			grouped.push(entry);
			byGroup.set(group, grouped);
		}
	}
	const imports = new Map<string, { group: ImportGroup; source: SourceFiles | undefined; key: string }>();
	for (const [group, entries] of byGroup) {
		const files = group.sources?.forEntries(entries);
		if (files) group.sources?.prime(files.values());
		for (const { path, key } of entries) {
			imports.set(path, { group, source: files?.get(path), key });
		}
	}
	return loadExtensionsInternal(paths, cache.cwd, eventBus, runtime, (resolvedPath) => {
		const { group, source, key } = imports.get(resolvedPath)!;
		return loadExtensionModule(resolvedPath, group.generation, group, source, key);
	});
}

function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js");
}

/**
 * Resolve extension entry points from a directory.
 *
 * Checks for:
 * 1. package.json with "pi.extensions" field -> returns declared paths
 * 2. index.ts or index.js -> returns the index file
 *
 * Returns resolved paths or null if no entry points found.
 */
function resolveExtensionEntries(dir: string): string[] | null {
	// Check for package.json with "pi" field first
	const packageJsonPath = path.join(dir, "package.json");
	if (fs.existsSync(packageJsonPath)) {
		const manifest = readPiManifest(packageJsonPath);
		if (manifest?.extensions?.length) {
			const entries: string[] = [];
			for (const extPath of manifest.extensions) {
				const resolvedExtPath = path.resolve(dir, extPath);
				if (fs.existsSync(resolvedExtPath)) {
					entries.push(resolvedExtPath);
				}
			}
			if (entries.length > 0) {
				return entries;
			}
		}
	}

	// Check for index.ts or index.js
	const indexTs = path.join(dir, "index.ts");
	const indexJs = path.join(dir, "index.js");
	if (fs.existsSync(indexTs)) {
		return [indexTs];
	}
	if (fs.existsSync(indexJs)) {
		return [indexJs];
	}

	return null;
}

/**
 * Discover extensions in a directory.
 *
 * Discovery rules:
 * 1. Direct files: `extensions/*.ts` or `*.js` → load
 * 2. Subdirectory with index: `extensions/* /index.ts` or `index.js` → load
 * 3. Subdirectory with package.json: `extensions/* /package.json` with "pi" field → load what it declares
 *
 * No recursion beyond one level. Complex packages must use package.json manifest.
 */
function discoverExtensionsInDir(dir: string): string[] {
	if (!fs.existsSync(dir)) {
		return [];
	}

	const discovered: string[] = [];

	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true });

		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);

			// 1. Direct files: *.ts or *.js
			if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
				discovered.push(entryPath);
				continue;
			}

			// 2 & 3. Subdirectories
			if (entry.isDirectory() || entry.isSymbolicLink()) {
				const entries = resolveExtensionEntries(entryPath);
				if (entries) {
					discovered.push(...entries);
				}
			}
		}
	} catch {
		return [];
	}

	return discovered;
}

/**
 * Discover and load extensions from standard locations.
 */
export async function discoverAndLoadExtensions(
	configuredPaths: string[],
	cwd: string,
	agentDir: string = getAgentDir(),
	eventBus?: EventBus,
): Promise<LoadExtensionsResult> {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const allPaths: string[] = [];
	const seen = new Set<string>();

	const addPaths = (paths: string[]) => {
		for (const p of paths) {
			const pathKey = getResourcePathKey(p);
			if (!seen.has(pathKey)) {
				seen.add(pathKey);
				allPaths.push(p);
			}
		}
	};

	// 1. Project-local extensions: cwd/${CONFIG_DIR_NAME}/extensions/
	const localExtDir = path.join(resolvedCwd, CONFIG_DIR_NAME, "extensions");
	addPaths(discoverExtensionsInDir(localExtDir));

	// 2. Global extensions: agentDir/extensions/
	const globalExtDir = path.join(resolvedAgentDir, "extensions");
	addPaths(discoverExtensionsInDir(globalExtDir));

	// 3. Explicitly configured paths
	for (const p of configuredPaths) {
		const resolved = resolvePath(p, resolvedCwd);
		if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
			// Check for package.json with pi manifest or index.ts
			const entries = resolveExtensionEntries(resolved);
			if (entries) {
				addPaths(entries);
				continue;
			}
			// No explicit entries - discover individual files in directory
			addPaths(discoverExtensionsInDir(resolved));
			continue;
		}

		addPaths([resolved]);
	}

	return loadExtensions(allPaths, resolvedCwd, eventBus);
}
