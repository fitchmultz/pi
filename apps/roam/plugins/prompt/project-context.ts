// The AGENTS.md files kind's prompt sections: a heading, then one section per `AGENTS.md` file keyed by its path.
// A section per file, so an edited or a new file sends only its own section, and the update the model reads names the
// file. The hands' global file is read only when the hands are another machine: on This device it is the server's
// file. A folder reached twice on one machine (the same real path) is read once, where it came first. The part has a
// section for every file the loads know in any location; a request renders only its own, and with none of its own
// leaves the heading out too, so nothing about AGENTS.md is sent, as pi does. A thing that goes away keeps its last
// switches here until the harness gives the part again without it (plugins.md §7).

import { type Context, withTicks } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv, PromptSection } from "@earendil-works/pi-roam/v1/worker";
import type { HeldThing } from "@earendil-works/pi-roam/v1/worker/harness";
import type { AgentsFilesKind, AgentsFilesSwitches } from "./contract.ts";
import type { InstructionFile } from "./instruction-sources.ts";
import type { AgentsLoads } from "./loads.ts";

/** An AGENTS.md files thing the agent holds. */
type Held = HeldThing<typeof AgentsFilesKind>;

/** A file or folder an environment watches (Durable's `WatchTarget`). */
export type WatchTarget = Parameters<ExecutionEnv["watch"]>[0][number];

/** What a section's render gets (Durable's `PromptInput`). */
type PromptInput = Parameters<PromptSection["render"]>[0];

/** One file the section shows: its full path as the folder it was found in names it, and its text. */
type AgentsFile = {
	readonly path: string;
	readonly text: string;
	/** The environment it was read through: which machine it is on. */
	readonly fs: ExecutionEnv;
};

/**
 * One file as the prompt gets it: its section's key (its path; see `projectContextFiles`) and its text tagged with that
 * path (its section's text).
 */
export type ContextFile = {
	readonly key: string;
	readonly tagged: string;
	/** The key in the already built section set if the machine was just renamed. */
	readonly registeredKey?: string;
};

/** A folder to look in (its full path), and the environment that reads it. */
type Folder = { readonly fs: ExecutionEnv; readonly path: string; readonly file?: InstructionFile };

/**
 * The sections of `nearest`, the nearest AGENTS.md files thing the agent holds (`undefined`: none held): the heading,
 * then one per key of `keys` (the files' keys the loads know, in prompt order), each rendering its file where the
 * request's conversation gets it (as `loads` keep the files of its location, by `nearest`'s switches now).
 */
export function projectContextSections(
	nearest: Held | undefined,
	loads: AgentsLoads,
	keys: readonly string[],
): readonly PromptSection[] {
	// Every section renders from the same turn's files, including an unwatched source read on demand.
	const names = loads.names();
	const requests = new WeakMap<PromptInput, Promise<readonly ContextFile[]>>();
	const files = (input: PromptInput, context: Context): Promise<readonly ContextFile[]> => {
		const prior = requests.get(input);
		if (prior !== undefined) return prior;
		const read = nearest === undefined ? undefined : withTicks(nearest.ref, "read");
		if (read === undefined) return Promise.resolve(NO_FILES);
		const reading = loads.files(
			input.conversationId,
			input.env,
			{
				serverGlobal: read.serverGlobal.value,
				machineGlobal: read.machineGlobal.value,
				workingFolder: read.workingFolder.value,
			},
			context,
			names,
		);
		requests.set(input, reading);
		return reading;
	};
	return [
		{
			key: HEADING_KEY,
			tag: false,
			render: async (input, context) => ((await files(input, context)).length === 0 ? undefined : HEADING),
		},
		...keys.map(
			(key): PromptSection => ({
				key,
				tag: false,
				render: async (input, context) =>
					(await files(input, context)).find((file) => (file.registeredKey ?? file.key) === key)?.tagged,
			}),
		),
	];
}

/** The heading section's key: pi's name for the files' prompt part. */
const HEADING_KEY = "project_context";

/** No file. */
const NO_FILES: readonly ContextFile[] = [];

/** What the agent reads before the files. */
const HEADING = "Project-specific instructions and guidelines:";

/**
 * The files `switches` ask for, read now on the server's machine (`server`) and through `env` (on the machine named
 * `machine`), each with its key, its path and its text tagged as its section shows it, in order. A file's key is its
 * path on the server's machine, else `<machine>:<path>`: two machines may have a file at one path (the same home path
 * on both), and each needs a section of its own. A machine whose name is unknown (a request whose location is not
 * known) is named by its environment's id.
 */
export async function projectContextFiles(
	switches: AgentsFilesSwitches,
	server: ExecutionEnv,
	env: ExecutionEnv | undefined,
	context: Context,
	machine?: string,
	provided?: {
		readonly serverGlobal: readonly InstructionFile[] | undefined;
		readonly machineGlobal: readonly InstructionFile[] | undefined;
		readonly workingFolder: readonly InstructionFile[] | undefined;
		readonly remote: boolean;
		readonly registeredName: string | undefined;
	},
): Promise<readonly ContextFile[]> {
	return (await agentsFiles(switches, server, env, context, provided)).map((file) => {
		const local = file.fs === server || !(provided?.remote ?? file.fs.id !== server.id);
		const key = local ? file.path : `${machine ?? file.fs.id}:${file.path}`;
		const registered = provided?.registeredName;
		return {
			key,
			tagged: tagged(file),
			...(!local && registered !== undefined && registered !== machine
				? { registeredKey: `${registered}:${file.path}` }
				: {}),
		};
	});
}

