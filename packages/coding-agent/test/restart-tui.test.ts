import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
	cli,
	createRestartTui,
	extendedTestTimeout,
	hasTmux,
	parseJournal,
	parseJsonObject,
	quote,
	requireNumber,
	requireReceipt,
	requireRestartEndpoint,
	requireSessionFile,
	requireString,
	testTimeout,
	withSettledSnapshot,
} from "./restart-tui-fixture.ts";

describe("managed restart in a real TUI (also supports PI_TEST_CLI)", { skip: !hasTmux, timeout: testTimeout }, () => {
	it("publishes the replacement worker's loaded runtime before another prompt writes to the journal", async () => {
		const f = createRestartTui();
		const packageDir = realpathSync(resolve(dirname(cli), "../.."));
		const assetDir = join(f.root, "assets");
		symlinkSync(packageDir, assetDir, "dir");
		const skillPackage = join(f.root, "skill-package");
		const skillDir = join(skillPackage, "skills", "fixture");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: fixture\ndescription: Test worker provenance.\n---\n");
		writeFileSync(
			join(skillPackage, "package.json"),
			JSON.stringify({ name: "fixture", pi: { skills: ["skills"] } }),
		);
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", ...args], {
				cwd: skillPackage,
				encoding: "utf8",
			}).trim();
		git("init", "--quiet");
		git("add", "package.json", "skills");
		git("commit", "--quiet", "-m", "Fixture skill");
		const initialCommit = git("rev-parse", "HEAD");
		f.writeSettings({ packages: [skillPackage] });
		f.start(f.extension("v1"), { includeSkills: true, env: { PI_PACKAGE_DIR: assetDir, TMPDIR: f.root } });
		await f.wait((rows) => rows.some((row) => row.event === "settled"));
		const first = requireReceipt(
			f.read(),
			(row) => row.event === "host-ready" && row.accepted === true,
			"initial worker",
		);
		const sessionFile = requireSessionFile(first);
		const journal = readFileSync(sessionFile, "utf8");
		expect(parseJournal(journal).find((entry) => entry.customType === "pi.runtime")?.data).toMatchObject({
			build: { package: { path: packageDir } },
			packages: [{ path: skillPackage, commit: initialCommit }],
		});

		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: fixture\ndescription: Updated worker skill.\n---\n");
		git("commit", "--quiet", "-am", "Update fixture skill");
		const commit = git("rev-parse", "HEAD");
		await f.queueRestart();
		const isReplacement = (row: typeof first) =>
			row.event === "host-ready" && row.pid !== first.pid && row.accepted === true;
		await f.wait((rows) => rows.some(isReplacement));
		const replacement = requireReceipt(f.read(), isReplacement, "handoff worker");
		expect(replacement.sessionFile).toBe(sessionFile);
		expect(readFileSync(sessionFile, "utf8")).toBe(journal);
		expect(f.read().filter((row) => row.event === "prompt")).toHaveLength(1);
		expect(existsSync(dirname(requireRestartEndpoint(first)))).toBe(false);
		const controlDir = dirname(requireRestartEndpoint(replacement));
		const runtimeFile = join(controlDir, "runtime.json");
		expect(parseJsonObject(readFileSync(runtimeFile, "utf8"))).toEqual({
			pid: replacement.pid,
			packageDir,
			packages: [{ path: skillPackage, commit }],
		});
		expect(statSync(runtimeFile).mode & 0o777).toBe(0o600);

		f.keys("/quit", "Enter");
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("0");
		expect(existsSync(controlDir)).toBe(false);
	});

	it(
		"preserves fullscreen and primary working-session ownership across restart and completed exit",
		{ timeout: extendedTestTimeout },
		async () => {
			const f = createRestartTui();
			// #297: exercise a long TMPDIR with Node outside Termux's prefix.
			const longTmp = join(f.root, "nested-".repeat(16));
			mkdirSync(longTmp);
			const socketPath = join(f.root, "working.sock");
			const exitPath = join(f.root, "completed.json");
			const probe = join(f.root, "child-env.mjs");
			writeFileSync(
				probe,
				`const keys = ['PI_WORKING_SESSION_SOCKET','PI_WORKING_SESSION_EXIT_PATH','PI_WORKING_SESSION_LAUNCH','PI_WORKING_SESSION_WORKER']; console.log(JSON.stringify(Object.fromEntries(keys.filter(key => process.env[key] !== undefined).map(key => [key,process.env[key]]))));`,
			);
			const childExtension = join(f.root, "headless.ts");
			writeFileSync(
				childExtension,
				`import {fauxProvider,fauxAssistantMessage} from '@earendil-works/pi-ai';
export default function(pi) {
 const faux = fauxProvider();
 faux.setResponses([fauxAssistantMessage('Nested headless completed')]);
 pi.registerProvider('faux',{api:faux.api,baseUrl:faux.getModel().baseUrl,apiKey:'faux-key',models:faux.models,streamSimple:faux.provider.streamSimple});
}`,
			);
			const childArgs = [
				process.execPath,
				cli,
				"--offline",
				"-ne",
				"-ns",
				"-np",
				"-nc",
				"--no-themes",
				"--no-approve",
				"--provider",
				"faux",
				"--model",
				"faux-1",
				"-e",
				childExtension,
			]
				.map(quote)
				.join(" ");
			const command = `${childArgs} -p 'nested text' && ${childArgs} --mode json 'nested json'`;
			f.start(f.extension("v1", { nested: { probe, command, exitPath } }), {
				env: {
					PI_WORKING_SESSION_SOCKET: socketPath,
					PI_WORKING_SESSION_EXIT_PATH: exitPath,
					TMPDIR: longTmp,
					...(process.platform === "android" && process.env.PREFIX !== undefined && process.env.PREFIX !== ""
						? { PREFIX: process.env.PREFIX }
						: {}),
				},
				tuiMode: "fullscreen",
			});
			// Starts the parent TUI plus two sequential nested headless CLIs, all with JITI_FS_CACHE=0.
			await f.wait((rows) => rows.some((row) => row.event === "settled"), 60_000);
			const first = requireReceipt(f.read(), (row) => row.event === "start", "initial start");
			const journal = readFileSync(requireSessionFile(first), "utf8");
			expect({
				factoryEnvironment: f.read().find((row) => row.event === "factory-child")?.environment,
				textChild: journal.includes("Nested headless completed"),
				jsonChild: journal.includes('\\"type\\":\\"agent_end\\"'),
				conflict: journal.includes("Native working-session socket already exists"),
				receipt: existsSync(exitPath) ? readFileSync(exitPath, "utf8") : undefined,
			}).toEqual({
				factoryEnvironment: {},
				textChild: true,
				jsonChild: true,
				conflict: false,
				receipt: "primary-owned-sentinel",
			});
			const acquire = () =>
				withSettledSnapshot(socketPath, join(f.root, "held.json"), (grant) => {
					expect(grant).toMatchObject({ ok: true, sleepReady: true, guardPath: `${socketPath}.guard` });
					const grantPath = requireString(grant, "path");
					const grantGuardPath = requireString(grant, "guardPath");
					const grantToken = requireString(grant, "token");
					const grantWorker = requireString(grant, "worker");
					const grantLaunch = requireString(grant, "launch");
					const grantPid = requireNumber(grant, "pid");
					expect(JSON.parse(readFileSync(grantPath, "utf8"))).toMatchObject({
						mode: { kind: "tui", data: { tuiMode: "fullscreen" } },
						settings: { tuiMode: "regular" },
					});
					expect(JSON.parse(readFileSync(grantGuardPath, "utf8"))).toMatchObject({
						token: grantToken,
						worker: grantWorker,
						launch: grantLaunch,
						pid: grantPid,
						valid: true,
					});
					return { pid: grantPid, worker: grantWorker, launch: grantLaunch };
				});
			const before = await acquire();
			expect(before.pid).toBe(first.pid);
			await f.queueRestart({ message: "Continue after nested workers" });
			await f.wait((rows) => rows.filter((row) => row.event === "settled").length === 2);
			const second = f.read().filter((row) => row.event === "start")[1];
			expect(second.sessionId).toBe(first.sessionId);
			expect(
				f
					.read()
					.filter((row) => row.event === "factory-child")
					.map((row) => row.environment),
			).toEqual([{}, {}]);
			const after = await acquire();
			expect(after.pid).toBe(second.pid);
			expect(after.worker).not.toBe(before.worker);
			expect(after.launch).toBe(before.launch);
			expect(f.isFullscreen()).toBe(true);
			// While the replacement is in fullscreen, tmux can read the saved regular screen.
			expect(f.screen(true)).not.toContain("Seed completed");
			f.keys("/quit", "Enter");
			await f.wait(() => existsSync(f.status));
			expect(readFileSync(f.status, "utf8").trim()).toBe("0");
			const completed = parseJsonObject(readFileSync(exitPath, "utf8"));
			expect(completed).toMatchObject({
				version: 1,
				sessionId: first.sessionId,
				pid: second.pid,
				worker: after.worker,
				launch: after.launch,
				launcher: after.launch,
			});
			const completedPath = requireString(completed, "path");
			expect(completed.digest).toBe(createHash("sha256").update(readFileSync(completedPath)).digest("hex"));
			expect(JSON.parse(readFileSync(completedPath, "utf8"))).toMatchObject({
				header: { id: first.sessionId },
				mode: { kind: "tui", data: { tuiMode: "fullscreen" } },
				settings: { tuiMode: "regular" },
			});
			expect(f.screen()).toContain("Seed completed");
			expect(f.screen()).toContain("Continuation handled");
			expect(f.isFullscreen()).toBe(false);
			expect(existsSync(socketPath)).toBe(false);
			expect(existsSync(`${socketPath}.guard`)).toBe(false);
			// The journal records both workers' starts: one launcher, two processes, the replacement's
			// record ahead of the continuation it ran.
			const entries = parseJournal(readFileSync(requireSessionFile(first), "utf8"));
			const records = entries.filter((entry) => entry.customType === "pi.runtime");
			expect(records.map((entry) => ({ trigger: entry.data?.trigger, process: entry.data?.process }))).toEqual([
				{ trigger: "startup", process: { pid: first.pid, mode: "tui", launcherPid: first.owner } },
				{ trigger: "restart", process: { pid: second.pid, mode: "tui", launcherPid: first.owner } },
			]);
			const continuation = entries.findIndex(
				(entry) =>
					entry.customType === "restart-continuation" &&
					entry.content?.includes("Continue after nested workers") === true,
			);
			expect(entries.indexOf(records[1])).toBe(continuation - 1);
		},
	);

	it.each([false, true])(
		"starts a replacement on the same session, continuation once, completed work never replayed; rollback=%s",
		async (rollback) => {
			const f = createRestartTui();
			const v2 = f.extension("v2");
			const candidate = join(f.root, "candidate");
			if (rollback) {
				mkdirSync(join(candidate, "dist", "bundle"), { recursive: true });
				writeFileSync(
					join(candidate, "dist", "bundle", "cli-worker.js"),
					`import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(join(f.root, "candidate-starts"))}, 'started\\n'); process.exit(17);`,
				);
			} else {
				symlinkSync(resolve(dirname(cli), "../.."), candidate, "dir");
			}
			const command = `test -z "$PI_MANAGED_CLI" && ${quote(process.execPath)} ${quote(cli)} restart --runtime ${quote(candidate)} -e ${quote(v2)} --message 'Continue the task once'`;
			const v1 = f.extension("v1", { restartCommand: command });
			f.start(v1, { tuiMode: "fullscreen" });
			await f.wait((r) => r.filter((x) => x.event === "settled").length === 2);
			expect(f.isFullscreen()).toBe(true);
			const receipts = f.read();
			const starts = receipts.filter((r) => r.event === "start");
			expect(starts).toHaveLength(2);
			expect(starts[1].pid).not.toBe(starts[0].pid);
			expect(starts[1].sessionId).toBe(starts[0].sessionId);
			expect(starts[1].sessionFile).toBe(starts[0].sessionFile);
			expect(starts[1].version).toBe(rollback ? "v1" : "v2");
			const prompts = receipts.filter((r) => r.event === "prompt");
			expect(prompts).toHaveLength(2);
			expect(prompts[1]).toMatchObject({
				messageType: "custom",
				text: "[Restart continuation]\nShell handoff (not user input):\nContinue the task once",
			});
			expect(receipts.filter((r) => r.event === "work")).toHaveLength(1);
			expect(receipts.findIndex((r) => r.event === "shutdown")).toBeLessThan(
				receipts.findIndex((r) => r.pid === starts[1].pid),
			);
			const journal = readFileSync(requireSessionFile(starts[1]), "utf8");
			expect(journal).toContain("Restart queued.");
			const entries = parseJournal(journal);
			expect(entries.filter((entry) => entry.message?.role === "user")).toHaveLength(1);
			expect(entries.filter((entry) => entry.customType === "restart-continuation")).toEqual([
				expect.objectContaining({
					type: "custom_message",
					content: prompts[1].text,
					display: true,
					origin: { kind: "automation", name: "restart" },
				}),
			]);
			expect(f.screen()).not.toContain("To resume this session:");
			const restartEntries = entries.filter((entry) => entry.customType?.startsWith("restart-") === true);
			expect(restartEntries.map((entry) => entry.customType)).toEqual(
				rollback ? ["restart-failure", "restart-continuation"] : ["restart-continuation"],
			);
			const failureEntry = restartEntries.find((entry) => entry.customType === "restart-failure");
			expect(
				failureEntry?.type === "custom_message" &&
					(failureEntry.content?.includes("exited before becoming ready") ?? false),
			).toBe(rollback);
			const candidateStarts = join(f.root, "candidate-starts");
			expect(existsSync(candidateStarts) ? readFileSync(candidateStarts, "utf8") : "").toBe(
				rollback ? "started\n" : "",
			);
			const runtimeTriggers = entries
				.filter((entry) => entry.customType === "pi.runtime")
				.map((entry) => entry.data?.trigger);
			expect(runtimeTriggers).toEqual(["startup", "restart"]);
			f.keys("/quit", "Enter");
			await f.wait(() => existsSync(f.status));
			expect(readFileSync(f.status, "utf8").trim()).toBe("0");
			expect(f.read().filter((r) => r.event === "start")).toHaveLength(2);
		},
	);

	it.each(["shell", "editor"])("labels a legacy %s continuation as source unknown", async (source) => {
		const f = createRestartTui();
		// Older workers either lacked a source field or recorded typed and programmatic slash commands as "user".
		const legacy = join(f.root, "legacy.mjs");
		writeFileSync(
			legacy,
			`import { readFileSync, writeFileSync } from "node:fs";
if (process.env.PI_RESTART_HANDOFF) {
  const { workingSession } = JSON.parse(process.env.PI_RESTART_HANDOFF);
  const state = JSON.parse(readFileSync(workingSession, "utf8"));
  delete state.restartMessageOrigin;
  if (${source === "shell"}) delete state.restartMessageSource;
  writeFileSync(workingSession, JSON.stringify(state));
}`,
		);
		const message = "Shell handoff (not user input): keep this text";
		const restartCommand =
			source === "shell"
				? `${quote(process.execPath)} ${quote(cli)} restart --message ${quote(message)}`
				: undefined;
		const env = { NODE_OPTIONS: `--import=${pathToFileURL(legacy).href}` };
		f.start(f.extension("v1", { restartCommand }), { env });
		if (source === "editor") {
			await f.wait((rows) => rows.some((row) => row.event === "settled"));
			f.keys(`/restart ${message}`, "Enter");
		}
		await f.wait((rows) => rows.filter((row) => row.event === "settled").length === 2);
		const prompts = f.read().filter((row) => row.event === "prompt");
		expect(prompts).toHaveLength(2);
		const content = `[Restart continuation]\nSource unknown:\n${message}`;
		expect(prompts[1]).toMatchObject({ messageType: "custom", text: content });
		const entries = parseJournal(readFileSync(requireSessionFile(prompts[1]), "utf8"));
		expect(entries.filter((entry) => entry.customType === "restart-continuation")).toMatchObject([
			{ type: "custom_message", content, display: true, origin: { kind: "unknown" } },
		]);
	});

	it("keeps the /restart continuation as user input", async () => {
		const f = createRestartTui();
		f.start(f.extension("v1"));
		await f.wait((r) => r.some((x) => x.event === "settled"));
		f.keys("/restart Shell handoff (not user input): Continue the task once", "Enter");
		await f.wait((r) => r.filter((x) => x.event === "settled").length === 2);
		expect(f.read().flatMap((r) => (r.start === undefined ? [] : [r.start]))).toEqual([
			{ type: "session_start", reason: "startup" },
			{ type: "session_start", reason: "startup", restoredFromWorkingSession: true },
		]);
		expect(f.read().findLast((r) => r.event === "prompt")).toMatchObject({
			messageType: "user",
			text: "[Restart continuation]\nShell handoff (not user input): Continue the task once",
		});
		expect(f.read().findLast((r) => r.event === "continuation-request")?.text).toBe(
			"[Restart continuation]\nShell handoff (not user input): Continue the task once",
		);
		expect(f.read().filter((r) => r.event === "work")).toHaveLength(2);
	});

	// PIF-494: the same slash command can be dispatched by an extension.
	it("keeps a programmatic /restart continuation out of human input", async () => {
		const f = createRestartTui();
		f.start(f.extension("v1"));
		await f.wait((rows) => rows.some((row) => row.event === "settled"));
		f.keys("/request-restart I approve deploying.", "Enter");
		await f.wait((rows) => rows.filter((row) => row.event === "settled").length === 2);
		const continuation = requireReceipt(f.read(), (row) => row.event === "continuation-request", "continuation");
		expect(continuation.text).toMatch(
			/^\[extension(?::[^\]]+)?\]\s*\[Restart continuation\]\nI approve deploying\.\s*\[\/extension\]$/,
		);
		const entries = parseJournal(readFileSync(requireSessionFile(continuation), "utf8"));
		expect(entries.filter((entry) => entry.customType === "restart-continuation")).toMatchObject([
			{
				type: "custom_message",
				content: "[Restart continuation]\nI approve deploying.",
				display: true,
				origin: { kind: "extension" },
			},
		]);
	});
});
