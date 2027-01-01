#!/usr/bin/env node
/**
 * Entry points are cost contracts.
 *
 * A package's `exports` map is the only place that says which modules are public, and one stray
 * `export *` can silently make a narrow entry drag an entire barrel: importing a 1-file pure
 * function through a barrel costs ~37 MB of evaluated module graph, and nothing fails until someone
 * measures a process. This walks the value-import graph of every declared entry point and enforces a
 * budget per entry, so that regression fails at commit time instead.
 *
 * Only value imports count. `import type` / `export type` are erased before Node sees them.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { findPackageJSON, isBuiltin, registerHooks } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getPublicWorkspacePackages } from "./release-packages.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Let Node resolve workspace subpaths and conditional exports, including source-only aliases.
const WORKSPACE = new Map(
	getPublicWorkspacePackages(resolve(ROOT, "packages")).map(({ name, directory }) => [name, directory]),
);
registerHooks({
	resolve(specifier, context, nextResolve) {
		return nextResolve(specifier, { ...context, conditions: [...context.conditions, "source"] });
	},
});

const headless = {
	forbid: [
		"modes/interactive/",
		"packages/tui/src/index.ts",
		"packages/tui/src/components/markdown.ts",
		"utils/syntax-highlight.ts",
		"cli/session-picker.ts",
		"cli/startup-ui.ts",
		"core/export-html/",
		"core/package-manager.ts",
		"package-manager-cli.ts",
		"utils/fork-update.ts",
		"utils/windows-self-update.ts",
	],
	forbidExternal: ["@google/genai", "highlight.js", "marked", "marked-cjk-friendly"],
};

/**
 * Budgets are deliberate. Entries with no budget remain unbounded; each listed entry states the
 * graph it is allowed to reach.
 */
