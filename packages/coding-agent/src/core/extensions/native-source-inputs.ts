import { AsyncLocalStorage } from "node:async_hooks";
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalizePath, isPathWithin, pathsEqual } from "../../utils/paths.ts";

const require = createRequire(import.meta.url);

/** Node decides what the alias resolves to; only local targets should receive a reload URL. */
export function isLocalPackageImport(specifier: string, parent: string | undefined, url: string): boolean {
	const manifest = findPackageJSON("./", parent);
	if (manifest === undefined) {
		return false;
	}
	if (manifest === findPackageJSON("./", url)) {
		return true;
	}
	const root = dirname(manifest);
	const filename = fileURLToPath(url);
	if (!isPathWithin(root, filename)) {
		return false;
	}
	const base = pathToFileURL(manifest);
	// A local target can cross a nested package.json. Distinguish it from a bare package
	// linked into this tree, even when both resolve to paths below the same root.
	const matches = (target: unknown, replacement: string | undefined): boolean => {
		if (typeof target === "string") {
			const local = replacement === undefined ? target : target.replaceAll("*", replacement);
			return local.startsWith("./") && pathsEqual(canonicalizePath(fileURLToPath(new URL(local, base))), filename);
		}
		return (
			target !== null &&
			typeof target === "object" &&
			Object.values(target).some((item) => matches(item, replacement))
		);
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
		const entries: Array<[string, unknown]> = Object.entries(imports);
		const direct = entries.find(([key]) => key === specifier);
		if (direct) {
			return matches(direct[1], undefined);
		}
		return entries.some(([pattern, target]) => {
			const star = pattern.indexOf("*");
			const end = pattern.slice(star + 1);
			return (
				star >= 0 &&
				specifier.startsWith(pattern.slice(0, star)) &&
				specifier.endsWith(end) &&
				matches(target, specifier.slice(star, specifier.length - end.length))
			);
		});
	} catch {
		// Native resolution can retain a manifest that changed on disk since it was read.
	}
	return false;
}

type NativeSource = string | ArrayBuffer | NodeJS.TypedArray | undefined | null;

interface CachedModule {
	readonly filename: string;
	readonly children: readonly CachedModule[];
	readonly loaded: boolean;
}

interface PackageImport {
	root: string;
	active: boolean;
	commonJs: Set<CachedModule>;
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
	private readonly commonJsDigests = new WeakMap<CachedModule, string>();
	private readonly pendingCommonJs = new Map<string, (module: CachedModule) => void>();
	private readonly delegated = new Map<string, DelegatedModule>();

	get currentImport(): PackageImport | undefined {
		const scope = this.importing.getStore();
		return scope?.active === true ? scope : undefined;
	}

	async capture<T>(
		root: string,
		work: () => Promise<T>,
		entry: () => CachedModule | undefined,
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
		cached: CachedModule | undefined,
		requiring: boolean,
	): void {
		const delegated = this.delegated.get(url);
		if (!commonJs && !delegated) {
			return;
		}
		const observed = commonJs ? this.currentImport : undefined;
		const record = (module: CachedModule | undefined, digest: string | undefined) => {
			if (module) {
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
			const pending = (module: CachedModule) => record(module, digest);
			this.pendingCommonJs.set(filename, pending);
			queueMicrotask(() => {
				if (this.pendingCommonJs.get(filename) === pending) {
					this.settleCommonJs(filename);
				}
			});
		}
	}

	private collect(imported: PackageImport, entry?: CachedModule): ReadonlyMap<string, string> {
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
		const seenModules = new Set<CachedModule>();
		const visitModule = (module: CachedModule) => {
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
