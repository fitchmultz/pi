import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = join(root, "scripts/biome-check.mjs");
const configuration = await readFile(join(root, "biome.json"), "utf8");
const mockedSuite = "packages/ai/test/openai-completions-tool-choice.test.ts";
const hasNativeBinary =
	["win32", "darwin", "linux"].includes(process.platform) && ["x64", "arm64"].includes(process.arch);

// 0f7daf39e repaired two mocked tests after this catalog model was delisted.
const discardedCompat = `export function withAssertion() {
	const { compat: _compat, ...baseModel } = getModel("opencode-go", "kimi-k2.6")!;
	return baseModel;
}

export function withoutAssertion() {
	const { compat: _discarded, ...baseModel } = getModel("opencode-go", "kimi-k2.6");
	return baseModel;
}
`;

/** @typedef {{ cwd: string; encoding: "utf8"; env: NodeJS.ProcessEnv }} ProjectOptions */

// Biome enables its React rules only where the nearest package.json declares React.
const reactManifest = { path: "packages/chord/package.json", content: '{ "dependencies": { "react": "19.3.0" } }\n' };
/** @param {string} dependencies */
const suppressedHook = (dependencies) => `import { useEffect } from "react";

export function useTitle(title: string) {
	// biome-ignore lint/correctness/useExhaustiveDependencies: fixture.
	useEffect(() => {
		document.title = title;
	}, [${dependencies}]);
}
`;

const cases = [
	{
		name: "rejects discarded catalog compat with and without a non-null assertion",
		path: mockedSuite,
		content: discardedCompat,
		message: /stable typed fixture based on localOpenAICompletionsModel/g,
		errors: 2,
	},
	{
		name: "keeps ordinary catalog calls, retained compat, and typed payload fixtures",
		path: mockedSuite,
		content: `export const catalogModel = getModel("openai", "gpt-6.3-astra")!;
export const payloadModel = { ...localOpenAICompletionsModel, id: "fixture", name: "Fixture" };

export function withCompat() {
	const { compat: compatibility, ...baseModel } = getModel("openai", "gpt-6.3-astra")!;
	return { compatibility, baseModel };
}
`,
	},
	{
		name: "leaves live catalog fixtures outside the mocked suite unchanged",
		path: "packages/ai/test/tokens.test.ts",
		content: discardedCompat,
	},
	{
		name: "accepts a suppression of a React rule enabled by the nearest package.json",
		path: "packages/chord/src/react/hooks.ts",
		content: suppressedHook(""),
		manifest: reactManifest,
	},
	{
		name: "rejects a suppression that suppresses nothing",
		path: "packages/chord/src/react/hooks.ts",
		content: suppressedHook("title"),
		manifest: reactManifest,
		message: /Suppression comment has no effect/g,
		errors: 1,
	},
	{
		name: "rejects direct __dirname and import.meta.dirname in coding-agent sources outside config.ts",
		path: "packages/coding-agent/src/core/tools/asset-probe.ts",
		content: `export const a = __dirname;\nexport const b = import.meta.dirname;\n`,
		message: /Resolve coding-agent package assets through helpers in src\/config\.ts/g,
		errors: 2,
	},
	{
		name: "allows __dirname in coding-agent src/config.ts and packages outside coding-agent",
		path: "packages/coding-agent/src/config.ts",
		content: `export const ownerDir = __dirname;\n`,
	},
];

/**
 * @param {import("node:test").TestContext} t
 * @param {"native" | "wasm"} engine
 * @returns {Promise<ProjectOptions>}
 */
