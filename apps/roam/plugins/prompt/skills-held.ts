// The skills lists a session's worker holds: one `SkillsList` per location a conversation of the session works at now.
// Each is held as the session's agents (the machine rule: Work on the machine) in a child of the skills part's effect
// context, so a hold ends with it. A location appearing is held at once (a move warms the new place's list); one left
// is let go with its child context, so a move back and forth keeps no listener per move. The server finds and follows
// the skills; the worker only reads what arrived last. A location asked for before the follower heard of it (a request
// prepared before `locations` changed) is held at once, kept by the next sync if a conversation works there.

import { createHash, randomUUID } from "node:crypto";
import {
	appendedPath,
	awaitWithContext,
	type Context,
	type NativeWatchable,
	parentPath,
	pathBelow,
	type Reference,
	until,
	type WorkspaceId,
	withAbortSignal,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
import { type ExecutionEnv, hold } from "@earendil-works/pi-roam/v1/worker";
import type { MachineUploader } from "@earendil-works/pi-roam/v1/worker/environments";
import type { OpenHarness, SessionObjects } from "@earendil-works/pi-roam/v1/worker/harness";
import type { PluginSkill } from "./contract.worker.ts";
import { locationKey } from "./listed-location.ts";
import type { PluginSkillsMap } from "./plugin-skills.ts";
import { skillOfText } from "./skills-found.ts";
import { type OfferedSkill, type Skill, SkillsList } from "./skills-list.ts";

/** One held list, and the end of its hold (its child context's). */
type Held = { readonly ref: Reference<typeof SkillsList>; readonly release: () => void };

/** Where the lists are held: the session's workspace, and the context that ends them. */
type Holder = { readonly workspace: WorkspaceId; readonly context: Context };

/** The registry of the open harness (`SessionHarness`): `undefined` while none is open. */
type Harnesses = NativeWatchable<OpenHarness | undefined>;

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
	readonly mtimes: ReadonlyMap<string, number>;
	readonly skill: OfferedSkill;
};

