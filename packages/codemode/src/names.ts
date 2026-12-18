// How code mode names tools: the identifiers scripts use, and how the names scripts write match tool names.

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * The identifier a script uses for a tool: characters that are not valid in a JavaScript
 * identifier become `_`. `mcp__docs__search` stays as is, `my-tool` becomes `my_tool`.
 */
export function toCodemodeIdentifier(name: string): string {
	if (IDENTIFIER.test(name)) return name;
	let identifier = "";
	for (const char of name) {
		const valid = identifier === "" ? /^[A-Za-z_$]$/.test(char) : /^[A-Za-z0-9_$]$/.test(char);
		identifier += valid ? char : "_";
	}
	return identifier === "" ? "_" : identifier;
}

/**
 * The script key of every callable tool. Reserve exact names first; when only aliases compete for
 * an identifier the first still wins. The others are called by their raw key, e.g. tools["my-tool"].
 */
export function codemodeToolNames(tools: Iterable<{ readonly name: string }>): ReadonlyMap<string, string> {
	const keys = new Map<string, string>();
	for (const { name } of tools) keys.set(name, name);
	const aliases = new Set<string>();
	for (const name of keys.keys()) {
		const id = toCodemodeIdentifier(name);
		if (keys.has(id) || aliases.has(id)) continue;
		keys.set(name, id);
		aliases.add(id);
	}
	return keys;
}

/** A resolved script key as a member expression, or a property in a declaration when the receiver is empty. */
export function codemodeMember(jsName: string, receiver = "tools"): string {
	if (!IDENTIFIER.test(jsName)) return `${receiver}[${JSON.stringify(jsName)}]`;
	return receiver ? `${receiver}.${jsName}` : jsName;
}

/**
 * A name as code mode compares the names scripts write: lowercase, without punctuation. `Delete-File`, `delete_file`
 * and `deleteFile` compare equal. The sandbox's prelude compares members the same way.
 */
export function comparableName(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The tool `name` names among `tools`: the one of that exact name, else the only one equal to it as a {@link comparableName}. */
export function findToolNamed<T extends { readonly name: string }>(tools: readonly T[], name: string): T | undefined {
	const exact = tools.find((tool) => tool.name === name);
	if (exact !== undefined) return exact;
	const wanted = comparableName(name);
	const close = tools.filter((tool) => comparableName(tool.name) === wanted);
	return close.length === 1 ? close[0] : undefined;
}

/**
 * The pending namespace a call's name is under: the longest of `namespaces` that `name` starts with, followed by `__`.
 * The sandbox calls a pending namespace's tool by that namespace's name and the rest as the script wrote it.
 */
export function pendingNamespaceOf(name: string, namespaces: readonly string[]): string | undefined {
	let found: string | undefined;
	for (const namespace of namespaces) {
		if (name.startsWith(`${namespace}__`) && namespace.length > (found?.length ?? -1)) found = namespace;
	}
	return found;
}