/** The global file's folder on the machine, before `~` is resolved. */
export const GLOBAL_FOLDER = "~/.config/pi";

/** The files `switches` ask for, read on the server's machine and through `env`, in order (see the file's head). */
async function agentsFiles(
	switches: AgentsFilesSwitches,
	server: ExecutionEnv,
	env: ExecutionEnv | undefined,
	context: Context,
	provided: Parameters<typeof projectContextFiles>[5],
): Promise<readonly AgentsFile[]> {
	const source = (
		fs: ExecutionEnv,
		files: readonly InstructionFile[] | undefined,
		read: () => Promise<readonly Folder[]>,
	) => (files === undefined ? read() : files.map((file) => ({ fs, path: file.realFolder, file })));
	const [serverGlobal, machineGlobal, workingFolder] = await Promise.all([
		switches.serverGlobal
			? source(server, provided?.serverGlobal, () => resolved(server, GLOBAL_FOLDER, context))
			: [],
		// On This device the hands' global file is the server's: its own switch decides it alone.
		switches.machineGlobal && env !== undefined && (provided?.remote ?? env.id !== server.id)
			? source(env, provided?.machineGlobal, () => resolved(env, GLOBAL_FOLDER, context))
			: [],
		switches.workingFolder && env !== undefined ? source(env, provided?.workingFolder, () => walk(env, context)) : [],
	]);
	const folders = await distinct(
		[...serverGlobal, ...machineGlobal, ...workingFolder],
		context,
		server,
		provided?.remote,
	);
	const found = await Promise.all(
		folders.map((folder) =>
			folder.file === undefined ? fileIn(folder, context) : { fs: folder.fs, ...folder.file },
		),
	);
	// A read that failed for the abort counted as no file: the section is not rendered from what was left.
	context.abortSignal?.throwIfAborted();
	return found.filter((file): file is AgentsFile => file !== undefined && file.text !== "");
}

/** `path` as a full path on `fs`'s machine (`~` its home), as a list: none when it doesn't resolve. */
async function resolved(fs: ExecutionEnv, path: string, context: Context): Promise<readonly Folder[]> {
	const absolute = await fs.absolutePath(path, context);
	return absolute.ok ? [{ fs, path: absolute.value }] : [];
}

/** The working folder of `env` and every folder above it, from the root down. */
async function walk(env: ExecutionEnv, context: Context): Promise<readonly Folder[]> {
	// `"."`, not `env.cwd`: a relative working folder resolved against itself would name another folder.
	const [cwd] = await resolved(env, ".", context);
	return cwd === undefined ? [] : (await fromRoot(env, cwd.path, context)).map((path) => ({ fs: env, path }));
}

/** `folder` and every folder above it, from the root down to `folder`, each a full path as the machine writes it. */
async function fromRoot(env: ExecutionEnv, folder: string, context: Context): Promise<readonly string[]> {
	const folders = [folder];
	for (;;) {
		const parent = await env.joinPath([folders[0]!, ".."], context);
		if (!parent.ok || parent.value === folders[0]) return folders;
		folders.unshift(parent.value);
	}
}

/**
 * `folders` that exist, each once: the first of those that are one folder on one machine (the same file namespace and
 * real path: the global folder reached again by the walk, or through a link), keeping its path as shown. A file linked
 * from another folder is not followed: its folders differ, so it can come twice.
 */
async function distinct(
	folders: readonly Folder[],
	context: Context,
	server: ExecutionEnv,
	remote: boolean | undefined,
): Promise<readonly Folder[]> {
	const real = await Promise.all(
		folders.map(async ({ fs, path, file }) => {
			if (file !== undefined) return file.realFolder;
			const canonical = await fs.canonicalPath(path, context);
			return canonical.ok ? canonical.value : undefined;
		}),
	);
	const seen = new Map<string, Set<string>>();
	return folders.filter(({ fs }, i) => {
		const path = real[i];
		// A folder that doesn't resolve doesn't exist (or can't be reached): it holds no file to read.
		if (path === undefined) return false;
		const namespace = remote === undefined ? fs.id : fs === server || !remote ? "server" : "machine";
		const paths = seen.get(namespace) ?? new Set<string>();
		if (paths.has(path)) return false;
		seen.set(namespace, paths.add(path));
		return true;
	});
}

/** The names a folder's file may have, the first readable one taken: pi's, in pi's order. */
export const NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

/** `folder`'s file: the first of `NAMES` that reads as a text file, its byte-order mark dropped; none: `undefined`. */
async function fileIn({ fs, path: folder }: Folder, context: Context): Promise<AgentsFile | undefined> {
	for (const name of NAMES) {
		const path = await fs.joinPath([folder, name], context);
		if (!path.ok) continue;
		const read = await fs.readTextFile(path.value, context);
		if (!read.ok) continue;
		return { path: path.value, text: read.value.startsWith(BOM) ? read.value.slice(1) : read.value, fs };
	}
	return undefined;
}

/** A byte-order mark: Node's UTF-8 decoding of a whole file keeps it. */
const BOM = "\uFEFF";

/** `file` as the section shows it: tagged with its path, as pi does. */
export function tagged({ path, text }: Pick<AgentsFile, "path" | "text">): string {
	return `<project_instructions path="${path}">\n${text}\n</project_instructions>`;
}
