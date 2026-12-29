// `PluginSkills` contribution registry (`contract.worker.ts`, `skills-held.ts`, `skills-found.ts`, `offered.ts`,
// `skills-section.ts`, `skill-expansion.ts`, `worker.ts`).
// Pins: `/v1/worker` and `/v1/worker/prompt` expose the same `PluginSkills` registry; registry composition validates
// slugs and reports duplicate IDs and duplicate skill names in table order; `offered` keeps plugin skills regardless
// of user/project switches while letting project/user names win when on; `SkillsHeld` materializes bundled skills
// atomically under `<uploads>/.plugin-skills/<plugin>/<hash12>/<id>/SKILL.md`, deduplicates identical text, keeps two
// versions under the same plugin+id coexisting cleanly, publishes safely under concurrent writers with no leftover
// temp files, skips skills without a description, and keeps plugin skills available when the filesystem list is
// unavailable; end-to-end in a real `testHarness`, plugin skills appear in the `skills` prompt section alongside
// filesystem skills, survive both filesystem switches being off, expand via `@skill` mentions (including
// `disable-model-invocation: true`), and refresh when contributions reload.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type ComposeContext,
	type Context,
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	epochNow,
	epochPlus,
	type PiRoamPrincipal,
	Server,
	type TableItem,
	until,
	Workspace,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ExpandedMention } from "@earendil-works/pi-roam/v1/harness";
import { FileError, OneThing } from "@earendil-works/pi-roam/v1/server";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import * as workerApi from "@earendil-works/pi-roam/v1/worker";
import {
	fauxAssistantMessage,
	NodeExecutionEnv,
	type PromptInput,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-roam/v1/worker";
import type { MachineUploader } from "@earendil-works/pi-roam/v1/worker/environments";
import type { Holding, SessionObjects } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	type ExpandAt,
	Expansion,
	type MentionExpanderEntry,
	MentionExpanders,
} from "@earendil-works/pi-roam/v1/worker/mentions";
import { harnessBuiltIns } from "../../../test/support.ts";
import { eventually } from "../../../test/until.ts";
import { SkillsKind } from "../contract.ts";
import { type PluginSkill, PluginSkills } from "../contract.worker.ts";
import { offered } from "../offered.ts";
import { composePluginSkills } from "../plugin-skills.ts";
import { skillMentionWorker } from "../skill-expansion.ts";
import { SkillMention } from "../skill-mention.ts";
import { skillOfText } from "../skills-found.ts";
import { SkillsHeld } from "../skills-held.ts";
import { skillsSection } from "../skills-section.ts";
import { SkillsStore } from "../switches-store.ts";
import { Box } from "./box.ts";
import { writeContributorPlugin } from "./skill-contributor.ts";

const PROMPT = fileURLToPath(new URL("../", import.meta.url));
const ENVIRONMENTS = fileURLToPath(new URL("../../environments/", import.meta.url));
const MENTIONS = fileURLToPath(new URL("../../mentions/", import.meta.url));

/** Formats a SKILL.md document with frontmatter lines and body. */
function skillDoc(frontmatter: string, body = "Follow these instructions.\n"): string {
	return `---\n${frontmatter}\n---\n${body}`;
}

/** An issue reported by the plugin skills composer. */
type ReportedIssue = Parameters<ComposeContext["report"]>[0];

/** `NodeExecutionEnv` with a configurable machine `id` and counters for remote read/write calls. */
class CountingRemoteEnv extends NodeExecutionEnv {
	override readonly id: string;
	readTextFileCalls = 0;
	writeFileCalls = 0;

	constructor(cwd: string, id: string) {
		super({ cwd });
		this.id = id;
	}

	override readTextFile(path: string, ctx: Context) {
		this.readTextFileCalls++;
		return super.readTextFile(path, ctx);
	}

	override writeFile(path: string, content: string | Uint8Array, ctx: Context) {
		this.writeFileCalls++;
		return super.writeFile(path, content, ctx);
	}
}

