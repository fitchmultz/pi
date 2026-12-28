// The skills lists a session's worker holds: one `SkillsList` per location a conversation of the session works at now.
// Each is held as the session's agents (the machine rule: Work on the machine) in a child of the skills part's effect
// context, so a hold ends with it. A location appearing is held at once (a move warms the new place's list); one left
// is let go with its child context, so a move back and forth keeps no listener per move. The server finds and follows
// the skills; the worker only reads what arrived last. A location asked for before the follower heard of it (a request
// prepared before `locations` changed) is held at once, kept by the next sync if a conversation works there.

import { createHash, randomUUID } from "node:crypto";
import {
	awaitWithContext,
	type ComposeContext,
	type Context,
	type NativeWatchable,
	type Reference,
	type RegistryTable,
	type TableItem,
	until,
	type WorkspaceId,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
import { type ExecutionEnv, hold } from "@earendil-works/pi-roam/v1/worker";
import type { MachineUploader } from "@earendil-works/pi-roam/v1/worker/environments";
import type { OpenHarness, SessionObjects } from "@earendil-works/pi-roam/v1/worker/harness";
import type { PluginSkill } from "./contract.worker.ts";
import { locationKey } from "./listed-location.ts";
import { skillFile } from "./skill-file.ts";
import { skillOfText } from "./skills-found.ts";
import { type OfferedSkill, type Skill, SkillsList } from "./skills-list.ts";

/** One held list, and the end of its hold (its child context's). */
type Held = { readonly ref: Reference<typeof SkillsList>; readonly release: () => void };

/** Where the lists are held: the session's workspace, and the context that ends them. */
type Holder = { readonly workspace: WorkspaceId; readonly context: Context };

/** The registry of the open harness (`SessionHarness`): `undefined` while none is open. */
type Harnesses = NativeWatchable<OpenHarness | undefined>;

/** The composed `PluginSkills` registry, keyed by plugin name in table order. */
type PluginSkillsMap = ReadonlyMap<string, TableItem<readonly PluginSkill[]>>;

/** Where `PluginSkills` is read from. */
type PluginSkillsSource = NativeWatchable<PluginSkillsMap>;

/** Where the target machine's uploads folder is read from (`MachineUploads`). */
type MachineUploadsSource = NativeWatchable<MachineUploader>;

/** In-memory source of a materialized plugin skill on a machine (`SkillsHeld.bundledSource`). */
type BundledSkillSource = {
	readonly text: string;
	readonly dir: string;
};

/** Cached materialization state for one materialized `SKILL.md` path on a machine (`env.id`). */
type MaterializedEntry = BundledSkillSource & {
	readonly byteLength: number;
	readonly mtimeMs: number;
	readonly skill: OfferedSkill;
};

/** Allowed slug for a plugin skill's path component (`contract.worker.ts`). */
const SKILL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Safe single path segment for a plugin's folder under `.plugin-skills`. */
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * `PluginSkills`' composer: collects valid skills by plugin name in table order, reporting and skipping invalid IDs,
 * duplicate IDs within a plugin, and duplicate skill names across plugins (first by table order wins).
 */
export function pluginSkillsByPlugin(
	table: RegistryTable<readonly PluginSkill[]>,
	{ report }: ComposeContext,
): PluginSkillsMap {
	const grouped = new Map<string, { readonly skills: PluginSkill[]; readonly ids: Set<string> }>();
	const seenNames = new Map<string, string>();
	for (const { value, plugin } of table) {
		for (const skill of value) {
			if (!SKILL_ID.test(skill.id)) {
				report({
					message: `the plugin skill id "${skill.id}" is invalid (expected [a-z0-9][a-z0-9-]{0,63})`,
					plugins: [plugin],
				});
				continue;
			}
			let entry = grouped.get(plugin);
			if (entry?.ids.has(skill.id)) {
				report({
					message: `the plugin skill id "${skill.id}" is contributed twice`,
					plugins: [plugin, plugin],
				});
				continue;
			}
			const parsed = skillFile(skill.text);
			if (parsed.description !== undefined) {
				const name = parsed.name ?? skill.id;
				const owner = seenNames.get(name);
				if (owner !== undefined) {
					report({
						message: `the plugin skill "${name}" is contributed twice`,
						plugins: [owner, plugin],
					});
					continue;
				}
				seenNames.set(name, plugin);
			}
			if (entry === undefined) {
				entry = { skills: [], ids: new Set() };
				grouped.set(plugin, entry);
			}
			entry.ids.add(skill.id);
			entry.skills.push(skill);
		}
	}
	const result = new Map<string, TableItem<readonly PluginSkill[]>>();
	for (const [plugin, { skills }] of grouped) result.set(plugin, { plugin, value: skills });
	return result;
}

/** The worker's skills lists (see the file's head). */
export class SkillsHeld {
	/** Where the open harness is read (`attach`); let go of at `close`. */
	#harnesses: Harnesses | undefined;
	/** Plugin-contributed bundled skills (`attachPlugins`); let go of at `close`. */
	#pluginSkills: PluginSkillsSource | undefined;
	/** Target-machine uploads folder resolver (`attachPlugins`); let go of at `close`. */
	#uploads: MachineUploadsSource | undefined;
	readonly #onPluginSkills = new Set<() => void>();
	#holder: Holder | undefined;
	readonly #held = new Map<string, Held>();
	/** Materialized plugin skills tracked per machine (`env.id`) by content-addressed `SKILL.md` path. */
	readonly #materialized = new Map<string, Map<string, MaterializedEntry>>();
	/** Settle once the harness registry was handed over and once a holder was given, for good. */
	readonly #attached = Promise.withResolvers<void>();
	readonly #holding = Promise.withResolvers<void>();

	/** Takes `harnesses` (the registry of the open harness), read for where each conversation works. */
	attach(harnesses: Harnesses): void {
		this.#harnesses = harnesses;
		this.#attached.resolve();
	}

	/** Takes `pluginSkills` (`PluginSkills`) and `uploads` (`MachineUploads`), for materializing bundled plugin skills. */
	attachPlugins(pluginSkills: PluginSkillsSource, uploads?: MachineUploadsSource): void {
		this.#pluginSkills = pluginSkills;
		this.#uploads = uploads;
		this.#materialized.clear();
	}

	/** Subscribes `changed` to reloads of `PluginSkills`; returns the unsubscribe callback. */
	onPluginSkills(changed: () => void): () => void {
		this.#onPluginSkills.add(changed);
		return () => this.#onPluginSkills.delete(changed);
	}

	/** Notifies listeners that `PluginSkills` contributions changed. */
	notifyPluginSkills(): void {
		this.#materialized.clear();
		for (const changed of [...this.#onPluginSkills]) changed();
	}

	/** Lets go of the harness and plugin registries (the object's end); the lists held end with their holder. */
	close(): void {
		this.#harnesses = undefined;
		this.#pluginSkills = undefined;
		this.#uploads = undefined;
		this.#onPluginSkills.clear();
		this.#materialized.clear();
	}

	/**
	 * Holds a list for each location the open harness's conversations work at now, lets go of the others (every one
	 * while none is open). It reads the locations itself, so a late caller never brings back earlier ones.
	 */
	sync(): void {
		const locations = Object.values(this.#harnesses?.value?.locations.value ?? {});
		const wanted = new Set(locations.map((location) => locationKey(location)));
		for (const [key, { release }] of this.#held) {
			if (wanted.has(key)) continue;
			release();
			this.#held.delete(key);
		}
		for (const location of locations) this.#heldAt(location);
	}

	/**
	 * Holds the lists as the agents of `objects`' session until `context` ends (the skills part's effect context: its
	 * end lets every list go, and the next effect holds them again).
	 */
	hold(objects: SessionObjects, context: Context): void {
		const holder: Holder = { workspace: objects.here.info.value.workspace, context };
		this.#holder = holder;
		// Held under the earlier context, which lets them go at its end.
		this.#held.clear();
		context.abortSignal?.addEventListener(
			"abort",
			() => {
				if (this.#holder !== holder) return;
				this.#holder = undefined;
				this.#held.clear();
			},
			{ once: true },
		);
		this.sync();
		this.#holding.resolve();
	}

	/**
	 * Resolves once a holder is given and each list of the locations the open harness's conversations work at now had its
	 * first look or was refused before it: the part's readiness, which the open harness asks for, so the first request
	 * lists its skills; rejects when `context` ends (one refused while its first look runs is waited for until then).
	 */
	async ready(context: Context): Promise<void> {
		await awaitWithContext(Promise.all([this.#attached.promise, this.#holding.promise]), context);
		// Now, not when the follower hears of the locations: that comes later than the settings that changed them.
		this.sync();
		await Promise.all([...this.#held.values()].map(({ ref }) => looked(ref, context)));
	}

	/** Where `conversation` works now; `undefined` while no harness is open or it works nowhere. */
	location(conversation: ConversationKey, context: Context): Promise<Location | undefined> {
		return this.#harnesses?.value?.location(conversation, context) ?? Promise.resolve(undefined);
	}

	/**
	 * Materializes current `PluginSkills` contributions onto the machine of `env` under
	 * `<uploads>/.plugin-skills/<plugin>/<hash12>/<skill.id>/SKILL.md` (creating parent directories and writing only
	 * when missing or changed, without re-reading unchanged cached files) and returns the skills with `source: "plugin"`,
	 * skipping any without a description.
	 * Hashing the content into the directory path lets two workers holding different versions of a skill during reload
	 * coexist without overwriting each other, while identical versions share one path.
	 */
	async bundled(env: ExecutionEnv, context: Context): Promise<readonly OfferedSkill[]> {
		const contributions = this.#pluginSkills?.value;
		if (contributions === undefined || contributions.size === 0) return [];
		const cache = this.#materialized.get(env.id) ?? new Map<string, MaterializedEntry>();
		this.#materialized.set(env.id, cache);
		const uploadsDir = await this.#uploadsFolder(env, context);
		if (uploadsDir === undefined) return [];
		const entries: { readonly plugin: string; readonly skill: PluginSkill }[] = [];
		for (const [plugin, { value }] of contributions) {
			for (const skill of value) entries.push({ plugin, skill });
		}
		const materialized = await Promise.all(
			entries.map(({ plugin, skill }) => materializeSkill(env, uploadsDir, plugin, skill, cache, context)),
		);
		return materialized.filter((skill): skill is OfferedSkill => skill !== undefined);
	}

	/** The in-memory text and folder of a materialized plugin skill at `path` on `env`'s machine, if cached. */
	bundledSource(env: ExecutionEnv, path: string): BundledSkillSource | undefined {
		return this.#materialized.get(env.id)?.get(path);
	}

	/**
	 * The skills found at `location`, in the order found (project, then user, then plugin-contributed bundled skills
	 * materialized through `env` when given). When the filesystem list is unavailable (no Work, unreachable, or no
	 * holder), any materialized plugin skills remain available; returns `undefined` only when neither filesystem nor
	 * plugin skills are available.
	 */
	async at(location: Location, context: Context, env?: ExecutionEnv): Promise<readonly OfferedSkill[] | undefined> {
		const [fsSkills, pluginSkills] = await Promise.all([
			this.#filesystemAt(location, context),
			env === undefined ? Promise.resolve<readonly OfferedSkill[]>([]) : this.bundled(env, context),
		]);
		if (fsSkills === undefined && pluginSkills.length === 0) return undefined;
		if (fsSkills === undefined) return pluginSkills;
		return pluginSkills.length === 0 ? fsSkills : [...fsSkills, ...pluginSkills];
	}

	/** The filesystem skills at `location`, or `undefined` when unavailable. */
	async #filesystemAt(location: Location, context: Context): Promise<readonly Skill[] | undefined> {
		const held = this.#heldAt(location);
		if (held === undefined) return undefined;
		const { ref } = held;
		const look = await looked(ref, context);
		// Read again: the list may have been let go of (a move) or refused after its look was found, before this goes on.
		return ref.state.value.kind === "live" && look?.kind === "found" ? look.skills : undefined;
	}

	/** The target machine's uploads folder for `env`, or `undefined` when unavailable. */
	async #uploadsFolder(env: ExecutionEnv, context: Context): Promise<string | undefined> {
		const source = this.#uploads;
		if (source === undefined) return undefined;
		try {
			return await source.value.folder(env, context);
		} catch (error) {
			if (context.abortSignal?.aborted === true) throw error;
			return undefined;
		}
	}

	/** `location`'s list: held already, or held now when a holder is there. */
	#heldAt(location: Location): Held | undefined {
		const key = locationKey(location);
		const held = this.#held.get(key);
		if (held !== undefined || this.#holder === undefined) return held;
		const made = this.#holdNow(location, this.#holder);
		this.#held.set(key, made);
		return made;
	}

	/**
	 * `location`'s list, held as the session's agents until it is let go or `holder`'s context ends (a child context of
	 * it, ended at the let go).
	 */
	#holdNow({ machine, folder }: Location, holder: Holder): Held {
		const child = withCancel(holder.context);
		const ref = hold(SkillsList, { workspace: holder.workspace, machine, folder }, child.context);
		return { ref, release: () => child.cancel() };
	}
}

/**
 * `ref`'s first look, once it had one; `undefined` when it was refused or ended before; rejects when `context` ends,
 * also for one refused while its first look runs.
 */
async function looked(ref: Held["ref"], context: Context) {
	const state = await until(ref.state, (value) => value.kind !== "loading", context);
	return state.kind === "live" ? until(ref.looked, ({ kind }) => kind !== "reading", context) : undefined;
}

/** A single safe path component for `plugin` under `.plugin-skills`. */
function safePluginSegment(plugin: string): string {
	if (SAFE_SEGMENT.test(plugin) && plugin !== "." && plugin !== "..") return plugin;
	const sanitized = plugin.replaceAll(/[^A-Za-z0-9._-]/g, "_");
	return sanitized === "" || sanitized === "." || sanitized === ".." ? "_plugin" : sanitized;
}

/**
 * Materializes `skill` of `plugin` at `<uploadsDir>/.plugin-skills/<plugin>/<hash12>/<skill.id>/SKILL.md` through
 * `env`, skipping full reads when `cache` already verified the file at the same `size` and `mtimeMs`, validating
 * content on cold/shifted/raced hits, and atomically publishing via a sibling temp file + `renameFile` when missing or
 * changed; returns `undefined` if it has no description or cannot be written.
 */
async function materializeSkill(
	env: ExecutionEnv,
	uploadsDir: string,
	plugin: string,
	skill: PluginSkill,
	cache: Map<string, MaterializedEntry>,
	context: Context,
): Promise<OfferedSkill | undefined> {
	const hash = createHash("sha256").update(skill.text).digest("hex").slice(0, 12);
	const dir = await env.joinPath([uploadsDir, ".plugin-skills", safePluginSegment(plugin), hash, skill.id], context);
	if (!dir.ok) return undefined;
	const path = await env.joinPath([dir.value, "SKILL.md"], context);
	if (!path.ok) return undefined;
	const cached = cache.get(path.value);
	const info = await env.fileInfo(path.value, context);
	if (!info.ok && info.error.code !== "not_found") return undefined;
	if (
		cached !== undefined &&
		cached.text === skill.text &&
		info.ok &&
		info.value.kind === "file" &&
		info.value.size === cached.byteLength &&
		info.value.mtimeMs === cached.mtimeMs
	) {
		return cached.skill;
	}
	cache.delete(path.value);

	const parsed = skillOfText(path.value, skill.text, "plugin");
	if (parsed === undefined) return undefined;
	const byteLength = Buffer.byteLength(skill.text, "utf8");
	const remember = (mtimeMs: number): OfferedSkill => {
		cache.set(path.value, { dir: dir.value, text: skill.text, byteLength, mtimeMs, skill: parsed });
		return parsed;
	};

	if (info.ok && info.value.kind === "file" && info.value.size === byteLength) {
		const existing = await env.readTextFile(path.value, context);
		if (!existing.ok) {
			if (existing.error.code !== "not_found") return undefined;
		} else if (existing.value === skill.text) {
			return remember(info.value.mtimeMs);
		}
	}

	const made = await env.createDir(dir.value, { recursive: true }, context);
	if (!made.ok) return undefined;
	const tmp = await env.joinPath([dir.value, `.SKILL.md.tmp-${randomUUID()}`], context);
	if (!tmp.ok) return undefined;
	const wrote = await env.writeFile(tmp.value, skill.text, context);
	if (!wrote.ok) {
		await env.remove(tmp.value, { force: true }, context);
		return undefined;
	}
	const renamed = await env.renameFile(tmp.value, path.value, context);
	if (!renamed.ok) {
		await env.remove(tmp.value, { force: true }, context);
		const raced = await env.readTextFile(path.value, context);
		if (!raced.ok || raced.value !== skill.text) return undefined;
	}
	const written = await env.fileInfo(path.value, context);
	if (!written.ok || written.value.kind !== "file" || written.value.size !== byteLength) return undefined;
	return remember(written.value.mtimeMs);
}
