// Fixtures for component tests that use real plugin roots, scripts, and rollout steps.

import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "../../../src/context/index.ts";
import { local, str } from "../../../src/contracts/index.ts";
import type { createHost, LoadReport, ReloadReport } from "../../../src/host/index.ts";
import {
	createPlugins,
	type Discovery,
	type PluginChoice,
	type PluginRoot,
	type Plugins,
	type PluginsOptions,
	type PluginsState,
	type RolloutHost,
	type RolloutStep,
} from "../../../src/node/plugins/index.ts";
import { waitFor } from "../../wait-for.ts";
import { HOST_PACKAGES, kindsOf, settleFileEvents, tempRoot, writeFiles, writePlugin } from "./support.ts";

/**
 * Puts the link `staged` where the link `path` is: renamed over it (on POSIX at once); Windows renames over no
 * directory link, so there the old one is removed first.
 */
export function replaceLink(staged: string, path: string): void {
	if (process.platform === "win32") {
		unlinkSync(path);
	}
	renameSync(staged, path);
}

/** An npm that installs nothing. */
export const NO_NPM = { npmCommand: [process.execPath, "-e", "process.exit(0)", "--"] };

type HeldNpm = {
	readonly install: NonNullable<PluginsOptions["install"]>;
	readonly started: () => Promise<void>;
	readonly release: () => void;
	readonly rearm: () => void;
};

/**
 * An npm that installs nothing and is held until `release()` (`started()` waits until it runs; `rearm()` before another
 * install). The child polls for its release and gives up after 60 s (exit 1), so a failed test never leaves it
 * running; a test also aborts its install's context in `finally` (`held`).
 */
export async function heldNpm(): Promise<HeldNpm> {
	const tools = await tempRoot();
	const [started, go] = [join(tools, "started"), join(tools, "go")];
	await writeFiles(tools, {
		"npm.mjs": [
			'import { existsSync, writeFileSync } from "node:fs";',
			`writeFileSync(${JSON.stringify(started)}, "");`,
			"const until = Date.now() + 60_000;",
			`const released = () => existsSync(${JSON.stringify(go)});`,
			"const wait = () => (released() ? process.exit(0) : Date.now() > until ? process.exit(1) : setTimeout(wait, 5));",
			"wait();",
		].join("\n"),
	});
	return {
		install: { npmCommand: [process.execPath, join(tools, "npm.mjs")] },
		started: () => waitFor(() => expect(readFileSync(started, "utf8")).toBe("")),
		release: () => writeFileSync(go, ""),
		rearm: () => {
			rmSync(go, { force: true });
			rmSync(started, { force: true });
		},
	};
}

/**
 * Runs `plugins.installDependencies(name)` with npm held (`npm`) while `during` runs, then releases it; the install's
 * context is aborted and its end awaited whatever happens, so no npm child outlives the test.
 */
export async function held(plugins: Plugins, name: string, npm: HeldNpm, during: () => Promise<void>): Promise<void> {
	npm.rearm();
	const controller = new AbortController();
	const installing = plugins.installDependencies(name, withAbortSignal(controller.signal, context));
	try {
		await npm.started();
		await during();
		npm.release();
		await installing;
	} finally {
		controller.abort(new Error("the test ended"));
		await installing.catch(() => {});
	}
}

/** A plugin `dir` serving `Item` labelled `label` from its worker facet. */
export async function itemPlugin(root: string, dir: string, label: string): Promise<void> {
	await writePlugin(root, dir, { "worker.ts": itemSource(dir, label) });
}

/** The worker facet of `itemPlugin`'s plugin `dir`. */
export function itemSource(dir: string, label: string): string {
	return [
		'import { constant, defineFacet, local, str } from "@earendil-works/chord";',
		`const Item = local("test.${dir}", { version: 1, params: {}, members: { label: str() } });`,
		`export default defineFacet((host) => host.serve(Item, () => ({ label: constant(${JSON.stringify(label)}) })));`,
	].join("\n");
}

/** The report of an in-process step's one host. */
export function reportOf(hosts: readonly RolloutHost[]): ReloadReport {
	const entry = hosts.at(0);
	if (entry === undefined || entry.kind !== "reloaded") {
		throw new Error("no report");
	}
	return entry.report;
}

