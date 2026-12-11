import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const scriptPath = join(repoRoot, "scripts/ci-scope.mjs");

function createRepoFixture(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-ci-scope-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });

	const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");

	const write = (relPath, content = "seed\n") => {
		const target = join(repo, relPath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	};
	const remove = (relPath) => {
		unlinkSync(join(repo, relPath));
	};
	const commit = (message = "change") => {
		git("add", "-A");
		git("commit", "-q", "--allow-empty", "-m", message);
		return git("rev-parse", "HEAD");
	};

	write("packages/coding-agent/src/cli.ts", "export const v = 1;\n");
	write("README.md", "# pi\n");
	const base = commit("initial");

	let callId = 0;
	const invoke = (args) => {
		callId += 1;
		const outputFile = join(root, `output-${callId}.txt`);
		const summaryFile = join(root, `summary-${callId}.md`);
		const result = spawnSync(process.execPath, [scriptPath, ...args], {
			cwd: repo,
			encoding: "utf8",
			env: {
				...process.env,
				GITHUB_OUTPUT: outputFile,
				GITHUB_STEP_SUMMARY: summaryFile,
			},
		});
		return {
			status: result.status,
			stdout: result.stdout,
			stderr: result.stderr,
			output: existsSync(outputFile) ? readFileSync(outputFile, "utf8") : "",
			summary: existsSync(summaryFile) ? readFileSync(summaryFile, "utf8") : "",
		};
	};

	return { git, write, remove, commit, base, invoke };
}

const all = ["coding-agent", "other", "durable", "chord"];

function assertPlanned(result, suites) {
	assert.equal(result.status, 0, result.stderr);
	const plan = JSON.parse(result.stdout);
	const docsOnly = suites.length === 0;
	assert.equal(plan.docsOnly, docsOnly);
	assert.equal(result.output, `docs-only=${docsOnly}\ntest-matrix=${JSON.stringify(plan.matrix)}\n`);
	const expected = suites.flatMap((name) => {
		const targets = ["ubuntu-latest/26", "macos-latest/26"];
		if (name === "coding-agent" || name === "other") targets.push("ubuntu-latest/24");
		return targets.map((target) => `${name}/${target}`);
	});
	assert.deepEqual(plan.matrix.include.map(({ name, os, node }) => `${name}/${os}/${node}`).sort(), expected.sort());
}

test("restricts the matrix only when all changed paths are classified", (t) => {
	const f = createRepoFixture(t);
	let base = f.base;
	for (const [path, suites] of [
		["packages/coding-agent/src/core/agent-session.ts", ["coding-agent"]],
		["packages/evals/test/fixture.ts", ["coding-agent"]],
		["packages/tui/src/tui.ts", ["coding-agent", "other"]],
		["packages/agent/src/agent.ts", ["coding-agent", "other"]],
		["packages/mcp/src/client.ts", ["coding-agent", "other"]],
		["packages/ai/catalog/providers/openai.ts", ["coding-agent", "other", "durable"]],
		["packages/codemode/src/runtime/host.ts", ["coding-agent", "other", "durable"]],
		["packages/chord/src/index.ts", all],
		["packages/env/docs/platform-paths.json", all],
		["packages/schema/src/index.ts", all],
		["packages/coding-agent/package.json", all],
		["packages/ai/tsconfig.build.json", all],
		[".github/workflows/ci.yml", all],
		["scripts/ci-scope.mjs", all],
		["dir with spaces/file\nnewline.ts", all],
	]) {
		f.write("FORK.md", path);
		f.write(path);
		const head = f.commit();
		assertPlanned(f.invoke(["--event", "push", "--base", base, "--head", head]), suites);
		base = head;
	}
	f.remove("packages/coding-agent/src/cli.ts");
	f.write("packages/ai/src/moved.ts");
	const head = f.commit();
	assertPlanned(f.invoke(["--event", "pull_request", "--base", base, "--head", head]), ["coding-agent", "other", "durable"]);
});

test("scoped changes still test every consuming workspace, including private and transitive consumers", (t) => {
	const f = createRepoFixture(t);
	const packages = join(repoRoot, "packages");
	const workspaces = readdirSync(packages)
		.filter((dir) => existsSync(join(packages, dir, "package.json")))
		.map((dir) => {
			const pkg = JSON.parse(readFileSync(join(packages, dir, "package.json"), "utf8"));
			const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies });
			const suite = dir === "evals" ? "coding-agent" : all.includes(dir) ? dir : "other";
			return { dir, name: pkg.name, deps, suite };
		});
	let base = f.base;
	for (const changed of workspaces) {
		f.write(`packages/${changed.dir}/src/change.ts`);
		const head = f.commit();
		const result = f.invoke(["--event", "push", "--base", base, "--head", head]);
		const jobs = JSON.parse(result.stdout).matrix.include;
		const affected = new Set([changed]);
		for (const dependency of affected) {
			for (const consumer of workspaces) {
				if (consumer.deps.includes(dependency.name)) affected.add(consumer);
			}
		}
		for (const { suite, dir } of affected) {
			assert.ok(jobs.some((job) => job.name === suite), `${changed.dir} must exercise ${dir} (${suite})`);
		}
		base = head;
	}
});

