// What the prompt plugin's component tests do in the test process: the files its lists find, written as a person's editor
// does, in This device's home and in the home the server runs in (`home-service.ts`).

import assert from "node:assert/strict";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	BACKGROUND_CONTEXT as context,
	type KindName,
	PI_WORKSPACE,
	type PluginName,
	type ThingId,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { caseServer, ids, owner, workerScripts } from "@earendil-works/pi-roam/v1/testing";
import {
	AgentsFilesKind,
	type InstructionsId,
	InstructionsKind,
	type SkillsId,
	SkillsKind,
	TemplatesKind,
} from "../contract.ts";
import { writeContributorPlugin } from "./skill-contributor.ts";

/** Ships a contributor on the next worker start from a root this server doesn't discover. */
export async function shipWorkerOnlySkill(): Promise<void> {
	const { dataDir, host } = caseServer();
	const root = join(dataDir, "worker-plugins");
	const name = "acme.worker-only-skills";
	await writeContributorPlugin(
		join(root, "transport-only"),
		[{ id: "field-guide", text: "---\ndescription: Open the field guide.\n---\n" }],
		{ name, title: "Worker-Only Tools", workerOnly: true },
	);
	const [script] = await workerScripts(root, context);
	assert.ok(script?.built.kind === "script");
	const runtime = (await host.registry(ServerRuntime, context)).value;
	const original = runtime.workerScripts;
	runtime.workerScripts = async (ctx) => {
		runtime.workerScripts = original;
		const regular = await original(ctx);
		const rows = runtime.plugins.rows();
		assert.equal(rows.byPath(ids.pluginPath(script.plugin.name)), undefined);
		assert.equal(rows.byName(ids.plugin(name)), undefined);
		return [...regular, script];
	};
}

/** Applies a new title to a test contributor without changing its running code. */
export async function retitleContributor(name: PluginName, title: string): Promise<void> {
	const server = caseServer();
	const { plugins } = (await server.host.registry(ServerRuntime, context)).value;
	const rows = plugins.rows();
	const row = rows.byName(name);
	assert.ok(row?.manifest);
	const location = rows.location(row.plugin, row.root);
	assert.ok(location);
	const { version, description } = row.manifest;
	await writeFile(join(location.dir, "plugin.json"), JSON.stringify({ name, version, title, description }));
	await server.apply(context);
	assert.equal(plugins.rows().byName(name)?.manifest?.title, title);
}

/** Where a case's files are. */
export type Homes = { readonly device: string; readonly server: string };

/** This device's home, and the one the server runs in. */
export async function homes(): Promise<Homes> {
	return { device: caseServer().home, server: homedir() };
}

/** Writes each of `files`, by its path below This device's home; `null` removes it. */
export async function write(files: Readonly<Record<string, string | null>>): Promise<void> {
	for (const [path, text] of Object.entries(files)) await put(join(caseServer().home, path), text);
}

/** Writes `text` as the AGENTS.md of the home the server runs in; `null` removes it. */
export async function writeServersOwn(text: string | null): Promise<string> {
	const path = join(homedir(), ".config/pi/AGENTS.md");
	await put(path, text);
	return path;
}

/** Shuts everybody out of folder `path` below This device's home, or lets them in again. */
export async function shut(path: string, away: boolean): Promise<void> {
	await chmod(join(caseServer().home, path), away ? 0o000 : 0o755);
}

async function put(path: string, text: string | null): Promise<void> {
	if (text === null) return rm(path, { force: true });
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
}

/** Sets switches of thing `thing` of `kind` in `workspace`, as another page of the Pi's owner does. */
export async function turnedAt(
	workspace: WorkspaceId,
	kind: KindName,
	thing: ThingId,
	switches: Readonly<Record<string, boolean>>,
): Promise<void> {
	const { host } = caseServer();
	const Kind = [AgentsFilesKind, SkillsKind, TemplatesKind].find(({ name }) => name === kind)!;
	const principal = await owner(caseServer(), context);
	await host.root(
		async (ctx) => {
			// The thing is one of `Kind`'s, whose Edit sets its switches.
			const held = await ctx.get((Kind as typeof SkillsKind).contract, { workspace, thing: thing as SkillsId });
			await withTicks(held, "edit")!.set(switches, ctx);
		},
		context,
		{ principal },
	);
}

/** The text instructions `thing` hold on the server. */
export async function instructionsOf(thing: InstructionsId): Promise<string> {
	return caseServer().host.root(async (ctx) => {
		const held = await ctx.get(InstructionsKind.contract, { workspace: PI_WORKSPACE, thing });
		return withTicks(held, "read")!.text.value;
	}, context);
}

/** Writes `text` in instructions `thing` in `workspace`, as another page of the Pi's owner does. */
export async function instructed(workspace: WorkspaceId, thing: InstructionsId, text: string): Promise<void> {
	const principal = await owner(caseServer(), context);
	await caseServer().host.root(
		async (ctx) =>
			withTicks(await ctx.get(InstructionsKind.contract, { workspace, thing }), "edit")!.set({ text }, ctx),
		context,
		{ principal },
	);
}