await describe("PluginSkills", async () => {
	await Promise.all([
		it("exposes the same registry from /v1/worker and /v1/worker/prompt", () => {
			assert.equal(Reflect.get(workerApi, "PluginSkills"), PluginSkills);
		}),

		it("collects valid skills by plugin in table order and reports invalid IDs and duplicates", () => {
			const issues: ReportedIssue[] = [];
			const report = (issue: ReportedIssue) => {
				issues.push(issue);
			};
			const composed = composePluginSkills(
				[
					{
						plugin: "alpha.plugin",
						version: 1,
						value: [
							{ id: "first", text: skillDoc("description: First skill.") },
							{ id: "Bad_Slug", text: skillDoc("description: Invalid slug.") },
							{ id: "../escape", text: skillDoc("description: Traversal slug.") },
							{ id: "first", text: skillDoc("description: Duplicate id in alpha.") },
							{ id: "no-desc", text: skillDoc("name: shared") },
							{ id: "shared-a", text: skillDoc("name: shared\ndescription: Alpha's shared.") },
						],
					},
					{
						plugin: "beta.plugin",
						version: 1,
						value: [
							{ id: "shadowed", text: skillDoc("name: shared\ndescription: Beta's duplicate name.") },
							{ id: "shadowed", text: skillDoc("name: duplicate-id\ndescription: Must not replace it.") },
							{ id: "second", text: skillDoc("description: Second skill.") },
						],
					},
				],
				{ report },
			);

			assert.deepEqual(
				[...composed.active].map(([plugin, item]) => [plugin, item.value.map((s) => s.id)]),
				[
					["alpha.plugin", ["first", "no-desc", "shared-a"]],
					["beta.plugin", ["second"]],
				],
			);
			assert.deepEqual(
				composed.hints.map(({ name }) => name),
				["first", "shared", "second"],
			);
			assert.deepEqual(
				composed.listed.map(({ plugin, id, name, takenBy }) => [plugin, id, name, takenBy ?? null]),
				[
					["alpha.plugin", "first", "first", null],
					["alpha.plugin", "shared-a", "shared", null],
					["beta.plugin", "shadowed", "shared", "alpha.plugin"],
					["beta.plugin", "second", "second", null],
				],
			);
			assert.equal(issues.length, 5);
			assert.match(issues[0]?.message ?? "", /Bad_Slug.*invalid/);
			assert.match(issues[1]?.message ?? "", /\.\.\/escape.*invalid/);
			assert.match(issues[2]?.message ?? "", /id "first" is contributed twice/);
			assert.match(issues[3]?.message ?? "", /skill "shared" is contributed twice/);
			assert.deepEqual(issues[3]?.plugins, ["alpha.plugin", "beta.plugin"]);
			assert.match(issues[4]?.message ?? "", /id "shadowed" is contributed twice/);
			assert.deepEqual(issues[4]?.plugins, ["beta.plugin", "beta.plugin"]);
		}),

		it("rejects unsafe or conflicting companion paths before claiming a skill's name or id", () => {
			for (const paths of [
				[""],
				["/abs"],
				[".."],
				["a/../b"],
				["./foo"],
				["a/."],
				["a//b"],
				["a/"],
				["a\\b"],
				["a\0b"],
				["SKILL.md"],
				["skill.MD"],
				["SKILL.md/foo"],
				["a/b", "a/b"],
				["a", "a/b"],
				["a/b", "a"],
			]) {
				const issues: ReportedIssue[] = [];
				const good = { id: "guide", text: skillDoc("description: Valid.") };
				const bad = { ...good, files: paths.map((path) => ({ path, content: "x" })) };
				const registry = composePluginSkills([{ plugin: "acme", version: 1, value: [bad, good] }], {
					report: (issue) => issues.push(issue),
				});
				assert.deepEqual(registry.active.get("acme")?.value, [good], `invalid paths: ${paths.join(", ")}`);
				assert.equal(issues.length, 1);
				assert.deepEqual(issues[0]?.plugins, ["acme"]);
				assert.match(issues[0]?.message ?? "", /path/);
			}
		}),

		it("keeps interleaved contributions in registry order without changing active order or name winners", () => {
			const { active, hints, listed } = composePluginSkills(
				[
					{ plugin: "earlier", version: 1, value: [{ id: "seed", text: skillDoc("description: Seed.") }] },
					{ plugin: "alpha", version: 1, value: [{ id: "seed", text: skillDoc("description: Shadowed seed.") }] },
					{ plugin: "beta", version: 1, value: [{ id: "shared", text: skillDoc("description: Beta wins.") }] },
					{
						plugin: "alpha",
						version: 1,
						value: [
							{ id: "shared", text: skillDoc("description: Shadowed shared.") },
							{ id: "unique", text: skillDoc("description: Alpha's active skill.") },
						],
					},
				],
				{ report: () => {} },
			);
			assert.deepEqual([...active.keys()], ["earlier", "beta", "alpha"]);
			assert.deepEqual(
				hints.map(({ name }) => name),
				["seed", "shared", "unique"],
			);
			assert.deepEqual(
				listed.map(({ plugin, id, takenBy }) => [plugin, id, takenBy ?? null]),
				[
					["earlier", "seed", null],
					["alpha", "seed", "earlier"],
					["beta", "shared", null],
					["alpha", "shared", "beta"],
					["alpha", "unique", null],
				],
			);
		}),

		it("publishes complete companion trees before SKILL.md, preserving bytes across races and cache hits", async (t) => {
			const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "pi-roam-companions-"));
			t.after(() => rm(root, { recursive: true, force: true }));
			const uploads = new Box<MachineUploader>({ folder: async () => root });
			const script = { path: "scripts/check.sh", content: "#!/bin/sh\necho café\n" };
			const font = { path: "assets/fonts/a.woff2", content: Uint8Array.of(119, 79, 70, 50, 0, 255, 128) };
			const text = skillDoc("description: With files.");
			const bundled = (env: NodeExecutionEnv, files: readonly (typeof script | typeof font)[]) => {
				const held = new SkillsHeld();
				held.attachPlugins(
					new Box(new Map([["acme", { plugin: "acme", value: [{ id: "guide", text, files }] }]])),
					uploads,
				);
				return () => held.bundled(env, context);
			};
			const complete = async (dir: string) => {
				assert.equal(await readFile(join(dir, script.path), "utf8"), script.content);
				assert.deepEqual(await readFile(join(dir, font.path)), Buffer.from(font.content));
			};
			const env = new (class extends CountingRemoteEnv {
				override async renameFile(from: string, to: string, ctx: Context) {
					if (to.endsWith("/SKILL.md")) {
						await complete(dirname(to));
					}
					return super.renameFile(from, to, ctx);
				}
			})(root, "pi-env:remote");
			const load = bundled(env, [script, font]);
			const results = await Promise.all([load(), bundled(env, [font, script])(), bundled(env, [script, font])()]);
			const path = results[0].at(0)?.path;
			assert.ok(path !== undefined);
			for (const skills of results) {
				assert.equal(skills[0]?.path, path);
			}
			assert.equal(await readFile(path, "utf8"), text);
			const dir = dirname(path);
			await complete(dir);
			assert.deepEqual((await readdir(dir)).sort(), ["SKILL.md", "assets", "scripts"]);
			const writes = env.writeFileCalls;
			assert.equal((await load())[0]?.path, path);
			assert.equal((await bundled(env, [font, script])())[0]?.path, path);
			assert.equal(env.writeFileCalls, writes, "warm and cold hits preserve the existing files");
			await rm(join(dir, font.path));
			assert.equal((await load())[0]?.path, path);
			await complete(dir);

			const local = new NodeExecutionEnv({ cwd: root });
			for (const files of [
				[script, { ...font, content: Uint8Array.of(0, 255) }],
				[{ ...script, content: "echo changed" }, font],
				[{ ...script, path: "renamed.sh" }, font],
			]) {
				const changed = (await bundled(local, files)()).at(0)?.path;
				assert.ok(changed !== undefined);
				assert.notEqual(changed, path);
				for (const file of files) {
					assert.deepEqual(await readFile(join(dirname(changed), file.path)), Buffer.from(file.content));
				}
			}
			await complete(dir);
		}),

		it("never publishes through a parent linked outside the uploads folder", async (t) => {
			const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "pi-roam-skill-link-"));
			t.after(() => rm(root, { recursive: true, force: true }));
			const uploads = join(root, "uploads");
			const outside = join(root, "outside");
			await mkdir(uploads);
			await mkdir(outside);
			await symlink(outside, join(uploads, ".plugin-skills"), "junction");
			const held = new SkillsHeld();
			const skill = {
				id: "guide",
				text: skillDoc("description: Guide."),
				files: [{ path: "docs/a", content: "file" }],
			};
			held.attachPlugins(
				new Box(new Map([["acme", { plugin: "acme", value: [skill] }]])),
				new Box<MachineUploader>({ folder: async () => uploads }),
			);
			assert.deepEqual(await held.bundled(new NodeExecutionEnv({ cwd: root }), context), []);
			assert.deepEqual(await readdir(outside), []);
		}),

		it("skips remote cleanup after cancellation and bounds cleanup of an interrupted publish", async (t) => {
			const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "pi-roam-skill-cleanup-"));
			t.after(() => rm(root, { recursive: true, force: true }));
			const held = new SkillsHeld();
			const skill = { id: "guide", text: skillDoc("description: Guide.") };
			held.attachPlugins(
				new Box(new Map([["acme", { plugin: "acme", value: [skill] }]])),
				new Box<MachineUploader>({ folder: async () => root }),
			);
			const turn = withCancel(context);
			const cleanups: Context[] = [];
			const env = new (class extends CountingRemoteEnv {
				override async renameFile(from: string, _to: string, ctx: Context) {
					if (ctx === turn.context) {
						turn.cancel();
					}
					return { ok: false as const, error: new FileError("permission_denied", "denied", from) };
				}
				override remove(...args: Parameters<NodeExecutionEnv["remove"]>) {
					cleanups.push(args[2]);
					return super.remove(...args);
				}
			})(root, "pi-env:remote");
			assert.deepEqual(await held.bundled(env, turn.context), []);
			assert.equal(env.writeFileCalls, 1);
			assert.equal(cleanups.length, 0, "no new request on an aborted link");
			assert.deepEqual(await held.bundled(env, context), []);
			assert.equal(cleanups.length, 1);
			assert.ok(cleanups.at(0)?.abortSignal !== undefined, "cleanup on a live link has a deadline");

			// A remote remove checks the signal before dispatch, but may still be in flight when the turn ends.
			const closing = withCancel(context);
			const pending = Promise.withResolvers<Awaited<ReturnType<NodeExecutionEnv["remove"]>>>();
			t.mock.method(env, "remove", () => {
				closing.cancel();
				return pending.promise;
			});
			try {
				assert.deepEqual(await held.bundled(env, closing.context), []);
			} finally {
				pending.resolve({ ok: true, value: undefined });
			}
		}),

		it("uses the skill folder as a fallback name and skips text without a description", () => {
			const path = "/uploads/.plugin-skills/acme/0123456789ab/helper/SKILL.md";
			assert.deepEqual(skillOfText(path, skillDoc("description: Helps."), "plugin"), {
				name: "helper",
				description: "Helps.",
				path,
				source: "plugin",
				disableModelInvocation: false,
			});
			assert.equal(skillOfText("/p/a/SKILL.md", skillDoc("name: bare"), "plugin"), undefined);
		}),

		it("offered: keeps plugin skills when user and project switches are off, and lets project/user names win when on", () => {
			const entries = [
				{ name: "review", path: "/work/.pi/skills/review/SKILL.md", source: "project" as const },
				{
					name: "review",
					path: "/uploads/.plugin-skills/acme/0123456789ab/review/SKILL.md",
					source: "plugin" as const,
				},
				{
					name: "bundled",
					path: "/uploads/.plugin-skills/acme/0123456789ab/bundled/SKILL.md",
					source: "plugin" as const,
				},
			];
			assert.deepEqual(
				offered(entries, { user: true, project: true }).offered.map((e) => [e.name, e.source]),
				[
					["review", "project"],
					["bundled", "plugin"],
				],
			);
			assert.deepEqual(
				offered(entries, { user: false, project: false }).offered.map((e) => [e.name, e.source]),
				[
					["review", "plugin"],
					["bundled", "plugin"],
				],
			);
		}),

		it("SkillsHeld: materializes content-hashed paths, deduplicates identical text, coexists across versions, and publishes atomically under concurrency", async (t) => {
			const tempDir = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "pi-roam-plugin-skills-"));
			t.after(() => rm(tempDir, { recursive: true, force: true }));

			const uploadsDir = join(tempDir, "uploads");
			const uploads = new Box<MachineUploader>({ folder: async () => uploadsDir });
			const env = new NodeExecutionEnv({ cwd: tempDir });
			const textV1 = skillDoc("description: Bundled v1.", "Version 1.\n");
			const textV2 = skillDoc("description: Bundled v2.", "Version 2.\n");
			const hashV1 = createHash("sha256").update(textV1).digest("hex").slice(0, 12);
			const hashV2 = createHash("sha256").update(textV2).digest("hex").slice(0, 12);
			assert.notEqual(hashV1, hashV2);

			const registry1 = new Box<ReadonlyMap<string, TableItem<readonly PluginSkill[]>>>(
				new Map([
					[
						"acme.tools",
						{
							plugin: "acme.tools",
							value: [
								{ id: "helper", text: textV1 },
								{ id: "no-desc", text: skillDoc("name: no-desc") },
							],
						},
					],
				]),
			);

			// Race 8 workers publishing the same newly installed skill version concurrently.
			const concurrentResults = await Promise.all(
				Array.from({ length: 8 }, () => {
					const workerHeld = new SkillsHeld();
					workerHeld.attachPlugins(registry1, uploads);
					return workerHeld.bundled(env, context);
				}),
			);
			const pathV1 = join(uploadsDir, ".plugin-skills", "acme.tools", hashV1, "helper", "SKILL.md");
			const expectedV1 = [
				{
					name: "helper",
					description: "Bundled v1.",
					path: pathV1,
					source: "plugin" as const,
					disableModelInvocation: false,
				},
			];
			for (const result of concurrentResults) {
				assert.deepEqual(result, expectedV1);
			}
			assert.equal(await readFile(pathV1, "utf8"), textV1);
			assert.deepEqual(
				await readdir(dirname(pathV1)),
				["SKILL.md"],
				"no temp files left behind after concurrent publish",
			);

			// Set an older mtime to prove identical text deduplicates cleanly without rewriting.
			const oldTime = new Date("2020-01-01T00:00:00.000Z");
			await utimes(pathV1, oldTime, oldTime);
			const beforeStat = await stat(pathV1);
			const held1Copy = new SkillsHeld();
			held1Copy.attachPlugins(registry1, uploads);
			assert.deepEqual(await held1Copy.bundled(env, context), expectedV1);
			const afterSameStat = await stat(pathV1);
			assert.equal(afterSameStat.mtimeMs, beforeStat.mtimeMs, "unchanged skill text must not be rewritten");

			// A second worker holding a newer version under the same plugin+id coexists without overwriting v1.
			const registry2 = new Box<ReadonlyMap<string, TableItem<readonly PluginSkill[]>>>(
				new Map([["acme.tools", { plugin: "acme.tools", value: [{ id: "helper", text: textV2 }] }]]),
			);
			const held2 = new SkillsHeld();
			held2.attachPlugins(registry2, uploads);
			const second = await held2.bundled(env, context);
			const pathV2 = join(uploadsDir, ".plugin-skills", "acme.tools", hashV2, "helper", "SKILL.md");
			assert.deepEqual(second, [
				{
					name: "helper",
					description: "Bundled v2.",
					path: pathV2,
					source: "plugin",
					disableModelInvocation: false,
				},
			]);
			assert.equal(await readFile(pathV1, "utf8"), textV1, "v1 file stays intact for worker 1");
			assert.equal(await readFile(pathV2, "utf8"), textV2, "v2 file written separately for worker 2");

			// Available via `at()` even when no filesystem holder is attached (`SkillsList` unavailable).
			const location = {
				machine: ids.thing("this-device", Machine),
				folder: ids.folder(tempDir),
			};
			assert.deepEqual(await held2.at(location, context, env), second);
		}),

		it("caches materialized plugin skills per machine without re-reading on steady-state renders or mentions, and heals same-size edits and removals", async (t) => {
			const tempDir = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "pi-roam-plugin-skills-cache-"));
			t.after(() => rm(tempDir, { recursive: true, force: true }));

			const uploads1 = join(tempDir, "uploads-1");
			const uploads2 = join(tempDir, "uploads-2");
			const remote1 = new CountingRemoteEnv(tempDir, "pi-env:remote-1");
			const remote2 = new CountingRemoteEnv(tempDir, "pi-env:remote-2");
			const uploads = new Box<MachineUploader>({
				folder: async (env) => (env.id === remote1.id ? uploads1 : uploads2),
			});

			const skillText = skillDoc("description: Cached bundled skill.", "# Cached\nStep one.\n");
			const hash = createHash("sha256").update(skillText).digest("hex").slice(0, 12);
			const path1 = join(uploads1, ".plugin-skills", "acme.cached", hash, "helper", "SKILL.md");
			const path2 = join(uploads2, ".plugin-skills", "acme.cached", hash, "helper", "SKILL.md");

			const registry = new Box<ReadonlyMap<string, TableItem<readonly PluginSkill[]>>>(
				new Map([["acme.cached", { plugin: "acme.cached", value: [{ id: "helper", text: skillText }] }]]),
			);
			const held = new SkillsHeld();
			held.attachPlugins(registry, uploads);

			// Register `skillMentionWorker` on a minimal host so we exercise the real mention expander.
			let expander: MentionExpanderEntry | undefined;
			const host = createHost<PiRoamPrincipal>({
				address: Server(),
				principal: { kind: "server" },
				onError: (error) => assert.fail(error.kind),
			});
			t.after(() => host.close(context));
			const holding = new Box<Holding | undefined | null>(undefined);
			await host.load(
				[
					{
						name: "test.mentions",
						facet: defineFacet((facetHost, self) => {
							facetHost.serve(MentionExpanders, {
								compose: (table) => {
									const map = new Map<string, TableItem<MentionExpanderEntry>>();
									for (const { plugin, value } of table) {
										for (const entry of value) {
											map.set(entry.type.name, { plugin, value: entry });
											if (entry.type.name === SkillMention.name) {
												expander = entry;
											}
										}
									}
									return map;
								},
							});
							skillMentionWorker(self, held, holding);
						}),
					},
				],
				context,
			);
			assert.ok(expander !== undefined, "skill mention expander registered");
			const skillExpander = expander;

			const section = skillsSection(undefined, held);
			const read: PromptInput["read"] = {
				snapshot: () => Promise.reject(new Error("unused")),
				snapshotAsOf: () => Promise.reject(new Error("unused")),
			};
			const agent: PromptInput["agent"] = {
				thinkingLevel: "off",
				policy: workerApi.DEFAULT_COMPACTION_POLICY,
				persistence: "standard",
				hostedPersistentModels: [],
				renewPersistentDeadline: false,
				extensions: [],
				tools: [],
				callable: [],
				deferred: [],
				sections: [],
			};
			const renderPrompt = (env: CountingRemoteEnv) =>
				section.render(
					{ conversationId: ROOT_CONVERSATION_ID, agent, policy: agent.policy, env, shown: {}, read },
					context,
				);
			const workspace = ids.workspace("w1");
			const objects: SessionObjects = {
				here: host.hold(Workspace, { workspace }, context),
				agent: host.hold(AgentKind.contract, { workspace, thing: ids.thing("a1", AgentKind) }, context),
				given: async () => "not-given",
			};
			const expandMention = async (env: CountingRemoteEnv) => {
				const at: ExpandAt = {
					objects,
					conversation: ROOT_CONVERSATION,
					tools: async () => ({
						location: { machine: ids.thing("remote", Machine), folder: ids.folder(tempDir) },
						env,
					}),
					envAt: async () => env,
				};
				return host.root(async (ctx) => {
					assert.deepEqual(await skillExpander.worker.available({ name: "helper" }, at, ctx), {
						kind: "readable",
					});
					return skillExpander.worker.expand(
						{ name: "helper" },
						at,
						{ bytes: 64_000, lines: 1_000, images: 0 },
						ctx,
					);
				}, context);
			};

			// Initial render writes once and never reads back over the remote connection.
			const firstPrompt = await renderPrompt(remote1);
			assert.ok(firstPrompt?.includes(`<location>${path1}</location>`) === true);
			assert.equal(remote1.writeFileCalls, 1);
			assert.equal(remote1.readTextFileCalls, 0);

			// Repeated prompt renders and mentions hit the in-memory cache with zero remote readFile or writeFile calls.
			for (let i = 0; i < 3; i++) {
				assert.equal(await renderPrompt(remote1), firstPrompt);
				const expanded = await expandMention(remote1);
				assert.equal(expanded.kind, "expanded");
				assert.deepEqual(expanded.attributes, [["path", path1]]);
				const text = expanded.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
				assert.equal(
					text,
					`<skill name="helper" location="${path1}">\nReferences are relative to ${dirname(path1)}.\n\n# Cached\nStep one.\n</skill>`,
				);
			}
			assert.equal(remote1.readTextFileCalls, 0, "steady-state renders and mentions must not call readTextFile");
			assert.equal(remote1.writeFileCalls, 1, "steady-state renders and mentions must not rewrite SKILL.md");

			// Second machine tracks and materializes its own path independently.
			const secondMachinePrompt = await renderPrompt(remote2);
			assert.ok(secondMachinePrompt?.includes(`<location>${path2}</location>`) === true);
			assert.equal(remote2.writeFileCalls, 1);
			assert.equal(remote2.readTextFileCalls, 0);
			assert.equal(await readFile(path2, "utf8"), skillText);

			// Same-size external edit with shifted mtime triggers content validation and re-materializes true text.
			const tampered = skillDoc("description: Cached bundled skill.", "# Tamper\nStep one.\n");
			assert.equal(Buffer.byteLength(tampered, "utf8"), Buffer.byteLength(skillText, "utf8"));
			await writeFile(path1, tampered);
			const bumped = new Date(Date.now() + 5_000);
			await utimes(path1, bumped, bumped);

			await renderPrompt(remote1);
			assert.equal(await readFile(path1, "utf8"), skillText, "same-size tampered file healed");
			assert.equal(remote1.readTextFileCalls, 1, "single content validation read on mtime shift");
			assert.equal(remote1.writeFileCalls, 2, "healed file rewritten once");

			// Back to steady state: zero reads or writes.
			await renderPrompt(remote1);
			await expandMention(remote1);
			assert.equal(remote1.readTextFileCalls, 1);
			assert.equal(remote1.writeFileCalls, 2);

			// Vanished file on the remote machine is detected via fileInfo and re-materialized without a remote read.
			await rm(path1);
			const afterRemoval = await expandMention(remote1);
			assert.equal(afterRemoval.kind, "expanded");
			assert.equal(await readFile(path1, "utf8"), skillText, "removed file re-materialized");
			assert.equal(remote1.readTextFileCalls, 1, "removal re-materializes without readTextFile");
			assert.equal(remote1.writeFileCalls, 3, "removed file rewritten once");

			// Cold cache after reload/clear validates pre-existing file once without rewriting, then returns to 0 reads.
			held.notifyPluginSkills();
			await renderPrompt(remote1);
			assert.equal(remote1.readTextFileCalls, 2, "cold cache validates pre-existing file content once");
			assert.equal(remote1.writeFileCalls, 3, "cold cache does not rewrite valid pre-existing file");
			await renderPrompt(remote1);
			await expandMention(remote1);
			assert.equal(remote1.readTextFileCalls, 2, "steady state after cold validation stays at 0 extra reads");
			assert.equal(remote1.writeFileCalls, 3);

			// Non-missing fileInfo/read errors skip publishing rather than overwriting without evidence.
			const deniedStatEnv = new (class extends CountingRemoteEnv {
				override async fileInfo(p: string) {
					return { ok: false as const, error: new FileError("permission_denied", "denied", p) };
				}
			})(tempDir, "pi-env:denied-stat");
			assert.deepEqual(await held.bundled(deniedStatEnv, context), []);
			assert.equal(deniedStatEnv.writeFileCalls, 0, "permission_denied on fileInfo must not overwrite");

			const deniedReadEnv = new (class extends CountingRemoteEnv {
				override async readTextFile(p: string) {
					this.readTextFileCalls++;
					return { ok: false as const, error: new FileError("permission_denied", "denied", p) };
				}
			})(tempDir, "pi-env:denied-read");
			const deniedUploads = new Box<MachineUploader>({ folder: async () => uploads1 });
			const deniedHeld = new SkillsHeld();
			deniedHeld.attachPlugins(registry, deniedUploads);
			assert.deepEqual(await deniedHeld.bundled(deniedReadEnv, context), []);
			assert.equal(deniedReadEnv.readTextFileCalls, 1);
			assert.equal(deniedReadEnv.writeFileCalls, 0, "permission_denied on readTextFile must not overwrite");
		}),

		it("PluginSkills in a real session harness: renders with filesystem skills, survives switches off, expands via @skill, and refreshes on reload", async (t) => {
			const pluginDir = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "pi-roam-plugin-skills-contrib-"));
			t.after(() => rm(pluginDir, { recursive: true, force: true }));

			await writeContributorPlugin(pluginDir, [
				{
					id: "bundled-guide",
					text: skillDoc("description: Guides bundled workflows.", "# Bundled Guide\nUse the bundled workflow.\n"),
				},
				{
					id: "review",
					text: skillDoc("description: Plugin review skill.", "# Plugin Review\nFrom plugin.\n"),
				},
				{
					id: "secret-deploy",
					text: skillDoc(
						"description: Mention-only deploy.\ndisable-model-invocation: true",
						"# Deploy\nRun deploy steps.\n",
					),
				},
			]);

			const leaveOut = harnessBuiltIns("prompt", "mentions");
			const server = await testServer(
				{ plugins: [TEST_MODEL_PROVIDER, pluginDir], leaveOut, bases: "installed" },
				context,
			);
			const cleanup: { harness?: Awaited<ReturnType<typeof testHarness>> } = {};
			t.after(async () => {
				await cleanup.harness?.close(context);
				await server.close(context);
			});

			const work = await mkdtemp(join(server.home, "work-"));
			const oneDevice = await server.host.get(OneThing, { kind: ThisDevice.name }, context);
			const rawMachine = await until(oneDevice.thing, (thing) => thing !== "", within("This device", context));
			oneDevice.release();
			const machine = ids.thing(rawMachine, Machine);
			const activeHarness = await testHarness(
				server,
				{ plugins: [PROMPT, ENVIRONMENTS, MENTIONS, pluginDir], location: { machine, folder: ids.folder(work) } },
				context,
			);
			cleanup.harness = activeHarness;

			const askSections = (done: (sections: ReadonlyMap<string, string>) => boolean) => {
				let tries = 0;
				return eventually(async () => {
					activeHarness.respond([fauxAssistantMessage("ok")]);
					assert.equal((await activeHarness.ask(`try ${++tries}`, context)).status, "done");
					return activeHarness.sections();
				}, done);
			};

			const expandMention = async (name: string, source?: "plugin"): Promise<ExpandedMention> => {
				const subject = source === undefined ? { name } : { name, source };
				await activeHarness.harness(context);
				const { mentions } = await activeHarness.host.root(
					async (ctx) =>
						(await ctx.get(Expansion, {})).expand(
							{
								conversation: ROOT_CONVERSATION,
								text: `@${name}`,
								mentions: [{ type: SkillMention.name, subject, label: name, at: 0, end: name.length + 1 }],
								deadline: epochPlus(epochNow(), 30_000),
							},
							ctx,
						),
					context,
				);
				const mention = mentions.at(0);
				assert.ok(mention !== undefined, "expanded mention returned");
				return mention;
			};

			const textOf = (mention: ExpandedMention) =>
				mention.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

			// Project skill wins on name clash; plugin's `bundled-guide` appears alongside; `secret-deploy` omitted from prompt.
			const projectReview = join(work, ".pi/skills/review/SKILL.md");
			await mkdir(dirname(projectReview), { recursive: true });
			await writeFile(projectReview, skillDoc("description: Project review skill.", "# Project Review\n"));

			const initial = await askSections(
				(sections) =>
					sections.get("skills")?.includes("<name>bundled-guide</name>") === true &&
					sections.get("skills")?.includes("<name>review</name>") === true,
			);
			const promptText = initial.get("skills") ?? "";
			assert.ok(
				promptText.includes(`<location>${projectReview}</location>`),
				"project skill wins when project switch is on",
			);
			assert.doesNotMatch(promptText, /Plugin review skill/);
			assert.doesNotMatch(promptText, /secret-deploy/, "disable-model-invocation stays out of prompt");
			assert.match(textOf(await expandMention("review")), /Project Review/);
			assert.match(textOf(await expandMention("review", "plugin")), /From plugin\./);

			const locMatch = promptText.match(
				/<name>bundled-guide<\/name>\s*<description>[^<]+<\/description>\s*<location>([^<]+)<\/location>/,
			);
			const materializedPath = locMatch?.[1];
			assert.ok(
				materializedPath !== undefined && materializedPath.length > 0,
				"bundled-guide location present in prompt",
			);
			assert.match(materializedPath, /\.plugin-skills\/[^/]+\/[0-9a-f]{12}\/bundled-guide\/SKILL\.md$/);
			assert.ok(
				materializedPath.startsWith(
					join(workerApi.envPathsOn(process.platform, {}, server.home).uploads, ".plugin-skills"),
				),
			);
			assert.match(await readFile(materializedPath, "utf8"), /Use the bundled workflow/);

			// Turning off both user and project switches drops project `review`, exposes plugin `review` and keeps `bundled-guide`.
			const oneSkills = await server.host.get(OneThing, { kind: SkillsKind.name }, context);
			const rawSkillsThing = await until(oneSkills.thing, (id) => id !== "", within("Pi's skills", context));
			oneSkills.release();
			const skillsThing = ids.thing(rawSkillsThing, SkillsKind);
			await (await server.host.get(SkillsStore, {}, context)).set(
				{ thing: skillsThing, switches: { user: false, project: false } },
				context,
			);
			const afterSwitchesOff = await askSections(
				(sections) => sections.get("skills")?.includes("Plugin review skill.") === true,
			);
			const afterText = afterSwitchesOff.get("skills") ?? "";
			assert.ok(afterText.includes("<name>bundled-guide</name>"));
			assert.doesNotMatch(afterText, /Project review skill/);

			// `@bundled-guide` and `@secret-deploy` (disable-model-invocation: true) both expand from materialized files.
			const expandedGuide = await expandMention("bundled-guide");
			assert.equal(expandedGuide.mention.outcome, "expanded");
			assert.match(textOf(expandedGuide), /<skill name="bundled-guide" location="[^"]+\/bundled-guide\/SKILL\.md">/);
			assert.match(textOf(expandedGuide), /Use the bundled workflow\./);

			const expandedDeploy = await expandMention("secret-deploy");
			assert.equal(expandedDeploy.mention.outcome, "expanded");
			assert.match(
				textOf(expandedDeploy),
				/<skill name="secret-deploy" location="[^"]+\/secret-deploy\/SKILL\.md">/,
			);
			assert.match(textOf(expandedDeploy), /Run deploy steps\./);

			// Reloading contributor plugin updates the prompt section on the next request.
			await writeContributorPlugin(pluginDir, [
				{
					id: "reloaded-skill",
					text: skillDoc("description: Added after reload.", "# Reloaded\nFresh body.\n"),
				},
			]);
			// Apply checks the source directly, even if the file watcher has not delivered a change.
			assert.equal((await server.apply(context)).stopped, undefined);
			await activeHarness.reload(context);

			const afterReload = await askSections(
				(sections) =>
					sections.get("skills")?.includes("<name>reloaded-skill</name>") === true &&
					sections.get("skills")?.includes("<name>bundled-guide</name>") === false,
			);
			assert.match(afterReload.get("skills") ?? "", /Added after reload\./);
			await (await server.host.get(SkillsStore, {}, context)).set(
				{ thing: skillsThing, switches: { user: true, project: true } },
				context,
			);
			await askSections((sections) => sections.get("skills")?.includes("Project review skill.") === true);
			assert.equal((await expandMention("review", "plugin")).mention.outcome, "unavailable");
		}),
	]);
});
