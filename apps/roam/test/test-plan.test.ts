// The test runner's plan (`scripts/test-plan.ts`): the concurrency a machine gets, longest first, the slow cases in a
// lane of their own, the component tests packed into groups; and the runner's facet build cache (`scripts/test.ts`): a
// folder made for the run and removed at its end, also when a job fails, its log can't be written or its process can't start; one the caller names kept.
// Name filters and Node arguments work on either side of a file. A job's complete report survives force exit, even
// with a large report and a leaked interval. A run over other packages than package-lock.json's ends before it starts.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { bounded, boundedOutput } from "../scripts/bounded.ts";
import {
	componentJobs,
	componentSeconds,
	concurrencyFor,
	estimated,
	fileJobs,
	hasSlowCases,
	isHeavy,
	partsIn,
	SLOW,
	shardOf,
	shareOf,
	slowJobs,
	TEST_FILES,
	unitsOf,
} from "../scripts/test-plan.ts";
import { startOf } from "../scripts/test-temp.ts";
import { importsPage, isComponentTest } from "../src/api/v1/testing/component-file.ts";
import { inParts, inThisPart } from "./test-part.ts";

const GIB = 1024 ** 3;

/** A slow case's title suffix, spelled so that this file's own source has no slow case for the runner to find. */
const SLOW_SUFFIX = `(${"slow"})`;

describe("the files a whole run takes", () => {
	it("include the hot-swap lanes and controls, which no plugin's test folder holds", () => {
		const files = globSync([...TEST_FILES], { cwd: ROAM });
		for (const file of [
			"test/hot-swap-controls.test.ts",
			"test/hot-swap-together.test.ts",
			"test/hot-swap-idle.test.ts",
			"test/hot-swap-alone.test.ts",
		]) {
			assert.ok(files.includes(file), `${file} runs`);
		}
	});
});

describe("the concurrency", () => {
	it("takes half the CPUs for test files, a third for browser files, bounded by memory", () => {
		assert.deepEqual(concurrencyFor(24, 64 * GIB), { files: 12, browser: 8, heavy: 2 });
		assert.deepEqual(concurrencyFor(8, 16 * GIB), { files: 4, browser: 2, heavy: 1 });
		assert.deepEqual(concurrencyFor(32, 8 * GIB), { files: 5, browser: 3, heavy: 2 });
		assert.deepEqual(concurrencyFor(1, 1 * GIB), { files: 1, browser: 1, heavy: 1 });
	});
});

/** The seconds of each file named in `seconds`, as the plan asks for them. */
const secondsIn =
	(seconds: Readonly<Record<string, number>>) =>
	(file: string): number =>
		seconds[file] ?? assert.fail(`no seconds for ${file}`);

describe("a job's share of the machine", () => {
	it("lets as many of a kind run at once as its count says, and browser files beside others", () => {
		const machine = { files: 12, browser: 8, heavy: 2 };
		const [plain] = fileJobs(["a.test.ts"], () => 1);
		assert.equal(shareOf(plain!, machine), 1 / 12);
		assert.equal(shareOf({ ...plain!, browser: true }, machine), 1 / 8);
	});
});

describe("a file's estimated seconds", () => {
	it("grow with its cases, more for browser cases", () => {
		const source = 'it("a", f);\ntest("b", f);\nit.skip("c", f);\nawait visit("d");';
		assert.equal(estimated(source, "plain"), 2 + 3 * 0.5);
		assert.equal(estimated(source, "browser"), 2 + 3 * 4);
		assert.equal(estimated(source, "component"), 3 * 0.5);
	});
});

