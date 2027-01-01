// A shared source's watch and concurrent reads. A report carries the affected candidate, not a request to walk again.

import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context, withCancel } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import type { InstructionFile, InstructionSnapshot } from "./instruction-sources.ts";
import { answered, fromRoot, present } from "./machine-paths.ts";
import { GLOBAL_FOLDER, NAMES } from "./project-context.ts";

export const READING: InstructionSnapshot = { kind: "reading" };
export const UNAVAILABLE: InstructionSnapshot = { kind: "unavailable" };
const UNWATCHED: InstructionSnapshot = { kind: "unwatched" };

type Watcher = Extract<Awaited<ReturnType<ExecutionEnv["watch"]>>, { ok: true }>["value"];
type CandidateFolder = {
	readonly folder: string;
	readonly paths: readonly string[];
	file: InstructionFile | undefined;
};

/** Watches before reading, coalesces callers, and never publishes a pass overtaken by another report. */
export class InstructionReader {
	readonly #env: ExecutionEnv;
	readonly #folder: string | undefined;
	readonly #own: ReturnType<typeof withCancel>;
	readonly #publish: (snapshot: InstructionSnapshot) => void;
	readonly #folders = new Map<string, CandidateFolder>();
	readonly #paths = new Map<string, CandidateFolder>();
	#hints = new Set<string>();
	#opening: Promise<void> | undefined;
	#watch: Watcher | undefined;
	#snapshot = READING;
	#all = true;
	#invalid = false;
	#running: Promise<void> | undefined;
	#failed = false;
	#stopped = false;

	constructor(
		env: ExecutionEnv,
		folder: string | undefined,
		publish: (snapshot: InstructionSnapshot) => void,
		context: Context,
	) {
		this.#env = env;
		this.#folder = folder;
		this.#publish = publish;
		this.#own = withCancel(context);
		this.#start();
	}

	/** The value after every read or invalidation already in flight; callers share the uncancelled read. */
	async current(): Promise<InstructionSnapshot> {
		this.#start();
		await this.#opening;
		if (this.#snapshot === UNAVAILABLE && this.#watch !== undefined && !this.#failed) {
			this.#all = true;
			this.#refresh();
		}
		while (this.#running !== undefined) {
			await this.#running;
		}
		return this.#snapshot;
	}

	/** Stops a late watcher too and waits for any pass to release its environment. */
	async close(): Promise<void> {
		this.#stopped = true;
		this.#own.cancel();
		await this.#opening;
		await this.#watch?.stop(BACKGROUND_CONTEXT);
		await this.#running;
	}