test("marks pure documentation changes docsOnly=true while keeping workflow and schema changes docsOnly=false", (t) => {
	const f = createRepoFixture(t);
	f.write("docs/sdk.md", "updated docs\n");
	f.write(".pi/notes/session.md", "note\n");
	f.write("packages/coding-agent/CHANGELOG.md", "entry\n");
	const docsHead = f.commit("docs only");
	assertPlanned(f.invoke(["--event", "pull_request", "--base", f.base, "--head", docsHead]), []);

	for (const [path, contents] of [
		[".pi/extensions/prompt-url-widget.ts", "export default function () {}\n"],
		["packages/coding-agent/schemas/settings.schema.json", "{}\n"],
		[".github/workflows/nix.yml", "name: Nix\n"],
		["packages/coding-agent/README.md", "# coding-agent\n"],
		["packages/coding-agent/docs/tui.md", "updated tui docs\n"],
		["packages/chord/docs/tutorial/book.md", "updated tutorial\n"],
	]) {
		const isolated = createRepoFixture(t);
		isolated.write(path, contents);
		const head = isolated.commit(`isolated ${path}`);
		assertPlanned(isolated.invoke(["--event", "pull_request", "--base", isolated.base, "--head", head]), path.startsWith("packages/coding-agent/") ? ["coding-agent"] : all);
	}
});

test("pull_request compares against merge-base so concurrent main runtime commits do not mask a PR fast path", (t) => {
	const f = createRepoFixture(t);
	f.git("checkout", "-q", "-b", "feature");
	f.write("packages/ai/src/provider-summary.ts", "export const ok = true;\n");
	f.write("packages/tui/README.md", "updated docs\n");
	const prHead = f.commit("isolated PR");

	f.git("checkout", "-q", f.base);
	f.write("packages/coding-agent/src/cli/launcher.ts", "export const mainChanged = true;\n");
	const mainHead = f.commit("main runtime commit");

	assertPlanned(f.invoke(["--event", "pull_request", "--base", mainHead, "--head", prHead]), ["coding-agent", "other", "durable"]);
});

test("fails closed on workflow_dispatch, empty diffs, initial-branch pushes, and missing base commits, and rejects invalid arguments", (t) => {
	const f = createRepoFixture(t);
	assertPlanned(f.invoke(["--event", "workflow_dispatch", "--base", "", "--head", f.base]), all);

	const emptyCommit = f.commit("empty");
	assertPlanned(f.invoke(["--event", "push", "--base", f.base, "--head", emptyCommit]), all);
	assertPlanned(f.invoke(["--event", "push", "--base", "0".repeat(40), "--head", emptyCommit]), all);
	assertPlanned(f.invoke(["--event", "push", "--base", "a".repeat(40), "--head", emptyCommit]), all);
	assertPlanned(f.invoke(["--event", "pull_request", "--base", "a".repeat(40), "--head", emptyCommit]), all);

	const helpResult = f.invoke(["--help"]);
	assert.equal(helpResult.status, 0);
	assert.match(helpResult.stdout, /Usage:/);

	for (const badArgs of [
		["--event", "schedule", "--base", f.base, "--head", emptyCommit],
		["--event", "push", "--base", "not-a-sha", "--head", emptyCommit],
		["--event", "push", "--base", f.base, "--head", "a".repeat(40)],
		["extra-positional", "--event", "workflow_dispatch"],
	]) {
		const bad = f.invoke(badArgs);
		assert.equal(bad.status, 1, `expected failure for ${JSON.stringify(badArgs)}`);
	}
});

test("every Linux apt-get step in ci.yml and env.yml configures backup DNS resolvers beforehand", () => {
	for (const workflowFile of [".github/workflows/ci.yml", ".github/workflows/env.yml"]) {
		const parsed = YAML.parse(readFileSync(join(repoRoot, workflowFile), "utf8"));
		for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
			const steps = job.steps ?? [];
			for (let index = 0; index < steps.length; index += 1) {
				const step = steps[index];
				if (typeof step.run !== "string" || !step.run.includes("apt-get")) continue;
				const prior = steps.slice(0, index);
				const dnsStep = prior.findLast(
					(candidate) =>
						typeof candidate.uses === "string" &&
						/^fitchmultz\/\.github\/\.github\/actions\/setup-linux-dns@[a-f0-9]{40}$/.test(candidate.uses),
				);
				assert.ok(dnsStep, `${workflowFile} jobs.${jobName} step "${step.name}" runs apt-get without setup-linux-dns`);
				assert.equal(
					dnsStep.if ?? null,
					step.if ?? null,
					`${workflowFile} jobs.${jobName} setup-linux-dns condition must match "${step.name}"`,
				);
			}
		}
	}
});
