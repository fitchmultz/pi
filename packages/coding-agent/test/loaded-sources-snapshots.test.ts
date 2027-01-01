import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BroadcastChannel } from "node:worker_threads";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearExtensionCache, loadExtensionsCached } from "../src/core/extensions/loader.ts";
import { findStaleSources, getLoadedCodeSources } from "../src/core/loaded-sources.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { SourceInfo } from "../src/core/source-info.ts";
import { watchStaleSources } from "../src/extensions/restart/watch.ts";
import * as fsWatch from "../src/utils/fs-watch.ts";

let root: string;
let pkg: string;
let cwd: string;
let agentDir: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pi-source-snapshots-")));
	pkg = join(root, "pkg");
	cwd = join(root, "project");
	agentDir = join(root, "agent");
	for (const dir of [pkg, join(cwd, ".pi"), agentDir]) {
		mkdirSync(dir, { recursive: true });
	}
});

afterEach(() => {
	clearExtensionCache();
	rmSync(root, { recursive: true, force: true });
});

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function packageInfo(baseDir: string, path: string): SourceInfo {
	return { path, source: baseDir, scope: "user", origin: "package", baseDir };
}

function flag(name: string, version: string): string {
	return `export default pi => pi.registerFlag(${JSON.stringify(name)}, { type: "string", default: ${JSON.stringify(version)} });`;
}

function writeTrustSettings(): { first: string; second: string } {
	const first = join(pkg, "test", "first.ts");
	const second = join(pkg, "tests", "second.ts");
	write(first, flag("first", "v1"));
	write(second, flag("second", "v1"));
	write(join(pkg, "package.json"), JSON.stringify({ pi: { extensions: ["test/first.ts", "tests/second.ts"] } }));
	write(
		join(agentDir, "settings.json"),
		JSON.stringify({ packages: [{ source: pkg, extensions: ["test/first.ts"] }] }),
	);
	write(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: [pkg] }));
	return { first, second };
}

it.each([false, true])(
	"keeps package inputs fixed when trust adds an entry (earlier SDK session: %s)",
	async (peer) => {
		const { first, second } = writeTrustSettings();
		const faux = registerFauxProvider();
		async function open(approve: boolean) {
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
			const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
			await resourceLoader.reload(approve ? { resolveProjectTrust: async () => true } : undefined);
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader,
				model: faux.getModel(),
				sessionManager: SessionManager.inMemory(cwd),
			});
			return { session, loaded: resourceLoader.getExtensions() };
		}
		const earlier = peer ? await open(false) : undefined;
		try {
			const initial = earlier?.session.getLoadedCodeSources()[0]?.loaded.sha256;
			const { session, loaded } = await open(true);
			try {
				expect(loaded.errors).toEqual([]);
				expect(loaded.extensions.map(({ path }) => path)).toEqual([first, second]);
				expect([...loaded.runtime.flagValues]).toEqual([
					["first", "v1"],
					["second", "v1"],
				]);
				expect.soft(await session.getStaleSources()).toEqual([]);
				expect.soft(await earlier?.session.getStaleSources()).toEqual(peer ? [] : undefined);
				expect(earlier?.session.getLoadedCodeSources()[0]?.loaded.sha256).toBe(initial);
				write(second, flag("second", "v2"));
				expect.soft(await session.getStaleSources()).toMatchObject([{ path: pkg }]);
				expect.soft(await earlier?.session.getStaleSources()).toEqual(peer ? [] : undefined);
				write(second, flag("second", "v1"));
				write(first, flag("first", "v2"));
				expect.soft(await session.getStaleSources()).not.toEqual([]);
				expect
					.soft((await earlier?.session.getStaleSources())?.map(({ path }) => path))
					.toEqual(peer ? [pkg] : undefined);
			} finally {
				await session.dispose();
			}
		} finally {
			await earlier?.session.dispose();
			faux.unregister();
		}
	},
);

it("does not hide an edit between a package import and project trust approval", async () => {
	const { first, second } = writeTrustSettings();
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
	await loader.reload({
		resolveProjectTrust: async ({ extensionsResult }) => {
			expect(extensionsResult.runtime.flagValues.get("first")).toBe("v1");
			write(first, flag("first", "v2"));
			write(second, flag("second", "v2"));
			return true;
		},
	});
	const { errors, extensions, runtime } = loader.getExtensions();
	expect(errors).toEqual([]);
	expect([...runtime.flagValues]).toEqual([
		["first", "v1"],
		["second", "v2"],
	]);
	expect(await findStaleSources(extensions)).toMatchObject([{ path: pkg }]);
});