async function project(t, engine) {
	const cwd = await mkdtemp(join(tmpdir(), "pi-biome-check-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await writeFile(join(cwd, "biome.json"), configuration);
	await cp(join(root, "scripts/biome"), join(cwd, "scripts/biome"), { recursive: true });
	const env = { ...process.env };
	if (engine === "wasm") {
		const preload = join(cwd, "android.mjs");
		await writeFile(preload, 'Object.defineProperty(process, "platform", { value: "android" });\n');
		env["NODE_OPTIONS"] = `--import=${pathToFileURL(preload).href}`;
	}
	/** @type {ProjectOptions} */
	const options = { cwd, encoding: "utf8", env };
	execFileSync("git", ["init", "--quiet"], options);
	return options;
}

await test("model type check catches direct chat comparisons across line breaks and in either order", async (t) => {
	const options = await project(t, "native");
	const check = () => spawnSync(process.execPath, [join(root, "scripts/check-model-type-comparison.mjs")], options);
	const files = {
		"scripts/model-catalog-protocol.ts": `model.type === "chat";`,
		"scripts/model-catalog-protocol.test.ts": `model.type === "chat";`,
		"packages/coding-agent/examples/example.ts": `model.type === "chat";`,
		"packages/agent/examples/example.ts": `model.type === "chat";`,
		"apps/roam/plugins/example/server.ts": `model.type === "chat";`,
		[mockedSuite]: `model.type === "chat";\nmodel.type != 'chat';`,
		"packages/coding-agent/src/core/model.ts": `model.type\n\t!== "chat";\nmodel.type == "chat";`,
		"packages/ai/catalog/build.ts": `"chat" /* optional type */ === getModel("a", "b").type;`,
		"apps/roam/plugins/example/page.tsx": `const page = <span>{"chat" !==\n model?.type}</span>;`,
	};
	for (const [file, content] of Object.entries(files)) {
		const path = join(options.cwd, file);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, content);
	}
	const result = check();
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /Chat models may omit type/);
	for (const file of Object.keys(files)) {
		assert.ok(result.stderr.includes(`${file}:1:`), result.stderr);
	}
	assert.ok(result.stderr.includes(`${mockedSuite}:2:`), result.stderr);
	assert.ok(result.stderr.includes("packages/coding-agent/src/core/model.ts:3:"), result.stderr);

	for (const file of Object.keys(files)) {
		await writeFile(
			join(options.cwd, file),
			`// model.type === "chat"\nisModelType(model, "chat");\ngetModelType(model) === "chat";\n`,
		);
	}
	const clean = check();
	assert.equal(clean.status, 0, clean.stderr);
	await rm(join(options.cwd, "scripts/model-catalog-protocol.ts"));
	const missing = check();
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /No model comparison files matched scripts\/model-catalog-protocol\.ts/);
});

await test("lockfile guard requires approval for dependencies nested inside workspaces", async (t) => {
	const options = await project(t, "native");
	options.env["PI_ALLOW_LOCKFILE_CHANGE"] = "";
	const path = join(options.cwd, "package-lock.json");
	const lock = {
		packages: {
			"packages/fixture": { version: "1.0.0" },
			"packages/fixture/node_modules/example": { version: "1.0.0" },
		},
	};
	const stage = async () => {
		await writeFile(path, JSON.stringify(lock));
		execFileSync("git", ["add", "package-lock.json"], options);
	};
	const check = () => spawnSync(process.execPath, [join(root, "scripts/check-lockfile-commit.mjs")], options);

	await stage();
	execFileSync(
		"git",
		[
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.org",
			"-c",
			"core.hooksPath=/dev/null",
			"commit",
			"-qm",
			"base",
		],
		options,
	);
	lock.packages["packages/fixture"].version = "1.0.1";
	await stage();
	assert.equal(check().status, 0);

	lock.packages["packages/fixture/node_modules/example"].version = "2.0.0";
	await stage();
	const result = check();
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /changed example 1\.0\.0 -> 2\.0\.0/);
});