describe("the shards", () => {
	it("hold every file once between them, as long as each other, whatever order the files come in", () => {
		const seconds = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}.test.ts`, 1 + (i % 7)]));
		const files = Object.keys(seconds);
		const shards = [1, 2, 3].map((index) => shardOf(files, secondsIn(seconds), index, 3));
		assert.deepEqual(shards.flat().sort(), [...files].sort());
		const sums = shards.map((shard) => shard.reduce((sum, file) => sum + seconds[file]!, 0));
		assert.ok(Math.max(...sums) - Math.min(...sums) <= 7, sums.join());
		assert.deepEqual(shardOf(files.toReversed(), secondsIn(seconds), 2, 3), shards[1]);
	});
});

describe("the files' jobs", () => {
	it("runs the longest first", () => {
		const jobs = fileJobs(
			["short.test.ts", "middle.test.ts", "heavy.test.ts"],
			secondsIn({ "short.test.ts": 2, "middle.test.ts": 9, "heavy.test.ts": 50 }),
			new Set(),
			new Set(["heavy.test.ts"]),
		);
		assert.deepEqual(
			jobs.map((job) => [job.name, job.heavy]),
			[
				["heavy.test.ts", true],
				["middle.test.ts", false],
				["short.test.ts", false],
			],
		);
	});

	it("finds a file marked heavy by a line of its own", () => {
		assert.equal(
			isHeavy("// What it tests.\n// roam-test: heavy (launches a copy of Pi Roam)\nimport x from 'y';"),
			true,
		);
		assert.equal(isHeavy("// What it tests.\nconst note = '// roam-test: heavy';"), false);
	});
});

describe("the component tests' jobs", () => {
	const files = Array.from({ length: 9 }, (_, i) => `plugins/p${i}/test/a.test.tsx`);
	const plugins = (file: string) => (Number(/p(\d)/.exec(file)![1]) % 2 === 0 ? "" : "test/plugins/other");

	it("are of the files that import the component tests' API, whatever the quotes", () => {
		const api = "@earendil-works/pi-roam/v1/testing/component";
		for (const line of [
			`import { componentPage } from "${api}";`,
			`import { componentPage } from '${api}'`,
			`import "${api}";`,
		])
			assert.equal(importsPage(line), true, line);
		assert.equal(importsPage('import { ids } from "@earendil-works/pi-roam/v1/testing";'), false);
	});

	it("are of a file whose helper under a test folder opens the page, never of one whose subject would", async () => {
		const folder = await mkdtemp(join(tmpdir(), "component-file-"));
		try {
			await mkdir(join(folder, "test"));
			const write = (name: string, source: string) => writeFile(join(folder, name), source);
			await write("test/page.tsx", 'import "@earendil-works/pi-roam/v1/testing/component";');
			await write("test/again.ts", 'export * from "./page.tsx";\nimport "./by-helper.test.tsx";');
			await write("test/by-helper.test.tsx", 'import { opened } from "./again.ts";');
			await write("view.tsx", 'import "@earendil-works/pi-roam/v1/testing/component";');
			await write("test/plain.test.tsx", 'import "../view.tsx";\nimport "./gone.ts";');
			await write("test/server.test.ts", 'import "./page.tsx";');
			const found = (name: string) => isComponentTest(join(folder, "test", name));
			assert.deepEqual(
				[found("by-helper.test.tsx"), found("plain.test.tsx"), found("server.test.ts")],
				[true, false, false],
			);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});

	it("hold every file once, those of the same plugins side by side, each job about as long as another", () => {
		const jobs = componentJobs(files, () => 30, plugins, 100);
		assert.deepEqual(jobs.map((job) => job.files.length).sort(), [3, 3, 3]);
		const order = [...jobs].sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((job) => job.files);
		assert.deepEqual([...order].sort(), files);
		assert.deepEqual(order.map(plugins), [...Array(5).fill(""), ...Array(4).fill("test/plugins/other")]);
		assert.ok(jobs.every((job) => job.browser === true && job.components === true));
	});

	it("are one for a few files, one a file when asked, none for none", () => {
		assert.equal(componentJobs(files, () => 3, plugins).length, 1);
		assert.equal(componentJobs(files, () => 3, plugins, 0).length, 9);
		assert.deepEqual(
			componentJobs([], () => 3, plugins),
			[],
		);
	});

	it("groups zero-second files unless grouping is disabled", () => {
		const grouped = componentJobs(files, () => 0, plugins, 120);
		assert.equal(grouped.length, 1);
		assert.deepEqual([...grouped[0]!.files].sort(), files);
		assert.equal(componentJobs(files, () => 0, plugins, 0).length, files.length);
	});

	it("hold every file, whatever the seconds: tiny budgets, a file of no time, one longer than its share", () => {
		const uneven = (file: string) => [0, 0, 500, 1, 0, 90, 2, 0, 30][files.indexOf(file)]!;
		for (const most of [0, 1e-9, 1, 60, 1e9])
			for (const seconds of [uneven, () => 0, () => 7]) {
				const jobs = componentJobs(files, seconds, plugins, most);
				assert.deepEqual(jobs.flatMap((job) => job.files).sort(), files, `${most}`);
			}
	});

	it("say each file's seconds in their log, the process's start shared", () => {
		const log = [
			"▶ plugins/a/test/a.test.tsx",
			"  ✔ a case (900ms)",
			"✔ plugins/a/test/a.test.tsx (1000ms)",
			"✖ plugins/b/test/b.test.tsx (3000ms)",
			"ℹ duration_ms 10000",
			"✖ failing tests:",
			"✖ plugins/b/test/b.test.tsx (3000ms)",
		].join("\n");
		assert.deepEqual(
			[...componentSeconds(log)],
			[
				["plugins/a/test/a.test.tsx", 4],
				["plugins/b/test/b.test.tsx", 6],
			],
		);
	});
});

describe("a file in parts", () => {
	it("runs as a job per part, each its share of the file's seconds; a shard may hold some of them", () => {
		const parts = partsIn("// What it tests.\n// roam-test: parts 3 (a case per plugin)\nimport x from 'y';");
		assert.equal(parts, 3);
		assert.equal(partsIn("const note = '// roam-test: parts 3';"), 1);
		assert.deepEqual(unitsOf("a.test.ts", 1), ["a.test.ts"]);
		const units = unitsOf("long.test.ts", parts);
		assert.deepEqual(
			fileJobs(units, () => 20).map((job) => [job.name, job.files, job.part, job.partOf]),
			[1, 2, 3].map((part) => [`long.test.ts.${part}-of-3`, ["long.test.ts"], `${part}/3`, "long.test.ts"]),
		);
		assert.deepEqual(
			[1, 2, 3].map((index) => shardOf(units, () => 20, index, 3).length),
			[1, 1, 1],
		);
	});

	it("runs the slow cases of each part apart, so that no case is in two jobs or none", () => {
		const units = unitsOf("waits.test.ts", 2);
		const slow = slowJobs(units, () => 10);
		assert.deepEqual(
			slow.map((job) => [job.name, job.part, job.args, job.partOf]),
			[1, 2].map((part) => [
				`waits.test.ts.${part}-of-2.slow`,
				`${part}/2`,
				[`--test-name-pattern=${SLOW}`],
				"waits.test.ts",
			]),
		);
		assert.deepEqual(
			fileJobs(units, () => 10, new Set(["waits.test.ts"])).map((job) => [job.part, job.args]),
			[1, 2].map((part) => [`${part}/2`, [`--test-skip-pattern=${SLOW}`]]),
		);
	});

	it("makes each case in exactly one part, every case without one", () => {
		const items = ["a", "b", "c", "d", "e"];
		const before = process.env.PI_ROAM_TEST_PART;
		try {
			delete process.env.PI_ROAM_TEST_PART;
			assert.deepEqual(inThisPart(items), items);
			const parts = [1, 2].map((part) => {
				process.env.PI_ROAM_TEST_PART = `${part}/2`;
				return inThisPart(items);
			});
			assert.deepEqual(parts, [
				["a", "c", "e"],
				["b", "d"],
			]);
			// The same of a file's `it`.
			const made = [1, 2].map((part) => {
				process.env.PI_ROAM_TEST_PART = `${part}/2`;
				const names: string[] = [];
				const it = inParts((name: string) => void names.push(name));
				for (const item of items) it(item);
				return names;
			});
			assert.deepEqual(made, parts);
		} finally {
			if (before === undefined) delete process.env.PI_ROAM_TEST_PART;
			else process.env.PI_ROAM_TEST_PART = before;
		}
	});
});

describe("slow cases", () => {
	const seconds = secondsIn({ "waits.test.ts": 100 });

	it("finds a title ending in (slow) in a file's source", () => {
		assert.equal(hasSlowCases(`it("waits out the bound ${SLOW_SUFFIX}", async () => {});`), true);
		assert.equal(hasSlowCases(`it(\`a template title waits ${SLOW_SUFFIX}\`, f);`), true);
		assert.equal(hasSlowCases(`it("is quick", f); // not ${SLOW_SUFFIX}`), false);
	});

	it("run in a job of their own per file; the file's other job skips them; both count the file's seconds", () => {
		const slow = new Set(["waits.test.ts"]);
		assert.deepEqual(
			slowJobs(["waits.test.ts"], seconds).map((job) => [job.name, job.args, job.seconds, job.partOf]),
			[["waits.test.ts.slow", [`--test-name-pattern=${SLOW}`], 100, "waits.test.ts"]],
		);
		assert.deepEqual(
			fileJobs(["waits.test.ts"], seconds, slow).map((job) => [job.name, job.args, job.seconds, job.partOf]),
			[["waits.test.ts", [`--test-skip-pattern=${SLOW}`], 100, "waits.test.ts"]],
		);
	});
});

