// How a mention source orders its answers (target §18), on the same score scale as the server's searches.

import type { JsonValue } from "@earendil-works/pi-roam/v1";
import type { SourceItem } from "./contract.web.ts";

export { type PreparedLabel, prepareLabel, rankLabel, rankPreparedLabel } from "@earendil-works/pi-roam/v1";

/** How many items a source reports at most. */
const SOURCE_MAX = 20;

/** The best of `items` a source reports: by score, then label, at most `SOURCE_MAX`. */
export function topItems<R extends JsonValue>(items: readonly SourceItem<R>[]): readonly SourceItem<R>[] {
	return [...items].sort(byRank).slice(0, SOURCE_MAX);
}

/** Orders two items as a group shows them: the higher score first, then by label. */
export function byRank(
	a: { readonly score: number; readonly label: string },
	b: { readonly score: number; readonly label: string },
): number {
	return b.score - a.score || a.label.localeCompare(b.label);
}
