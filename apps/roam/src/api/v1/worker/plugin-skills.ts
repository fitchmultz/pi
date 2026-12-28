// The worker registry for plugin-contributed bundled skills (`PluginSkills`), defined under the worker API so
// `@earendil-works/pi-roam/v1/worker` and `@earendil-works/pi-roam/v1/worker/prompt` expose the same registry
// without crossing the base/plugin boundary (`api-surface.test.ts`).

import { defineRegistry, type TableItem } from "@earendil-works/chord";

/** A bundled skill contributed by a plugin on a session's worker. */
export type PluginSkill = {
	/** Stable slug used as a path component: `[a-z0-9][a-z0-9-]{0,63}`. */
	readonly id: string;
	/** Complete `SKILL.md` text, including frontmatter. */
	readonly text: string;
	/** Companion files beside `SKILL.md`, each at a unique relative POSIX path. Strings are written as UTF-8. */
	readonly files?: readonly { readonly path: string; readonly content: string | Uint8Array }[];
};

/**
 * Bundled skills contributed by plugins on a session's worker, collected by plugin name in table order.
 * Invalid skill IDs or companion paths, duplicate IDs within a plugin, and duplicate names across plugins are
 * reported and skipped (first by table order wins).
 */
export const PluginSkills = defineRegistry<
	readonly PluginSkill[],
	ReadonlyMap<string, TableItem<readonly PluginSkill[]>>
>("pi.prompt.plugin-skills", { version: 1 });