it("keeps the pre-import baseline of a slower native import when a second import finishes first", async () => {
	const first = join(pkg, "first.mjs");
	const second = join(pkg, "second.mjs");
	write(
		first,
		`
import { once } from "node:events";
import { BroadcastChannel } from "node:worker_threads";
const gate = new BroadcastChannel(${JSON.stringify(root)});
try {
	const resume = once(gate, "message", { signal: AbortSignal.timeout(5_000) });
	gate.postMessage("started");
	await resume;
} finally {
	gate.close();
}
${flag("first", "v1")}`,
	);
	write(second, flag("second", "v1"));
	const load = (path: string) =>
		loadExtensionsCached([path], cwd, undefined, undefined, (entry) => packageInfo(pkg, entry));
	const gate = new BroadcastChannel(root);
	const pending = once(gate, "message", { signal: AbortSignal.timeout(5_000) });
	const firstLoad = load(first);
	try {
		await pending;
		write(first, flag("first", "v2"));
		const next = await load(second);
		gate.postMessage("resume");
		const previous = await firstLoad;
		expect(previous.errors).toEqual([]);
		expect(next.errors).toEqual([]);
		expect(previous.runtime.flagValues.get("first")).toBe("v1");
		expect(await findStaleSources(next.extensions)).toEqual([]);
		expect.soft(await findStaleSources(previous.extensions)).toMatchObject([{ path: pkg }]);
		expect(await findStaleSources([...next.extensions, ...previous.extensions])).toMatchObject([{ path: pkg }]);
	} finally {
		gate.postMessage("resume");
		gate.close();
		await firstLoad;
	}
});

it("tracks a canonical entry under an ignored directory of a symlinked package root", async () => {
	const alias = join(root, "alias");
	symlinkSync(pkg, alias, "dir");
	const entry = join(pkg, "tests", "entry.mjs");
	write(entry, flag("entry", "v1"));
	const { extensions, errors, runtime } = await loadExtensionsCached([entry], cwd, undefined, undefined, (path) =>
		packageInfo(alias, path),
	);
	expect(errors).toEqual([]);
	expect(runtime.flagValues.get("entry")).toBe("v1");
	expect(await findStaleSources(extensions)).toEqual([]);
	write(entry, flag("entry", "v2"));
	expect(await findStaleSources(extensions)).toMatchObject([{ path: alias }]);
});

it("keeps each package alias's watch path when the native factory is shared", async () => {
	const alias = join(root, "alias");
	symlinkSync(pkg, alias, "dir");
	const entry = join(pkg, "tests", "entry.mjs");
	const evaluations = join(root, "evaluations");
	write(
		entry,
		`import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(evaluations)}, "ran\\n");\n${flag("entry", "v1")}`,
	);
	const load = (base: string) =>
		loadExtensionsCached([join(base, "tests", "entry.mjs")], cwd, undefined, undefined, (path) =>
			packageInfo(base, path),
		);
	const selected = await load(alias);
	const direct = await load(pkg);
	expect([...selected.errors, ...direct.errors]).toEqual([]);
	expect(direct.runtime.flagValues.get("entry")).toBe("v1");
	expect(readFileSync(evaluations, "utf8")).toBe("ran\n");
	expect(getLoadedCodeSources(direct.extensions).map(({ path }) => path)).toEqual([pkg]);
	const replacement = join(root, "replacement");
	const next = join(root, "next");
	write(join(replacement, "tests", "entry.mjs"), flag("entry", "v2"));
	symlinkSync(replacement, next, "dir");
	renameSync(next, alias);
	expect(await findStaleSources(selected.extensions)).toMatchObject([{ path: alias }]);
	expect(await findStaleSources(direct.extensions)).toEqual([]);
	write(entry, flag("entry", "v3"));
	expect(await findStaleSources(direct.extensions)).toMatchObject([{ path: pkg }]);
});

it("coalesces physical symlink diamond scans and watches without dropping a logical entry directory", async () => {
	const shared = join(pkg, "shared");
	const file = join(shared, "test", "entry.mjs");
	write(file, flag("entry", "v1"));
	for (const leg of ["left", "right"]) {
		mkdirSync(join(pkg, leg));
		symlinkSync("../shared", join(pkg, leg, "link"), "dir");
		symlinkSync(leg, join(pkg, `${leg}-alias`), "dir");
	}
	const entry = join(pkg, "left-alias", "link", "test", "entry.mjs");
	const read = vi.spyOn(fsp, "readdir");
	syncBuiltinESMExports();
	let result: Awaited<ReturnType<typeof loadExtensionsCached>>;
	try {
		result = await loadExtensionsCached([entry], cwd, undefined, undefined, (path) => packageInfo(pkg, path));
		expect.soft(read.mock.calls.map(([path]) => path).filter((path) => path === shared)).toHaveLength(1);
	} finally {
		read.mockRestore();
		syncBuiltinESMExports();
	}
	expect(result.errors).toEqual([]);
	expect(result.runtime.flagValues.get("entry")).toBe("v1");
	const watch = vi.spyOn(fsWatch, "watchWithErrorHandler");
	const scan = vi.fn<() => ReturnType<typeof findStaleSources>>(() => findStaleSources(result.extensions));
	const failed = vi.fn<(error: unknown) => void>();
	const active = watchStaleSources(
		getLoadedCodeSources(result.extensions),
		[],
		async (): Promise<undefined> => {
			await scan();
		},
		failed,
	);
	try {
		expect
			.soft(watch.mock.calls.filter(([path, , , options]) => path === shared && options?.recursive === true))
			.toHaveLength(1);
		await vi.waitFor(() => expect(scan).toHaveBeenCalled());
		await expect(scan.mock.results[0]?.value).resolves.toEqual([]);
		write(file, flag("entry", "v2"));
		await vi.waitFor(
			async () => {
				expect(await scan.mock.results.at(-1)?.value).toMatchObject([{ path: pkg }]);
			},
			{ timeout: 4_000 },
		);
		expect(failed).not.toHaveBeenCalled();
	} finally {
		active.close();
		watch.mockRestore();
	}
});
