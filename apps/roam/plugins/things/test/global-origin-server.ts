// Test server setup for `global-origin-orphans.component.test.tsx`: provides one installed plugin (`acme.forge`,
// origin `"installed"`, via device policy `plugins.sources`) and one own plugin (`acme.custom`, origin `"yours"`, via
// `sharedRoot`), each declaring a seeded fixed `AgentTools` kind and a non-fixed kind.

import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComponentServer } from "../../../test/component-server.ts";

function serverCode(pluginName: string, seedName: string): string {
	return [
		'import { defineFacet, obj, plugin, viewer } from "@earendil-works/pi-roam/v1";',
		'import { AgentTools } from "@earendil-works/pi-roam/v1/harness";',
		'import { thingServer } from "@earendil-works/pi-roam/v1/server";',
		`const p = plugin(${JSON.stringify(pluginName)});`,
		`const label = (key: string) => ({ namespace: ${JSON.stringify(pluginName)}, key, params: [] });`,
		'const Tools = p.thing("tools", {',
		"	version: 1,",
		"	implements: AgentTools,",
		"	override: true,",
		"	input: obj({}),",
		'	ticks: { use: { label: label("use"), atLeast: viewer } },',
		`	seed: { name: ${JSON.stringify(seedName)}, input: {} },`,
		"});",
		'const Plain = p.thing("plain", {',
		"	version: 1,",
		"	input: obj({}),",
		'	ticks: { use: { label: label("use"), atLeast: viewer } },',
		"});",
		"export default defineFacet((host) => {",
		"	thingServer(host, Tools, { implement: () => ({}) });",
		"	thingServer(host, Plain, { implement: () => ({}) });",
		"});",
		"",
	].join("\n");
}

function standaloneServerCode(pluginName: string, kindShort: string, seedName: string): string {
	return [
		'import { defineFacet, obj, plugin, viewer } from "@earendil-works/pi-roam/v1";',
		'import { thingServer } from "@earendil-works/pi-roam/v1/server";',
		`const p = plugin(${JSON.stringify(pluginName)});`,
		`const label = (key: string) => ({ namespace: ${JSON.stringify(pluginName)}, key, params: [] });`,
		`const Kind = p.thing(${JSON.stringify(kindShort)}, {`,
		"	version: 1,",
		"	override: true,",
		"	input: obj({}),",
		'	ticks: { use: { label: label("use"), atLeast: viewer } },',
		`	seed: { name: ${JSON.stringify(seedName)}, input: {} },`,
		"});",
		"export default defineFacet((host) => {",
		"	thingServer(host, Kind, { implement: () => ({}) });",
		"});",
		"",
	].join("\n");
}

function manifestJson(name: string, title: string): string {
	return JSON.stringify(
		{
			name,
			version: "1.0.0",
			title,
			description: `${title} test plugin.`,
		},
		null,
		"\t",
	);
}

let customDir: string | undefined;

export function customPluginDir(): string {
	if (customDir === undefined) {
		throw new Error("global-origin-server: server not started");
	}
	return customDir;
}

export async function server(): Promise<ComponentServer> {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-global-origin-")));
	const installedDir = join(root, "installed-forge");
	const gitDir = join(root, "installed-git");
	const sharedRoot = join(root, "shared");
	customDir = join(sharedRoot, "custom-suite");

	await mkdir(installedDir, { recursive: true });
	await writeFile(join(installedDir, "plugin.json"), manifestJson("acme.forge", "Acme Forge"));
	await writeFile(join(installedDir, "server.ts"), serverCode("acme.forge", "Forge tools"));

	await mkdir(gitDir, { recursive: true });
	await writeFile(join(gitDir, "plugin.json"), manifestJson("acme.git", "Git"));
	await writeFile(join(gitDir, "server.ts"), standaloneServerCode("acme.git", "accounts", "GitHub accounts"));

	await mkdir(customDir, { recursive: true });
	await writeFile(join(customDir, "plugin.json"), manifestJson("acme.custom", "Custom Suite"));
	await writeFile(join(customDir, "server.ts"), serverCode("acme.custom", "Custom Suite"));

	return {
		options: { sharedRoot },
		policy: {
			"pi.json": {
				plugins: { sources: [installedDir, gitDir] },
				kinds: { "acme.unrelated/dummy": { make: "none" } },
			},
		},
		close: async () => {
			customDir = undefined;
			await rm(root, { recursive: true, force: true });
		},
	};
}