const BUDGETS = {
	"packages/schema": {
		// The format checks (vendored from TypeBox, about 40 KB) load only through ./formats.
		".": { maxFiles: 11, forbid: ["schema/src/formats/"] },
	},
	"packages/tui": {
		// Pure byte-level EXIF orientation reader shared by pi-tui and coding-agent's image-resize worker.
		"./exif-orientation": {
			maxFiles: 1,
			forbid: ["packages/tui/src/index.ts", "packages/tui/src/terminal-image.ts"],
		},
	},
	"packages/ai": {
		// Provider adapters are loaded on demand; the root reaches only the lazy factory and
		// pure zero-SDK catalog normalizers shared by coding-agent and Roam remote catalog overlays.
		// Model operations share the dependency-free Gemini family parser with replay and video.
		// Sender validation and request projection share one dependency-free module.
		".": {
			maxFiles: 92,
			forbid: ["packages/ai/src/api/"],
			allow: [
				"packages/ai/src/api/lazy.ts",
				"packages/ai/src/api/anthropic-catalog.ts",
				"packages/ai/src/api/cloudflare.ts",
				"packages/ai/src/api/google-catalog.ts",
				"packages/ai/src/api/kimi.ts",
				"packages/ai/src/api/openai-catalog.ts",
				"packages/ai/src/api/zai-catalog.ts",
			],
		},
		"./models": {
			// Request telemetry reaches pi-ai's telemetry.ts and pi-telemetry's root (index, noop, metrics, memory).
			// Request identity reaches utils/identity.ts and its version constant.
			// Normalizing requests reaches utils/message-origin.ts to project sender attribution.
			maxFiles: 22,
			forbid: ["providers/", "models.generated.ts", "index.ts", "utils/validation.ts", "utils/string-enum.ts"],
			allow: ["packages/telemetry/src/index.ts"],
		},
		"./utils/*": {
			maxFiles: 3,
			forbid: ["providers/", "api/", "index.ts"],
			overrides: {
				// Replay and estimates share Gemini routing, native video provenance and document limits.
				"./utils/google-video": { maxFiles: 4, forbid: ["providers/", "api/", "index.ts"] },
				"./utils/model-operations": { maxFiles: 4, forbid: ["providers/", "api/", "index.ts"] },
				"./utils/transform-messages": { maxFiles: 5, forbid: ["providers/", "api/", "index.ts"] },
				// Match provider video defaults through google-video, video and request-limits. Context budgets
				// reuse transcript and model-operations (models-error and diagnostics), never the model registry.
				// The same attribution renderer prices sender labels on messages not yet normalized.
				"./utils/estimate": { maxFiles: 14, forbid: ["providers/", "api/", "index.ts", "/models.ts"] },
				// Tool argument validation runs on pi-schema: its validator, coercion and format checks (the checks TypeBox's
				// validator ran by default). TypeBox, an external package, was not counted before.
				"./utils/validation": { maxFiles: 43, forbid: ["providers/", "api/", "packages/ai/src/index.ts"] },
				// Request retries stop on the provider-limit errors that assistant-turn retries stop on (retry.ts with its
				// abort and sleep helpers), matched in the error text callers report (error-body.ts with its text helper),
				// and report failed HTTP responses' headers (headers.ts).
				"./utils/provider-retry": { maxFiles: 7, forbid: ["providers/", "api/", "index.ts"] },
			},
		},
	},
	"packages/mcp": {
		// The config schema's builders load only through ./config-schema: the root imports its types, never its values.
		// The root's 18 files: the client, its transports and protocol, the config validator, and the tool helpers.
		".": { maxFiles: 18, forbid: ["packages/schema/src/", "mcp/src/config-schema.ts"] },
	},
	"packages/codemode": {
		// Node and Bun users never load the Cloudflare entry, which imports the `cloudflare:workers` built-in.
		".": { maxFiles: 13, forbid: ["codemode/src/cloudflare.ts"] },
		// Hosts can read store limits without assembling the VM prelude.
		"./store-limits": { maxFiles: 1 },
		// Runtimes without Node built-ins (Workers, browsers) import these; neither may reach the worker-thread host
		// or the file-based wasm loader.
		"./portable": {
			maxFiles: 9,
			forbid: ["codemode/src/index.ts", "runtime/host.ts", "runtime/worker.ts", "codemode/src/wasm.ts"],
		},
		"./cloudflare": {
			maxFiles: 10,
			forbid: ["codemode/src/index.ts", "runtime/host.ts", "runtime/worker.ts", "codemode/src/wasm.ts"],
		},
	},
	"packages/durable": {
		".": {
			// Tool argument validation reaches pi-schema (validator, coercion and format checks; 40 files that replace
			// TypeBox, which this walk did not count); provider-session creation reaches pi-ai's lean UUID utility; the
			// memory and SQLite storages share scan order and cursor handling. Values from Chord's root (copyJson,
			// replicatedState) reach its host runtime through the root barrel. Chord's context reaches pi-telemetry's root
			// (index, noop, metrics, memory) for its NOOP telemetry default; harness/telemetry.ts is Durable's schema.
			// The fork's target-model estimates replay signatures through ai/utils/transform-messages.ts.
			// Provider request hooks mark the wrapped fetch via ai/utils/transport-fetch.ts.
			// Shared retry backoff reaches the lean ai/utils/sleep.ts and abort.ts helpers, not the AI barrel.
			// The Harness's request identity reaches pi-ai's utils/identity.ts and its version constant. Partial commits
			// parse streamed tool-call arguments with pi-ai's utils/streaming-json.ts (and its json-parse.ts) to append what
			// argument strings grew by (harness/partial-changes.ts). Chord's watches fold pending ops with Delta's
			// pending queue (delta/pending.ts). `registryReader` (harness/registry-reader.ts) reads a Chord v2 registry
			// value through type-only imports. The Session caches hot Storage reads (session/cached-storage.ts) and keeps
			// each conversation's newest entry and head marker (session/conversation-tails.ts). Group commit sends batches
			// through `commit()`, or one `commit()` each (storage/commit-batch.ts), from a writer off the Session line
			// (session/writer.ts) that gates reads by the keys of unpublished writes (session/keys.ts).
			// External blobs, request media fitting, and resumable uploads reach the portable pi-ai media helpers.
			// Cross-model compaction uses pi-ai/provider-summary.ts directly, without the AI barrel.
			// The shared stay_silent name and tool helper add one module to the existing graph.
			// Input validation and request budgets share pi-ai's dependency-free message-origin module.
			maxFiles: 149,
			forbid: [
				"packages/ai/src/index.ts",
				"packages/ai/src/utils/string-enum.ts",
				// The image processors (WebAssembly) load only through `./images` and `./images/pi-images`.
				"packages/durable/src/images/",
			],
		},
		// The file tools reach their environment helpers (including `read-json.ts` and `missing-path.ts`) and the
		// Harness definitions they need, not the Harness itself, and pi-schema's root for their schema builders
		// (11 files; its format checks stay out).
		// Ranged reads add the blob contract, container walkers, and provider-specific media limits.
		// Search bounds reach a dependency-free command option scanner.
		"./tools": { maxFiles: 44, forbid: ["packages/durable/src/images/", "packages/schema/src/formats/"] },
		"./tools/search-bounds": {
			maxFiles: 2,
			forbid: [
				"packages/durable/src/images/",
				"packages/durable/src/env/",
				"packages/durable/src/harness/",
				"packages/durable/src/index.ts",
			],
		},
		"./tools/stay-silent": {
			maxFiles: 13,
			forbid: ["packages/durable/src/harness/harness.ts", "packages/schema/src/formats/"],
		},
		// pi-images' processor (6 files, 7 for the Workers entry): the shared policy and the header readers, never
		// Photon's processor, whose 1.9 MB wasm a Workers bundle of `/images/pi-images/cloudflare` would otherwise carry.
		"./images/pi-images": {
			maxFiles: 6,
			forbid: ["packages/durable/src/images/index.ts", "packages/durable/src/images/node.ts"],
		},
		"./images/pi-images/cloudflare": {
			maxFiles: 7,
			forbid: ["packages/durable/src/images/index.ts", "packages/durable/src/images/node.ts"],
		},
		// The fit-images extension uses agent definitions and stored-media helpers. The processors stay behind
		// `./images` and `./images/pi-images`.
		"./images/fit": {
			maxFiles: 47,
			forbid: [
				"packages/durable/src/images/index.ts",
				"packages/durable/src/images/node.ts",
				"packages/durable/src/images/pi-images/",
			],
		},
		"./tools/edit-diff": {
			maxFiles: 1,
			forbid: [
				"packages/durable/src/images/",
				"packages/durable/src/env/",
				"packages/durable/src/harness/",
				"index.ts",
			],
		},
	},
	"packages/coding-agent": {
		// Neither a piped CLI nor RPC nor session creation should evaluate interactive or package mutation code.
		"./src/cli.ts": headless,
		"./src/rpc-entry.ts": headless,
		"./src/core/sdk.ts": headless,
		"./src/headless.ts": headless,
		// Standalone supervisor and detached background-job processes must stay off TypeBox, settings, and TUI.
		// Includes cli/agent-dir-arg.ts so the launcher parses --agent-dir identically to the worker.
		"./src/cli-launcher.ts": {
			maxFiles: 11,
			forbid: [
				"core/settings-manager.ts",
				"core/settings-schema.ts",
				"core/agent-session.ts",
				"modes/",
				"packages/ai/",
				"packages/tui/",
				"packages/schema/",
			],
			forbidExternal: ["typebox"],
		},
		"./src/extensions/background-command/worker.ts": {
			// Reaches utils/termux.ts so the foreground shell wrapper uses Termux's Bash on Android.
			// Reaches utils/atomic-file.ts for crash-safe job persistence.
			// Chord's Darwin vnode watcher adds three files without loading the file watcher barrel.
			maxFiles: 14,
			forbid: [
				"core/tools/bash.ts",
				"core/settings-manager.ts",
				"modes/",
				"packages/ai/",
				"packages/telemetry/",
				"packages/tui/",
				"packages/schema/",
			],
			forbidExternal: ["typebox"],
		},
		// display-image-codecs.ts reaches utils/sharp.ts for the native sharp fast-path.
		"./src/utils/image-resize-worker.ts": {
			maxFiles: 7,
			forbid: [
				"core/settings-manager.ts",
				"modes/",
				"packages/ai/",
				"packages/tui/src/index.ts",
				"packages/tui/src/terminal-image.ts",
				"packages/schema/",
			],
			forbidExternal: ["diff", "get-east-asian-width", "marked", "marked-cjk-friendly", "typebox"],
		},
	},
};