/** A component over one root with the standard fixture modules. */
export async function component(root: string): Promise<{ plugins: Plugins }> {
	await settleFileEvents();
	const plugins = createPlugins(
		{
			roots: [root],
			kinds: kindsOf(HOST_PACKAGES),
			onError: () => {},
		},
		context,
	);
	await settleFileEvents();
	return { plugins };
}

/** The failures of a report as plugin names. */
export const failedNames = (report: { readonly failed: readonly { readonly plugin: string }[] }): string[] =>
	report.failed.map(({ plugin }) => plugin);

/** A rollout step for browser builds that ships nothing: an apply's pages. */
export const NO_PAGES = step("web");

/**
 * A worker facet showing the polls folder's copied contract file (not evaluated: the steps here have no hosts). The
 * folder holds no plugin: a repository of contracts, reported, its files the root's.
 */
export const readerOf = (dir: string): string =>
	`import { title } from "../${dir}/contract.ts";\nexport default title;`;
/** The worker facet that shows the polls plugin’s copied title. */
export const reader = readerOf("polls");
/** A contract file whose `title` is `text`. */
export const titled = (text: string): string => `export const title = ${JSON.stringify(text)};`;
/** A step of `worker` facets with no running hosts (a workers step with no sessions). */
export const noHosts = step("worker", "workers");

/** The component over `root`, and what `reader`'s current worker script shows (its value or its errors). */
export async function readerComponent(root: string): Promise<{ plugins: Plugins; shows: () => string | undefined }> {
	const { plugins } = await component(root);
	const shows = () => {
		const built = plugins.current("worker")?.find(({ plugin }) => plugin.name === "reader")?.built;
		return built?.kind === "failed" ? built.errors.join("; ") : showsOf(plugins, "worker");
	};
	return { plugins, shows };
}

/** The `VALUE_*` that plugin `reader`'s current script of `kind` shows, `undefined` without a script. */
export function showsOf(plugins: Plugins, kind: string): string | undefined {
	const built = plugins.current(kind)?.find(({ plugin }) => plugin.name === "reader")?.built;
	return built?.kind === "script" ? /"(VALUE_\w+)"/.exec(built.source)?.[1] : undefined;
}

/** A server and a worker step with no hosts, and the facets each was given, step after step. */
export function recordingSteps(): { readonly steps: RolloutStep[]; readonly shipped: string[][] } {
	const shipped: string[][] = [];
	const steps: RolloutStep[] = ["server", "worker"].map((kind) => ({
		name: kind,
		kinds: [kind],
		reload: async (built) => {
			shipped.push(built.facets.map(({ facet }) => facet));
			return { hosts: [] };
		},
	}));
	return { steps, shipped };
}

/** Browser facets with no host modules. */
export const WEB = { web: { platform: "browser", hostPackages: [] } } as const;

/** The source or build errors of the only browser facet. */
export async function webOf(plugins: Plugins): Promise<string> {
	const built = (await plugins.scripts("web", context))[0].built;
	return built.kind === "script" ? built.source : built.errors.join("; ");
}

/**
 * The component over a root holding `files` (`options.base`: base code), with synchronous edits of the root (`write`,
 * `drop`, `link`), the marks after a verify (`marks`), and the `VALUE_*` each plugin's current script of a kind shows.
 */
