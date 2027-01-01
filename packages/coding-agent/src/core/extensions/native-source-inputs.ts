import { AsyncLocalStorage } from "node:async_hooks";
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalizePath, isPathWithin, pathsEqual } from "../../utils/paths.ts";

const require = nodeModule.createRequire(import.meta.url);

function matchingImportTarget(
	specifier: string,
	entries: ReadonlyArray<readonly [string, unknown]>,
): { target: unknown; pattern?: string } | undefined {
	if (!specifier.includes("*")) {
		const direct = entries.find(([key]) => key === specifier);
		if (direct) {
			return { target: direct[1] };
		}
	}
	// Node prefers the longest pattern prefix, then the longest key. Only classify
	// that declaration; Node already resolved and validated the actual target.
	let bestPrefix = -1;
	let bestLength = 0;
	let bestTarget: unknown;
	for (const [key, target] of entries) {
		const prefix = key.indexOf("*");
		if (
			prefix >= 0 &&
			prefix === key.lastIndexOf("*") &&
			(prefix > bestPrefix || (prefix === bestPrefix && key.length > bestLength)) &&
			specifier.length >= key.length &&
			specifier.startsWith(key.slice(0, prefix)) &&
			specifier.endsWith(key.slice(prefix + 1))
		) {
			bestPrefix = prefix;
			bestLength = key.length;
			bestTarget = target;
		}
	}
	if (bestPrefix >= 0) {
		return {
			target: bestTarget,
			pattern: specifier.slice(bestPrefix, specifier.length - bestLength + bestPrefix + 1),
		};
	}
	return undefined;
}

function classifyImportPath(
	target: string,
	manifest: URL,
	pattern: string | undefined,
	filename: string,
): boolean | null {
	if (!target.startsWith("./")) {
		// An earlier bare target may be a package link to the same file.
		return target.startsWith("../") || target.startsWith("/") || URL.canParse(target) ? null : false;
	}
	try {
		// Validate before URL normalization, which can erase an invalid dot segment.
		if (
			target
				.slice(2)
				.split(/[/\\]/)
				.some((segment) => {
					const decoded = decodeURIComponent(segment).toLowerCase();
					return decoded === "." || decoded === ".." || decoded === "node_modules";
				})
		) {
			return null;
		}
		const url = new URL(target, manifest);
		const path = fileURLToPath(pattern === undefined ? url : new URL(url.href.replaceAll("*", () => pattern)));
		return pathsEqual(path, filename) || pathsEqual(canonicalizePath(path), filename) ? true : null;
	} catch {
		return null;
	}
}

/** Only version an alias when the selected declaration points inside the package. */
export function isLocalPackageImport(
	specifier: string,
	parent: string | undefined,
	url: string,
	conditions: readonly string[],
): boolean {
	const manifest = nodeModule.findPackageJSON("./", parent);
	const filename = fileURLToPath(url);
	if (manifest === undefined || !isPathWithin(dirname(manifest), filename)) {
		return false;
	}
	const manifestUrl = pathToFileURL(manifest);
	// Node already resolved the URL. It can canonicalize a local path or a linked bare
	// package to the same file. Preserve identity if we cannot prove local ownership.
	// null is skipped in fallback arrays; undefined also lets conditions keep looking.
	const localTarget = (target: unknown, pattern: string | undefined): boolean | null | undefined => {
		if (typeof target === "string") {
			return classifyImportPath(target, manifestUrl, pattern, filename);
		}
		if (Array.isArray(target)) {
			for (const item of target) {
				const selected = localTarget(item, pattern);
				if (selected !== null && selected !== undefined) {
					return selected;
				}
			}
			return null;
		}
		if (target === null || typeof target !== "object") {
			return null;
		}
		const entries: Array<[string, unknown]> = Object.entries(target);
		for (const [condition, item] of entries) {
			if (condition === "default" || conditions.includes(condition)) {
				const selected = localTarget(item, pattern);
				if (selected !== undefined) {
					return selected;
				}
			}
		}
		return undefined;
	};
	try {
		const values: unknown = JSON.parse(readFileSync(manifest, "utf8"));
		if (typeof values !== "object" || values === null || !("imports" in values)) {
			return false;
		}
		const imports = values.imports;
		if (typeof imports !== "object" || imports === null) {
			return false;
		}
		const declaration = matchingImportTarget(specifier, Object.entries(imports));
		return declaration !== undefined && localTarget(declaration.target, declaration.pattern) === true;
	} catch {
		// Native resolution can retain a manifest that changed on disk since it was read.
	}
	return false;
}

type NativeSource = string | ArrayBuffer | NodeJS.TypedArray | undefined | null;

interface PackageImport {
	root: string;
	active: boolean;
	commonJs: Set<NodeJS.Module>;
	delegated: Set<string>;
}

interface DelegatedModule {
	digest?: string;
	dependencies?: Set<string>;
}

function sourceDigest(source: NativeSource): string | undefined {
	// Node's decoded CommonJS source may not represent the on-disk bytes in this case.
	if (source === undefined || source === null || (typeof source === "string" && source.includes("\uFFFD"))) {
		return undefined;
	}
	return hash("sha256", source instanceof ArrayBuffer ? new Uint8Array(source) : source);
}