/** Safe single path segment for a plugin's folder under `.plugin-skills`. */
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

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
		const root = await directory(env, uploadsDir, true, context);
		if (root === undefined) return [];
		const parents = new Map<string, Promise<string | undefined>>();
		// Share the walk across companions and skills, but check again on each render, even for cached files.
		const targetOf = async (path: string) => {
			const names = pathBelow(uploadsDir, path);
			if (!names?.length) return undefined;
			let parent = root;
			for (const name of names.slice(0, -1)) {
				const child = appendedPath(parent, name)!;
				let pending = parents.get(child);
				if (!pending) {
					pending = directory(env, child, false, context);
					parents.set(child, pending);
				}
				const placed = await pending;
				if (placed === undefined || !pathBelow(root, placed)?.length) return undefined;
				parent = placed;
			}
			return appendedPath(parent, names[names.length - 1]!);
		};
		const entries: { readonly plugin: string; readonly skill: PluginSkill }[] = [];
		for (const [plugin, { value }] of contributions) {
			for (const skill of value) entries.push({ plugin, skill });
		}
		const materialized = await Promise.all(
			entries.map(({ plugin, skill }) => materializeSkill(env, uploadsDir, plugin, skill, cache, targetOf, context)),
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

/** Only the uploads root may need recursive creation. Resolve each child before descending into it. */
async function directory(env: ExecutionEnv, path: string, recursive: boolean, context: Context) {
	let real = await env.canonicalPath(path, context);
	if (!real.ok && real.error.code === "not_found") {
		// Another worker can win mkdir; the resolved directory is what counts.
		await env.createDir(path, { recursive }, context);
		real = await env.canonicalPath(path, context);
	}
	return real.ok ? real.value : undefined;
}

/** A single safe path component for `plugin` under `.plugin-skills`. */
function safePluginSegment(plugin: string): string {
	if (SAFE_SEGMENT.test(plugin) && plugin !== "." && plugin !== "..") return plugin;
	const sanitized = plugin.replaceAll(/[^A-Za-z0-9._-]/g, "_");
	return sanitized === "" || sanitized === "." || sanitized === ".." ? "_plugin" : sanitized;
}

/**
 * Materializes `skill` of `plugin` at `<uploadsDir>/.plugin-skills/<plugin>/<hash12>/<skill.id>/SKILL.md` through
 * `env`. Every writer publishes complete companions before the root document. A concurrent worker can only
 * replace a file with identical bytes. Recheck companions too, in case a file was removed between uses.
 */
async function materializeSkill(
	env: ExecutionEnv,
	uploadsDir: string,
	plugin: string,
	skill: PluginSkill,
	cache: Map<string, MaterializedEntry>,
	targetOf: (path: string) => Promise<string | undefined>,
	context: Context,
): Promise<OfferedSkill | undefined> {
	const files = skill.files ?? [];
	const digest = createHash("sha256").update(skill.text);
	// 0xff cannot occur in UTF-8. Frame each path and payload by byte length, preserving text-only hashes.
	if (files.length > 0) {
		digest.update(Uint8Array.of(0xff));
	}
	for (const { path, content } of files.toSorted((a, b) => Number(a.path > b.path) - Number(a.path < b.path))) {
		digest
			.update(`${Buffer.byteLength(path)}:`)
			.update(path)
			.update(`${Buffer.byteLength(content)}:`)
			.update(content);
	}
	const hash = digest.digest("hex").slice(0, 12);
	const dir = await env.joinPath([uploadsDir, ".plugin-skills", safePluginSegment(plugin), hash, skill.id], context);
	if (!dir.ok) return undefined;
	const path = await env.joinPath([dir.value, "SKILL.md"], context);
	if (!path.ok) return undefined;
	const cached = cache.get(path.value);
	const parsed = cached?.skill ?? skillOfText(path.value, skill.text, "plugin");
	if (parsed === undefined) return undefined;
	const mtimes = new Map<string, number>();
	const publish = async (target: string, content: string | Uint8Array) => {
		const placed = await targetOf(target);
		if (placed === undefined) return false;
		const mtime = await publishFile(env, placed, content, cached?.mtimes.get(target), context);
		if (mtime === undefined) return false;
		mtimes.set(target, mtime);
		return true;
	};
	const companions = await Promise.all(
		files.map(async (file) => {
			const target = await env.joinPath([dir.value, file.path], context);
			return target.ok && publish(target.value, file.content);
		}),
	);
	if (companions.includes(false) || !(await publish(path.value, skill.text))) return undefined;
	cache.set(path.value, { dir: dir.value, text: skill.text, mtimes, skill: parsed });
	return parsed;
}

/** The verified file's mtime. Leave unreadable files alone; validate a concurrent winner before trusting it. */
async function publishFile(
	env: ExecutionEnv,
	path: string,
	content: string | Uint8Array,
	verified: number | undefined,
	context: Context,
): Promise<number | undefined> {
	const info = await env.fileInfo(path, context);
	if (!info.ok && info.error.code !== "not_found") return undefined;
	const byteLength = Buffer.byteLength(content);
	const matches = async () => {
		if (typeof content === "string") {
			const read = await env.readTextFile(path, context);
			if (!read.ok) return read.error.code === "not_found" ? false : undefined;
			return read.value === content;
		}
		const read = await env.readBinaryFile(path, context);
		if (!read.ok) return read.error.code === "not_found" ? false : undefined;
		return Buffer.compare(read.value, content) === 0;
	};
	if (info.ok && info.value.kind === "file" && info.value.size === byteLength) {
		if (verified === info.value.mtimeMs) return verified;
		const same = await matches();
		if (same === undefined) return undefined;
		if (same) return info.value.mtimeMs;
	}

	const published = await atomicWrite(env, path, content, context);
	if (published === "failed" || context.abortSignal?.aborted === true) return undefined;
	if (published === "raced" && (await matches()) !== true) return undefined;
	const written = await env.fileInfo(path, context);
	if (!written.ok || written.value.kind !== "file" || written.value.size !== byteLength) return undefined;
	return written.value.mtimeMs;
}

/** Only rename a finished sibling file. A concurrent writer may have won even when rename fails. */
async function atomicWrite(
	env: ExecutionEnv,
	path: string,
	content: string | Uint8Array,
	context: Context,
): Promise<"published" | "raced" | "failed"> {
	const dir = parentPath(path);
	if (dir === undefined) return "failed";
	const tmp = await env.joinPath([dir, `.tmp-${randomUUID()}`], context);
	if (!tmp.ok) return "failed";
	const stillPlaced = async (ctx: Context) => {
		const current = await env.canonicalPath(dir, ctx);
		return current.ok && current.value === dir;
	};
	if (!(await stillPlaced(context))) return "failed";
	let renamed = false;
	try {
		if (!(await env.writeFile(tmp.value, content, context)).ok) return "failed";
		if (!(await stillPlaced(context))) return "failed";
		renamed = (await env.renameFile(tmp.value, path, context)).ok;
		return renamed ? "published" : "raced";
	} finally {
		if (!renamed && context.abortSignal?.aborted !== true) {
			// A remote remove may stop checking cancellation once sent. Bound the wait as well as the request.
			const cleanup = withAbortSignal(AbortSignal.timeout(1_000), context);
			// Best effort: cleanup must not replace the original write or rename result.
			await awaitWithContext(
				stillPlaced(cleanup).then(async (safe) => {
					if (safe) await env.remove(tmp.value, { force: true }, cleanup);
				}),
				cleanup,
			).catch(() => {});
		}
	}
}
