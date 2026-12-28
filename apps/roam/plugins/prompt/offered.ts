// What a holder of a skills or prompt templates list offers: the entries the switches turn on, the first of each name.
// Project entries beat user ones (the server lists them first). The server lists every entry either switch could give
// and picks no winner: only the holder knows the switches, so a name clash is settled after them (with `review.md` in
// both templates folders and project templates off, the user's `review` is offered).

/** The two switches of a skills or prompt templates thing (`SkillsSwitches`, `TemplatesSwitches`: one shape). */
export type Switches = { readonly user: boolean; readonly project: boolean };

/** The switch an entry comes by, or `"plugin"` for a plugin-contributed entry (always offered). */
export type Source = keyof Switches | "plugin";

/** An entry of a server or merged list: its name, its file's full path, its source. */
type Entry = { readonly name: string; readonly path: string; readonly source: Source };

/** A file left out: its full path, its source, and the path of the kept entry that has its name. */
type Taken<S extends Source = Source> = { readonly path: string; readonly source: S; readonly by: string };

/**
 * The entries of `entries` that `switches` turn on (plus any `"plugin"` entries, which follow plugin install state
 * rather than the filesystem switches), the first of each name kept, the later ones of a name `taken`.
 */
export function offered<E extends Entry>(
	entries: readonly E[],
	switches: Switches,
): { readonly offered: readonly E[]; readonly taken: readonly Taken<E["source"]>[] } {
	const kept: E[] = [];
	const taken: Taken<E["source"]>[] = [];
	const named = new Map<string, string>();
	for (const entry of entries) {
		const source: Source = entry.source;
		if (source !== "plugin" && !switches[source]) continue;
		const by = named.get(entry.name);
		if (by === undefined) {
			named.set(entry.name, entry.path);
			kept.push(entry);
		} else taken.push({ path: entry.path, source: entry.source, by });
	}
	return { offered: kept, taken };
}