/** Observe modules already retained by Node, without attempting to reload unversioned imports. */
export class NativeSourceInputs {
	private readonly importing = new AsyncLocalStorage<PackageImport>();
	private readonly commonJsDigests = new WeakMap<NodeJS.Module, string>();
	private readonly pendingCommonJs = new Map<string, (module: NodeJS.Module) => void>();
	private readonly delegated = new Map<string, DelegatedModule>();

	get currentImport(): PackageImport | undefined {
		const scope = this.importing.getStore();
		return scope?.active === true ? scope : undefined;
	}

	async capture<T>(
		root: string,
		work: () => Promise<T>,
		entry: () => NodeJS.Module | undefined,
	): Promise<{ result: T; inputs: ReadonlyMap<string, string> }> {
		const scope: PackageImport = { root, active: true, commonJs: new Set(), delegated: new Set() };
		try {
			const result = await this.importing.run(scope, work);
			return { result, inputs: this.collect(scope, entry()) };
		} finally {
			scope.active = false;
			scope.commonJs.clear();
			scope.delegated.clear();
		}
	}

	settleCommonJs(filename: string): void {
		const record = this.pendingCommonJs.get(filename);
		if (record) {
			const module = require.cache[filename];
			this.pendingCommonJs.delete(filename);
			if (module) {
				record(module);
			}
		}
	}

	tracks(url: string | undefined): boolean {
		return url !== undefined && this.delegated.has(url);
	}

	resolveDelegated(url: string, parent: string | undefined, fromJiti: boolean): void {
		if (fromJiti) {
			const record = this.delegated.get(url);
			if (!record) {
				this.delegated.set(url, {});
			}
			this.currentImport?.delegated.add(url);
		} else if (parent !== undefined) {
			const record = this.delegated.get(parent);
			if (!record) {
				return;
			}
			record.dependencies ??= new Set();
			record.dependencies.add(url);
			if (!this.delegated.has(url)) {
				this.delegated.set(url, {});
			}
		}
	}

	observe(
		url: string,
		filename: string,
		source: NativeSource,
		commonJs: boolean,
		cached: NodeJS.Module | undefined,
		requiring: boolean,
		entry?: { module?: NodeJS.Module },
	): void {
		const delegated = this.delegated.get(url);
		if (!commonJs && !delegated) {
			return;
		}
		const observed = commonJs ? this.currentImport : undefined;
		const record = (module: NodeJS.Module | undefined, digest: string | undefined) => {
			if (module) {
				if (entry) {
					entry.module = module;
				}
				if (digest !== undefined && !this.commonJsDigests.has(module)) {
					this.commonJsDigests.set(module, digest);
				}
				if (observed?.active === true && isPathWithin(observed.root, filename)) {
					observed.commonJs.add(module);
				}
			}
			const actual = module ? this.commonJsDigests.get(module) : digest;
			if (delegated && actual !== undefined) {
				delegated.digest ??= actual;
			}
		};
		if (!commonJs) {
			record(undefined, sourceDigest(source));
		} else if (cached) {
			// A cache hit supplies exports from the Module, not from nextLoad's bytes.
			record(cached, requiring && !cached.loaded ? sourceDigest(source) : undefined);
		} else {
			const digest = sourceDigest(source);
			// Native ESM synchronously creates the CJS cache entry after this load hook returns.
			// Associate bytes with that object, rather than attributing future edits by filename.
			const pending = (module: NodeJS.Module) => record(module, digest);
			this.pendingCommonJs.set(filename, pending);
			queueMicrotask(() => {
				if (this.pendingCommonJs.get(filename) === pending) {
					this.settleCommonJs(filename);
				}
			});
		}
	}

	private collect(imported: PackageImport, entry?: NodeJS.Module): ReadonlyMap<string, string> {
		const digests = new Map<string, string>();
		const seenUrls = new Set<string>();
		const visitUrl = (url: string) => {
			if (seenUrls.has(url)) {
				return;
			}
			seenUrls.add(url);
			const record = this.delegated.get(url);
			if (!record) {
				return;
			}
			const filename = fileURLToPath(url);
			if (record.digest !== undefined && isPathWithin(imported.root, filename)) {
				digests.set(filename, record.digest);
			}
			for (const dependency of record.dependencies ?? []) {
				visitUrl(dependency);
			}
		};
		for (const url of imported.delegated) {
			visitUrl(url);
		}
		const seenModules = new Set<NodeJS.Module>();
		const visitModule = (module: NodeJS.Module) => {
			if (seenModules.has(module) || !isPathWithin(imported.root, module.filename)) {
				return;
			}
			seenModules.add(module);
			const digest = this.commonJsDigests.get(module);
			if (digest !== undefined) {
				digests.set(module.filename, digest);
			}
			for (const child of module.children) {
				visitModule(child);
			}
		};
		for (const module of imported.commonJs) {
			visitModule(module);
		}
		if (entry) {
			visitModule(entry);
		}
		return digests;
	}
}