export async function probed(
	files: Readonly<Record<string, string>>,
	options: { readonly base?: readonly string[] } = {},
): Promise<{
	plugins: Plugins;
	at: (path: string) => string;
	write: (path: string, text: string) => void;
	drop: (path: string) => void;
	link: (path: string, target: string, type?: "file" | "dir") => void;
	marks: () => Promise<PluginsState>;
	shows: (kind?: string) => Record<string, string | undefined>;
}> {
	const root = await realpath(await tempRoot());
	await writeFiles(root, files);
	await settleFileEvents();
	const plugins = createPlugins(
		{
			roots: [root],
			kinds: kindsOf(HOST_PACKAGES),
			install: NO_NPM,
			onError: () => {},
			...options,
		},
		context,
	);
	const at = (path: string) => join(root, ...path.split("/"));
	const write = (path: string, text: string) => {
		mkdirSync(dirname(at(path)), { recursive: true });
		writeFileSync(at(path), text);
	};
	const drop = (path: string) => rmSync(at(path), { recursive: true });
	const link = (path: string, target: string, type: "file" | "dir" = "file") => {
		mkdirSync(dirname(at(path)), { recursive: true });
		rmSync(at(path), { force: true });
		symlinkSync(target, at(path), type);
	};
	const readMarks = () => marks(plugins);
	const shows = (kind = "worker") =>
		Object.fromEntries(
			(plugins.current(kind) ?? []).map(({ plugin, built }) => [
				plugin.name,
				built.kind === "script" ? /"(VALUE_\w+)"/.exec(built.source)?.[1] : "failed",
			]),
		);
	return { plugins, at, write, drop, link, marks: readMarks, shows };
}

/** A rollout step for one kind with no running hosts. */
export function step(kind: string, name = kind): RolloutStep {
	return { name, kinds: [kind], reload: async () => ({ hosts: [] }) };
}

/** A step that rejects and stops the rest of a rollout. */
export function stoppingStep(kind: string, name = kind): RolloutStep {
	return {
		...step(kind, name),
		reload: async () => {
			throw new Error("test: the step stopped");
		},
	};
}

/** The original and edited facet sources used in disk comparison tests. */
export const A = 'export default "VALUE_A";';
/** A facet source distinguishable from A in the current scripts. */
export const B = 'export default "VALUE_B";';

/** The app's choice to exclude the given plugin names. */
export const off = (...names: string[]): Map<string, PluginChoice> =>
	new Map(names.map((name) => [name, { kind: "exclude", reason: "Turned off" }]));

/**
 * The component over `roots`, whose `select` answers `answer(found)` (by default the map `choices` holds now); every
 * `found` it was asked with recorded in `asked`.
 */
export const selecting = async (
	roots: readonly PluginRoot[],
	options: {
		readonly answer?: (found: Discovery) => Promise<ReadonlyMap<string, PluginChoice>>;
		readonly install?: PluginsOptions["install"];
	} = {},
): Promise<{
	plugins: Plugins;
	asked: Discovery[];
	state: { choices: ReadonlyMap<string, PluginChoice> };
}> => {
	await settleFileEvents();
	const asked: Discovery[] = [];
	const state: { choices: ReadonlyMap<string, PluginChoice> } = { choices: new Map() };
	const answer = options.answer ?? (async () => state.choices);
	const plugins = createPlugins(
		{
			roots,
			kinds: kindsOf(HOST_PACKAGES),
			...(options.install === undefined ? {} : { install: options.install }),
			select: (found) => {
				asked.push(found);
				return answer(found);
			},
			onError: () => {},
		},
		context,
	);
	await settleFileEvents();
	return { plugins, asked, state };
};

const labelDeclaration = { version: 1, params: {}, members: { label: str() } } as const;

/** The plugin fixture's local contract. */
export const typeOf = (
	name: string,
): ReturnType<typeof local<string, typeof labelDeclaration.params, 1, typeof labelDeclaration.members>> =>
	local(`test.${name}`, labelDeclaration);

/** Loads a host with the standard fixture modules. */
export const load = (plugins: Plugins, host: ReturnType<typeof createHost>, kind: string): Promise<LoadReport> =>
	plugins.load(host, { kind, core: [], modules: HOST_PACKAGES }, context);

/** Reads the marks after a fresh disk comparison. */
export const marks = async (plugins: Plugins): Promise<PluginsState> => {
	await plugins.changedBase(context);
	return plugins.state.value;
};

/** A step of `kinds` whose one host failed. */
export const crashing = (kinds: readonly string[]): RolloutStep => ({
	name: kinds.join(),
	kinds,
	reload: async () => ({ hosts: [{ kind: "failed", host: "w1", error: new Error("crashed") }] }),
});

/** The selected names in a current set, if the set has been made. */
export const namesOf = (
	scripts: readonly { readonly plugin: { readonly name: string } }[] | undefined,
): string[] | undefined => scripts?.map(({ plugin }) => plugin.name).sort();
