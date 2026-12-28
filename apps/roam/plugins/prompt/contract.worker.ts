// The prompt plugin's contract for worker facets (`@earendil-works/pi-roam/v1/worker/prompt`).
// Re-exports `PluginSkill` and `PluginSkills` from `@earendil-works/pi-roam/v1/worker` so both subpath imports and
// runtime feature detection off `/v1/worker` resolve the same registry. The prompt plugin materializes contributed
// skills on the target machine under `<uploads>/.plugin-skills/<plugin>/<hash>/<skill.id>/SKILL.md` so agents read
// them like filesystem skills and `@skill` expands them.

export { type PluginSkill, PluginSkills } from "@earendil-works/pi-roam/v1/worker";
