// Real plugin facets shared by the harness and the browser's skill picker tests.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginSkill } from "../contract.worker.ts";

/** Writes a test plugin folder that contributes `skills` to `PluginSkills`. */
export async function writeContributorPlugin(
	dir: string,
	skills: readonly PluginSkill[],
	options?: { readonly name: string; readonly title: string; readonly workerOnly?: true },
): Promise<void> {
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "plugin.json"),
		JSON.stringify({
			name: options?.name ?? "acme.bundled-skills",
			version: "1.0.0",
			title: options?.title ?? "Bundled Skills",
			description: "Test plugin contributing bundled skills.",
		}),
	);
	for (const facet of options?.workerOnly === true ? ["worker"] : ["server", "worker"]) {
		await writeFile(
			join(dir, `${facet}.ts`),
			[
				'import { defineFacet } from "@earendil-works/pi-roam/v1";',
				'import { PluginSkills } from "@earendil-works/pi-roam/v1/prompt";',
				"",
				"export default defineFacet((_host, self) => {",
				`\tself.contribute(PluginSkills, ${JSON.stringify(skills)});`,
				"});",
				"",
			].join("\n"),
		);
	}
}