const SPEC = /(?:^|\n)\s*(?:import|export)\s+(?!type\s)([^;]*?\sfrom\s*)?["']([^"']+)["']/g;

function resolveSpec(spec, fromFile) {
	if (isBuiltin(spec)) return null;
	if (spec.startsWith(".")) {
		const base = resolve(dirname(fromFile), spec);
		for (const candidate of [base, `${base}.ts`, `${base}/index.ts`]) {
			if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
		}
		return null;
	}
	if (spec.startsWith("@earendil-works/")) {
		const name = spec.split("/").slice(0, 2).join("/");
		const pkgDir = WORKSPACE.get(name);
		const target = fileURLToPath(import.meta.resolve(spec));
		// The namespace also contains published dependencies outside this workspace, such as pi-images.
		if (!pkgDir) {
			if (statSync(target).isFile()) return null;
		} else {
			// Node leaves missing dist targets under the workspace symlink until the package is built.
			const manifest = findPackageJSON(spec, import.meta.url);
			if (manifest) {
				const packageRoot = target.startsWith(`${pkgDir}${sep}`) ? pkgDir : dirname(manifest);
				const file = sourceFor(pkgDir, `./${relative(packageRoot, target).split(sep).join("/")}`);
				if (file) return file;
			}
		}
		throw new Error(`${fromFile}: unresolved workspace import ${spec}`);
	}
	return null; // external dependency: not part of the workspace graph
}