for (const engine of /** @type {const} */ (["native", "wasm"])) {
	await test(`Biome ${engine} check`, { skip: engine === "native" && !hasNativeBinary }, async (t) => {
		await t.test("respects independent formatting and lint support in check and write mode", async (sub) => {
			const options = await project(sub, engine);
			const { cwd } = options;
			await writeFile(
				join(cwd, "biome.json"),
				`{
	"files": { "includes": ["plugins/**"] },
	"overrides": [
		{ "includes": ["plugins/format-only.ts"], "linter": { "enabled": false } }
	]
}
`,
			);
			await mkdir(join(cwd, "plugins"));
			// As in Pi Roam's host-bridge stand-ins, HTML lint is enabled but formatting is off by default.
			const html = '<html lang="en"><body><p>Stand-in</p></body></html>\n';
			const standIn = join(cwd, "plugins/stand-in.html");
			const source = join(cwd, "plugins/format-only.ts");
			await writeFile(standIn, html);
			await writeFile(source, "export var answer = 42;\n");
			const readOnly = spawnSync(process.execPath, [script], options);
			assert.equal(readOnly.status, 0, readOnly.stdout + readOnly.stderr);
			await writeFile(source, "export var answer=42\n");
			const write = spawnSync(process.execPath, [script, "--write"], options);
			assert.equal(write.status, 0, write.stdout + write.stderr);
			assert.equal(await readFile(standIn, "utf8"), html);
			assert.equal(await readFile(source, "utf8"), "export var answer = 42;\n");
		});

		await t.test("pre-commit fixes only fully staged regular files (PEA-245)", async (sub) => {
			const options = await project(sub, engine);
			const { cwd } = options;
			/** @param {string[]} args */
			const git = (...args) => execFileSync("git", ["--literal-pathspecs", ...args], options);
			const hook = (env = options.env) => spawnSync("sh", [join(root, ".husky/pre-commit")], { ...options, env });
			/**
			 * @param {string} file
			 * @param {string} content
			 */
			const write = (file, content) => writeFile(join(cwd, file), content);
			/** @param {string} file */
			const read = (file) => readFile(join(cwd, file), "utf8");
			for (const file of ["biome-check.mjs", "check-lockfile-commit.mjs"]) {
				await symlink(join(root, "scripts", file), join(cwd, "scripts", file));
			}
			/** @param {string} command */
			const check = (command) => write("package.json", JSON.stringify({ scripts: { check: command } }));
			await check("echo ROOT_CHECK && exit 1");
			const src = "packages/ai/src";
			await mkdir(join(cwd, src), { recursive: true });
			const dirty = `${src}/dirty.ts`;
			const renamed = `${src}/renamed [ab] "π"\nfile.ts`;
			const removed = `${src}/removed.ts`;
			const raw = "export function value() {\n  return 1\n}\n";
			const formatted = "export function value() {\n\treturn 1;\n}\n";
			await write(`${src}/old.ts`, raw);
			await write(removed, formatted);
			await write(dirty, formatted);
			git("add", `${src}/old.ts`, removed, dirty);
			git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
			git("mv", `${src}/old.ts`, renamed);
			git("rm", removed);
			await write(removed, raw);
			await write(dirty, raw);
			await symlink("dirty.ts", join(cwd, src, "link.ts"));
			const textLink = `${src}/text-link.ts`;
			await symlink("dirty.ts", join(cwd, textLink));
			git("add", `${src}/link.ts`, textLink);
			await rm(join(cwd, textLink));
			git("-c", "core.symlinks=false", "checkout", "--", textLink);
			git("config", "core.symlinks", "false");
			await write(renamed, "unstaged\n");
			const partial = hook();
			assert.notEqual(partial.status, 0);
			assert.match(partial.stderr + partial.stdout, /partially staged/);
			assert.equal(await read(renamed), "unstaged\n");
			assert.equal(git("show", `:${renamed}`), raw);

			// A staged addition deleted from disk is also partial. A retry must never stage the deletion.
			await rm(join(cwd, renamed));
			const missing = hook();
			assert.notEqual(missing.status, 0);
			assert.match(missing.stderr, /partially staged/);
			assert.equal(git("show", `:${renamed}`), raw);

			await write(renamed, raw);
			if (engine === "native") {
				const killed = join(cwd, "killed");
				await writeFile(killed, "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
				const interrupted = hook({ ...options.env, BIOME_BINARY: killed });
				assert.notEqual(interrupted.status, 0, interrupted.stdout + interrupted.stderr);
				assert.doesNotMatch(interrupted.stdout, /ROOT_CHECK/);
			}
			const failed = hook();
			assert.notEqual(failed.status, 0);
			assert.equal(await read(renamed), formatted);
			assert.equal(git("show", `:${renamed}`), raw, "failed checks must not restage fixes");
			await write(renamed, raw);
			// User diff preferences must not hide a patch or rewrite the formatter's tabs.
			git("config", "diff.context", "0");
			git("config", "color.diff", "always");
			git("config", "core.whitespace", "tab-in-indent");
			git("config", "apply.whitespace", "fix");
			await check('echo ROOT_CHECK && echo later >> "$EDIT_FILE"');
			const result = hook({ ...options.env, EDIT_FILE: join(cwd, renamed) });
			assert.equal(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stdout, /ROOT_CHECK/);
			assert.equal(await read(renamed), `${formatted}later\n`);
			assert.equal(git("show", `:${renamed}`), formatted);
			assert.equal(await read(dirty), raw);
			assert.equal(await read(removed), raw);
			assert.equal(await read(textLink), "dirty.ts");
			assert.equal(git("show", `:${textLink}`), "dirty.ts");
			assert.equal(git("ls-files", removed), "");

			// An empty formatter input must not fall back to checking "." with --write.
			git("restore", "--staged", "--", renamed, `${src}/old.ts`, `${src}/link.ts`, textLink);
			await check("echo ROOT_CHECK");
			const deletion = hook();
			assert.equal(deletion.status, 0, deletion.stdout + deletion.stderr);
			assert.match(deletion.stdout, /ROOT_CHECK/);
			assert.equal(await read(dirty), raw);

			await check(`git add ${dirty} && echo later >> ${dirty}`);
			const concurrent = hook();
			assert.notEqual(concurrent.status, 0);
			assert.match(concurrent.stderr, /index changed/i);
			assert.equal(git("show", `:${dirty}`), raw);
			assert.equal(await read(dirty), `${raw}later\n`);
		});

		await t.test("staged source keeps the React lint domain of its unstaged manifest", async (sub) => {
			const options = await project(sub, engine);
			const source = "packages/chord/src/react/hooks.ts";
			await mkdir(dirname(join(options.cwd, source)), { recursive: true });
			await writeFile(join(options.cwd, reactManifest.path), reactManifest.content);
			await writeFile(join(options.cwd, source), suppressedHook(""));
			execFileSync("git", ["add", source], options);
			const result = spawnSync(process.execPath, [script, "--write-staged"], options);
			assert.equal(result.status, 0, result.stdout + result.stderr);
		});

		await t.test(
			"--changed checks quoted and untracked paths without formatting them or linting unchanged files",
			async (sub) => {
				const options = await project(sub, engine);
				/** @param {string[]} args */
				const git = (...args) => execFileSync("git", args, options);
				const check = () => spawnSync(process.execPath, [script, "--changed"], options);
				const src = join(options.cwd, "packages/ai/src");
				await mkdir(src, { recursive: true });
				const changed = join(src, 'changed "π"\nfile.ts');
				const clean = "export const value = 1;\n";
				const dirty = "export const value=1\n";
				await writeFile(changed, clean);
				await writeFile(join(src, "unchanged.ts"), dirty);
				git("add", "packages");
				git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
				git("update-ref", "refs/remotes/origin/main", "HEAD");
				await writeFile(changed, dirty);
				assert.equal(check().status, 1);
				assert.equal(await readFile(changed, "utf8"), dirty);
				await writeFile(changed, clean);
				const result = check();
				assert.equal(result.status, 0, result.stdout + result.stderr);
				await writeFile(join(src, "untracked.ts"), dirty);
				assert.equal(check().status, 1);
			},
		);

		for (const fixture of cases) {
			await t.test(fixture.name, async (sub) => {
				const options = await project(sub, engine);
				for (const file of [fixture, ...(fixture.manifest ? [fixture.manifest] : [])]) {
					const path = join(options.cwd, file.path);
					await mkdir(dirname(path), { recursive: true });
					await writeFile(path, file.content);
				}
				const result = spawnSync(process.execPath, [script], options);
				const output = result.stdout + result.stderr;
				assert.equal(result.status, fixture.errors !== undefined ? 1 : 0, output);
				if (fixture.message) {
					assert.equal([...output.matchAll(fixture.message)].length, fixture.errors, output);
				}
			});
		}
	});
}
