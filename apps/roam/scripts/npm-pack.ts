// What `npm pack --json` prints: an array of packed packages through npm 11, an object keyed by package name from
// npm 12 (npm/cli#9247). A release packs one package at a time and reads its name, tarball, integrity and files.

/** A file of a tarball as `npm pack --json` lists it (regular files only). */
export type PackedFile = { readonly path: string; readonly size: number; readonly mode: number };

/** A packed package as `npm pack --json` lists it. */
export type PackedPackage = {
	readonly name: string;
	readonly filename: string;
	readonly integrity: string;
	readonly files: readonly PackedFile[];
};

/** Whether `value` is a JSON object: not null and not an array. */
function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A packed file from npm's JSON, or `undefined` when it lacks the path, size or mode a release reads of it. */
function packedFile(value: unknown): PackedFile | undefined {
	if (!isObject(value)) {
		return undefined;
	}
	const { path, size, mode } = value;
	if (typeof path !== "string" || typeof size !== "number" || typeof mode !== "number") {
		return undefined;
	}
	return { path, size, mode };
}

/** The one package `npm pack --json` reported: npm 11 and earlier's array, or npm 12+'s object keyed by package name. */
export function packedPackage(output: string): PackedPackage {
	const parsed: unknown = JSON.parse(output);
	let entries: unknown[] = [];
	if (Array.isArray(parsed)) {
		entries = parsed;
	} else if (isObject(parsed)) {
		entries = Object.values(parsed);
	}
	if (entries.length !== 1) {
		throw new Error(`npm pack reported ${entries.length} packages, expected one`);
	}
	const entry = entries[0];
	if (!isObject(entry)) {
		throw new Error("npm pack reported no package entry");
	}
	const { name, filename, integrity, files } = entry;
	if (
		typeof name !== "string" ||
		typeof filename !== "string" ||
		typeof integrity !== "string" ||
		!Array.isArray(files)
	) {
		throw new Error("npm pack reported a package without its name, tarball, integrity and files");
	}
	const packedFiles: PackedFile[] = [];
	for (const file of files) {
		const packed = packedFile(file);
		if (packed === undefined) {
			throw new Error("npm pack reported a file without its path, size and mode");
		}
		packedFiles.push(packed);
	}
	return { name, filename, integrity, files: packedFiles };
}