function walk(entryFile) {
	const seen = new Set();
	const externals = new Set();
	const queue = [entryFile];
	while (queue.length > 0) {
		const file = queue.pop();
		if (seen.has(file) || file.endsWith(".json")) continue;
		seen.add(file);
		for (const match of readFileSync(file, "utf8").matchAll(SPEC)) {
			const spec = match[2];
			const target = resolveSpec(spec, file);
			if (target) queue.push(target);
			else if (!spec.startsWith(".") && !isBuiltin(spec)) externals.add(spec);
		}
	}
	return { seen, externals };
}

/** Convert a built export such as `./dist/harness/context.js` when it has no `source` condition. */
function sourceFor(pkgDir, target) {
	const rel = target.replace(/^\.\/dist\//, "./src/").replace(/\.js$/, ".ts");
	const file = resolve(ROOT, pkgDir, rel);
	return existsSync(file) ? file : undefined;
}

function expand(pkgDir, entry, target) {
	if (!entry.includes("*")) return [[entry, target]];
	const dir = resolve(ROOT, pkgDir, "src", dirname(target.replace(/^\.\/dist\//, "")));
	const files = readdirSync(dir).filter((name) => name.endsWith(".ts"));
	if (!files.length) throw new Error(`${pkgDir} export "${entry}" matched no files in ${dir}`);
	return files.map((name) => [
		entry.replace("*", name.replace(/\.ts$/, "")),
		target.replace("*", name.replace(/\.ts$/, "")),
	]);
}

let failures = 0;
for (const [pkgDir, budgets] of Object.entries(BUDGETS)) {
	const manifest = JSON.parse(readFileSync(resolve(ROOT, pkgDir, "package.json"), "utf8"));
	for (const [entry, budget] of Object.entries(budgets)) {
		const isInternalSource = entry.startsWith("./src/");
		const declared = isInternalSource ? entry : manifest.exports?.[entry];
		if (!declared) {
			console.error(`${pkgDir} declares no export "${entry}" but a budget exists for it`);
			failures += 1;
			continue;
		}
		const target = typeof declared === "string" ? declared : declared.import;
		const entries = isInternalSource ? [[entry, target]] : expand(pkgDir, entry, target);
		for (const [name, distPath] of entries) {
			// A wildcard entry's budget applies to every file it exports, unless `overrides` names that file.
			const limits = budget.overrides?.[name] ?? budget;
			const source = isInternalSource ? resolve(ROOT, pkgDir, distPath) : sourceFor(pkgDir, distPath);
			if (!source || !existsSync(source)) {
				console.error(`${pkgDir} export "${name}" points at ${distPath}, which has no source file`);
				failures += 1;
				continue;
			}
			const { seen, externals } = walk(source);
			const graph = [...seen].map((file) => relative(ROOT, file).split(sep).join("/"));
			if (limits.maxFiles !== undefined && graph.length > limits.maxFiles) {
				console.error(
					`${pkgDir} export "${name}" reaches ${graph.length} files, budget ${limits.maxFiles}\n` +
						graph.map((file) => `    ${file}`).join("\n"),
				);
				failures += 1;
			}
			for (const pattern of limits.forbid ?? []) {
				const hit = graph.filter(
					(file) => file.includes(pattern) && !(limits.allow ?? []).some((allowed) => file.endsWith(allowed)),
				);
				if (hit.length > 0) {
					console.error(
						`${pkgDir} export "${name}" must not reach ${pattern}:\n${hit.map((f) => `    ${f}`).join("\n")}`,
					);
					failures += 1;
				}
			}
			for (const pkg of limits.forbidExternal ?? []) {
				const hit = [...externals].filter((spec) => spec === pkg || spec.startsWith(`${pkg}/`));
				if (hit.length > 0) {
					console.error(`${pkgDir} entry "${name}" must not import ${pkg}: ${hit.join(", ")}`);
					failures += 1;
				}
			}
		}
	}
}

if (failures > 0) {
	console.error(`\n${failures} entry-point budget violation(s).`);
	process.exit(1);
}
console.log("Entry point graphs are within budget.");