describe("the run's facet build cache", () => {
	type Ending = "pass" | "file crash" | "log error" | "spawn error" | "runner killed";

	/**
	 * Runs the runner (its temporary folder `dir`) on a fixture file that writes the `PI_ROAM_FACET_CACHE` its job got and
	 * whether it was a folder, ending as `ending` says; with the caller's cache `cache`, or none. Gives the runner's exit
	 * code and output.
	 */
	function runWith(
		dir: string,
		ending: Ending,
		cache: string | undefined,
	): { readonly code: number; readonly signal: NodeJS.Signals | null; readonly output: string } {
		const seen = join(dir, "seen.json");
		const file = join(dir, "cache.test.mjs");
		const code = ending === "file crash" ? 1 : 0;
		writeFileSync(
			file,
			[
				'import { existsSync, writeFileSync } from "node:fs";',
				`writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ seen: process.env.PI_ROAM_FACET_CACHE, existed: existsSync(process.env.PI_ROAM_FACET_CACHE) }));`,
				`process.exit(${code});`,
			].join("\n"),
		);
		const logs = join(dir, "logs");
		mkdirSync(logs, { recursive: true });
		// A folder where the job's log goes: the runner can't open the log for writing.
		if (ending === "log error")
			mkdirSync(join(logs, `${relative(ROAM, file).replaceAll("/", "__")}.log`), { recursive: true });
		const preload = join(dir, "preload.mjs");
		if (ending === "spawn error")
			writeFileSync(preload, `process.execPath = ${JSON.stringify(join(dir, "missing-node"))};`);
		if (ending === "runner killed")
			writeFileSync(preload, `process.once("beforeExit", () => process.kill(process.pid, "SIGKILL"));`);
		// The runner's own run, not a child of this one; its temporary folder `dir`, with or without a cache the caller
		// names.
		const { NODE_TEST_CONTEXT: _, ...env } = process.env;
		const run = spawnSync(
			process.execPath,
			[
				"--disable-warning=ExperimentalWarning",
				...(ending === "spawn error" || ending === "runner killed" ? ["--import", preload] : []),
				RUNNER,
				relative(ROAM, file),
				"--no-page",
				"--timings",
				join(dir, "timings.json"),
				"--logs",
				logs,
			],
			{
				cwd: ROAM,
				encoding: "utf8",
				env: {
					...env,
					TMPDIR: dir,
					HOME: dir,
					USERPROFILE: dir,
					LOCALAPPDATA: dir,
					XDG_CACHE_HOME: dir,
					PI_ROAM_FACET_CACHE: cache,
				},
			},
		);
		return { code: run.status ?? -1, signal: run.signal, output: run.stdout + run.stderr };
	}

	/** The facet caches the runner made in `dir` and left. */
	const madeIn = (dir: string): string[] => globSync("**/pi-roam-facet-cache-*", { cwd: dir });

	it("clears the cache of a runner killed before its exit handler ran", { skip: process.platform === "win32" }, () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-roam-test-plan-"));
		try {
			const killed = runWith(dir, "runner killed", undefined);
			assert.equal(killed.signal, "SIGKILL", killed.output);
			const { seen } = JSON.parse(readFileSync(join(dir, "seen.json"), "utf8"));
			assert.ok(existsSync(seen));
			assert.equal(runWith(dir, "pass", undefined).code, 0);
			assert.equal(existsSync(seen), false, "the next run removes the abandoned cache");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("gives every job a folder of its own made for the run, removed when it ends; one the caller names is kept", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-roam-test-plan-"));
		try {
			const run = runWith(dir, "pass", undefined);
			assert.equal(run.code, 0);
			assert.match(run.output, /^ℹ pass 1$/m, "a file that exits successfully without a report");
			const made = JSON.parse(readFileSync(join(dir, "seen.json"), "utf8"));
			assert.equal(made.existed, true);
			assert.equal(existsSync(made.seen), false, "removed at the run's end");
			const named = join(dir, "named-cache");
			mkdirSync(named);
			assert.equal(runWith(dir, "pass", named).code, 0);
			assert.deepEqual(JSON.parse(readFileSync(join(dir, "seen.json"), "utf8")), { seen: named, existed: true });
			assert.equal(existsSync(named), true, "the caller's folder kept");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	for (const ending of ["file crash", "log error", "spawn error"] as const) {
		it(`removes its own folder and keeps the caller's when a job fails: ${ending}`, () => {
			const dir = mkdtempSync(join(tmpdir(), "pi-roam-test-plan-"));
			try {
				const own = runWith(dir, ending, undefined);
				assert.equal(own.code, 1, own.output);
				if (ending === "spawn error") assert.match(own.output, /ENOENT/);
				if (ending === "log error") assert.match(own.output, /EISDIR/);
				assert.deepEqual(madeIn(dir), []);
				const named = join(dir, "named-cache");
				mkdirSync(named, { recursive: true });
				writeFileSync(join(named, "mine"), "still here");
				assert.equal(runWith(dir, ending, named).code, 1);
				assert.equal(readFileSync(join(named, "mine"), "utf8"), "still here");
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
});

/** The runner, and the folder it runs files from. */
const RUNNER = fileURLToPath(new URL("../scripts/test.ts", import.meta.url));
const ROAM = fileURLToPath(new URL("..", import.meta.url));

describe("the runner's options", () => {
	it("rejects invalid numeric concurrency and timeout inputs before running any job", () => {
		for (const [option, value] of [
			["--concurrency", "NaN"],
			["--browser-concurrency", ""],
			["--heavy-concurrency", "Infinity"],
			["--file-timeout", "-1"],
			["PI_ROAM_TEST_CONCURRENCY", "0"],
		] as const) {
			const fromEnv = option === "PI_ROAM_TEST_CONCURRENCY";
			const run = spawnSync(
				process.execPath,
				[RUNNER, ...(fromEnv ? [] : [`${option}=${value}`]), "test/nonexistent.test.ts"],
				{
					cwd: ROAM,
					env: {
						...process.env,
						NODE_TEST_CONTEXT: undefined,
						PI_ROAM_TEST_CONCURRENCY: fromEnv ? value : undefined,
					},
					encoding: "utf8",
					timeout: 15_000,
				},
			);
			assert.ifError(run.error);
			assert.equal(run.status, 2, run.stderr);
			assert.ok(run.stderr.includes(`${option} takes a positive number`), run.stderr);
		}
	});

	it("takes --name and --node-arg before or after a file", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-roam-test-options-"));
		try {
			const file = join(dir, "options.test.mjs");
			writeFileSync(
				file,
				`import assert from "node:assert/strict";
				import { test } from "node:test";
				test("chosen", () => assert.ok(process.execArgv.includes("--conditions=chosen")));
				test("other", () => assert.fail("not selected"));`,
			);
			const path = relative(ROAM, file);
			const options = ["--name", "chosen", "--node-arg=--conditions=chosen"];
			for (const args of [
				[path, ...options],
				[...options, path],
			]) {
				const run = spawnSync(process.execPath, [RUNNER, ...args, "--logs", join(dir, "logs")], {
					cwd: ROAM,
					env: { ...process.env, NODE_TEST_CONTEXT: undefined },
					encoding: "utf8",
					timeout: 60_000,
				});
				assert.ifError(run.error);
				assert.equal(run.status, 0, run.stderr + run.stdout);
				assert.match(stripVTControlCharacters(run.stdout), /^ℹ tests 1\nℹ pass 1$/m);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

it(
	"cancels a command's escalation once SIGTERM has stopped its process",
	{ skip: process.platform === "win32" },
	async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const signal = process.kill.bind(process);
		const kill = t.mock.method(process, "kill", (pid: number, name?: NodeJS.Signals | number) =>
			name === "SIGKILL" ? true : signal(pid, name),
		);
		const finished = assert.rejects(
			boundedOutput(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { seconds: 1 }),
			/killed after 1 s/,
		);
		t.mock.timers.tick(1_000);
		await finished;
		t.mock.timers.tick(10_000);
		assert.deepEqual(
			kill.mock.calls.map((call) => call.arguments[1]).filter((name) => name !== 0),
			["SIGTERM"],
		);
	},
);

it(
	"ends a SIGTERM-resistant descendant before rejecting after its leader closes",
	{ skip: process.platform === "win32", timeout: 30_000 },
	async (t) => {
		const folder = await mkdtemp(join(tmpdir(), "pi-roam-bounded-"));
		const ready = join(folder, "ready");
		const exited = join(folder, "leader-exited");
		const timer = setTimeout;
		const pause = () => new Promise<void>((resolve) => timer(resolve, 20));
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const descendant = `
			process.on("SIGTERM", () => {});
			process.send(process.pid);
			setTimeout(() => {}, 20000);
		`;
		const leader = `
			const { spawn } = require("node:child_process");
			const { renameSync, writeFileSync } = require("node:fs");
			process.on("SIGTERM", () => {
				writeFileSync(${JSON.stringify(exited)}, "");
				process.exit(0);
			});
			const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], {
				stdio: ["ignore", "ignore", "ignore", "ipc"],
			});
			child.on("message", (pid) => {
				writeFileSync(${JSON.stringify(`${ready}.tmp`)}, String(pid));
				renameSync(${JSON.stringify(`${ready}.tmp`)}, ${JSON.stringify(ready)});
			});
		`;
		let pid: number | undefined;
		let start: string | undefined;
		try {
			let settled = false;
			const finished = assert.rejects(bounded(process.execPath, ["-e", leader], { seconds: 1 }), /killed after 1 s/);
			const settledNow = (): void => {
				settled = true;
			};
			void finished.then(settledNow, settledNow);
			const readyBy = performance.now() + 15_000;
			while (!existsSync(ready)) {
				assert.ok(performance.now() < readyBy, "the child did not start");
				await pause();
			}
			pid = Number(readFileSync(ready, "utf8"));
			assert.ok(Number.isInteger(pid) && pid > 1, "the child reported its pid");
			start = startOf(pid);
			assert.ok(start !== undefined, "the child is live before the deadline");
			t.mock.timers.tick(1_000);
			const stoppedBy = performance.now() + 10_000;
			while (!settled) {
				assert.ok(performance.now() < stoppedBy, "the process group did not stop");
				await pause();
				t.mock.timers.tick(100);
			}
			await finished;
			assert.ok(existsSync(exited), "the launcher closed on SIGTERM");
			assert.equal(startOf(pid), undefined, "the group is already stopped when bounded rejects");
		} finally {
			if (pid !== undefined && start !== undefined && startOf(pid) === start) process.kill(pid, "SIGKILL");
			await rm(folder, { recursive: true, force: true });
		}
	},
);

describe("the runner's look at the installed packages", () => {
	it("ends the run before anything runs when they differ from package-lock.json, saying so in one line", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-roam-test-installed-")));
		try {
			// The runner in a checkout of its own, whose packages it can't load: the look comes first.
			const roam = join(root, "apps", "roam");
			mkdirSync(roam, { recursive: true });
			for (const part of ["package.json", "scripts", "src"])
				cpSync(join(ROAM, part), join(roam, part), { recursive: true });
			writeFileSync(join(roam, "any.test.ts"), 'throw new Error("it ran");');
			const lock = (version: string) => JSON.stringify({ packages: { "node_modules/a": { version } } });
			writeFileSync(join(root, "package-lock.json"), lock("2.0.0"));
			mkdirSync(join(root, "node_modules"));
			const run = () =>
				spawnSync(process.execPath, [join(roam, "scripts", "test.ts"), "any.test.ts"], {
					cwd: roam,
					env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: undefined },
					encoding: "utf8",
					timeout: 60_000,
				});
			const fix = `run \`npm ci --ignore-scripts\` in ${root}\n`;
			const none = run();
			assert.equal(none.status, 1, none.stderr);
			assert.equal(
				none.stderr,
				`Pi Roam tests: nothing installed in ${root} (no node_modules/.package-lock.json): ${fix}`,
			);
			writeFileSync(join(root, "node_modules", ".package-lock.json"), lock("1.0.0"));
			const behind = run();
			assert.equal(behind.status, 1, behind.stderr);
			assert.equal(behind.stderr, `Pi Roam tests: the installed packages differ from package-lock.json (a): ${fix}`);
			assert.equal(behind.stdout, "");
			writeFileSync(join(root, "node_modules", ".package-lock.json"), lock("2.0.0"));
			assert.match(run().stdout, /^✖ any\.test\.ts/m, "as listed: the run goes on");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("the runner's report", () => {
	it("keeps every case and the last failure's stack even when an open interval needs force exit", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-roam-test-report-"));
		try {
			const file = join(dir, "report.test.mjs");
			// More than a pipe can hold. The interval would keep the file alive past the job limit without force exit.
			writeFileSync(
				file,
				`import { test } from "node:test";
				for (let i = 1; i < 1000; i++) test("case " + i + " " + "x".repeat(300), () => {});
				test("case 1000", function lastCase() {
					setInterval(() => {}, 60000);
					throw new Error("failed at the end");
				});`,
			);
			const logs = join(dir, "logs");
			const run = spawnSync(
				process.execPath,
				[RUNNER, relative(ROAM, file), "--logs", logs, "--file-timeout", "30"],
				{
					cwd: ROAM,
					// The runner must count the spec reporter's totals even when Node colours them.
					env: { ...process.env, NODE_TEST_CONTEXT: undefined, FORCE_COLOR: "1" },
					encoding: "utf8",
					timeout: 60_000,
				},
			);
			assert.ifError(run.error);
			assert.equal(run.status, 1, run.stderr);
			const log = stripVTControlCharacters(readFileSync(join(logs, readdirSync(logs)[0]), "utf8"));
			assert.doesNotMatch(log, /was stopped/);
			assert.equal(log.match(/^✔ case /gm)?.length, 999);
			assert.match(log, /^✖ case 1000 /m);
			assert.match(log, /Error: failed at the end\n +at .*lastCase/);
			assert.match(run.stdout, /^ℹ tests 1000\nℹ pass 999\nℹ fail 1$/m);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