	#start(): void {
		if (this.#opening === undefined && !this.#stopped) {
			this.#opening = this.#open(this.#folder).catch(() => {
				this.#set(UNAVAILABLE);
				this.#opening = undefined;
			});
		}
	}

	async #open(folder: string | undefined): Promise<void> {
		const folders =
			folder === undefined
				? [answered(await this.#env.absolutePath(GLOBAL_FOLDER, this.#own.context))]
				: await fromRoot(this.#env, folder, this.#own.context);
		await Promise.all(
			folders.map(async (path) => {
				const paths = await Promise.all(
					NAMES.map(async (name) => answered(await this.#env.joinPath([path, name], this.#own.context))),
				);
				return { folder: path, paths, file: undefined };
			}),
		).then((scopes) => {
			this.#folders.clear();
			this.#paths.clear();
			for (const scope of scopes) {
				this.#folders.set(scope.folder, scope);
				for (const path of scope.paths) {
					this.#paths.set(path, scope);
				}
			}
		});
		if (this.#stopped) {
			return;
		}
		const started = await this.#env.watch(
			[...this.#paths.keys()].map((path) => ({ path })),
			(report) => {
				switch (report.kind) {
					case "failed":
						this.#failed = true;
						this.#set(UNWATCHED);
						return;
					case "overflow":
						this.#all = true;
						break;
					case "paths":
						for (const path of report.paths) {
							this.#hints.add(path);
						}
						break;
				}
				this.#refresh();
			},
			this.#own.context,
		);
		if (!started.ok) {
			this.#set(UNWATCHED);
			return;
		}
		this.#watch = started.value;
		this.#refresh();
	}

	#refresh(): void {
		if (this.#watch === undefined || this.#running !== undefined || this.#failed || this.#stopped) {
			return;
		}
		this.#running = this.#scan()
			.catch(() => {
				this.#invalid = true;
				if (this.#active()) {
					this.#set(UNAVAILABLE);
				}
			})
			.finally(() => {
				this.#running = undefined;
				if (this.#stopped || this.#own.context.abortSignal?.aborted === true) {
					return;
				}
				if (!this.#failed && this.#pending()) {
					this.#refresh();
				}
			});
	}

	async #scan(): Promise<void> {
		do {
			const all = this.#all || this.#invalid;
			const hints = this.#hints;
			this.#all = false;
			this.#hints = new Set();
			const scopes = all ? [...this.#folders.values()] : await this.#affected(hints);
			const covered = new Set<string>();
			// An error in one folder must not overtake a still-running sibling or leave half a new snapshot.
			const results = await Promise.allSettled(
				scopes.map(async (scope) => {
					// This read also covers reports that arrived during candidate probes. Later reports still restart it.
					for (const path of scope.paths) {
						if (this.#hints.delete(path)) {
							covered.add(path);
						}
					}
					return { scope, file: await readFolder(this.#env, scope, this.#own.context) };
				}),
			);
			if (!this.#active()) {
				return;
			}
			if (!results.every((result) => result.status === "fulfilled")) {
				// The failed read did not cover the reports; retain their retry.
				for (const path of covered) {
					this.#hints.add(path);
				}
				this.#invalid = true;
				this.#set(UNAVAILABLE);
				return;
			}
			for (const { value } of results) {
				value.scope.file = value.file;
			}
			this.#invalid = false;
		} while (this.#pending());
		const files = [...this.#folders.values()].flatMap(({ file }) => (file === undefined ? [] : [file]));
		if (this.#snapshot.kind !== "ready" || !sameFiles(this.#snapshot.files, files)) {
			this.#set({ kind: "ready", revision: randomUUID(), files });
		}
	}

	/** Probe candidates only where the selected file did not already require rereading the folder. */
	async #affected(paths: ReadonlySet<string>): Promise<readonly CandidateFolder[]> {
		const hints = [...paths];
		if (hints.some((path) => !this.#paths.has(path))) {
			return [...this.#folders.values()];
		}
		const scopes = await Promise.all(
			hints.map(async (path) => {
				const scope = this.#paths.get(path);
				if (scope === undefined) {
					return;
				}
				if (scope.file !== undefined && paths.has(scope.file.path)) {
					return scope;
				}
				// Even a shadowed name may be another link to the selected file.
				return present(await this.#env.canonicalPath(path, this.#own.context)) === undefined ? undefined : scope;
			}),
		);
		return [...new Set(scopes.filter((scope) => scope !== undefined))];
	}

	#set(snapshot: InstructionSnapshot): void {
		if (this.#stopped || this.#own.context.abortSignal?.aborted === true || this.#snapshot === snapshot) {
			return;
		}
		this.#snapshot = snapshot;
		this.#publish(snapshot);
	}

	#active(): boolean {
		return !this.#stopped && !this.#failed;
	}

	#pending(): boolean {
		return this.#all || this.#hints.size > 0;
	}
}

/** Read the first readable name. An empty override still shadows the folder's other files. */
async function readFolder(
	env: ExecutionEnv,
	scope: CandidateFolder,
	context: Context,
): Promise<InstructionFile | undefined> {
	const realFolder = present(await env.canonicalPath(scope.folder, context));
	if (realFolder === undefined) {
		return undefined;
	}
	for (const path of scope.paths) {
		const read = await env.readTextFile(path, context);
		if (read.ok) {
			return { path, text: read.value.replace(/^\uFEFF/u, ""), realFolder };
		}
		if (read.error.code !== "is_directory") {
			present(read);
		}
	}
	return undefined;
}

/** A sibling hint that found no change publishes nothing. */
function sameFiles(a: readonly InstructionFile[], b: readonly InstructionFile[]): boolean {
	return (
		a.length === b.length &&
		a.every(({ path, text, realFolder }, i) => {
			const file = b.at(i);
			return file?.path === path && file.text === text && file.realFolder === realFolder;
		})
	);
}
