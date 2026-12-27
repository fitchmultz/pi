import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { installConsumer } from "./local-package-install.mjs";
import { produceArtifactSet } from "./package-artifacts.mjs";
import { codingAgentName, smokeTestCodingAgent, tuiPrebuildRelativePath } from "./coding-agent-smoke.mjs";

test("matches the Linux TUI prebuild to the host libc", (t) => {
	const termux = process.env.TERMUX_VERSION;
	try {
		delete process.env.TERMUX_VERSION;
		t.mock.method(process.report, "getReport", () => ({ header: { glibcVersionRuntime: "2.28" } }));
		assert.equal(tuiPrebuildRelativePath("linux", "arm64"), "native/linux/prebuilds/linux-arm64-gnu/linux-platform-x11.node");
		t.mock.method(process.report, "getReport", () => ({ header: {} }));
		assert.equal(tuiPrebuildRelativePath("linux", "x64"), "native/linux/prebuilds/linux-x64-musl/linux-platform-x11.node");
		assert.equal(tuiPrebuildRelativePath("android", "arm64"), undefined);
	} finally {
		if (termux === undefined) delete process.env.TERMUX_VERSION;
		else process.env.TERMUX_VERSION = termux;
	}
});

function writePackage(directory, manifest, files) {
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(directory, path)), { recursive: true });
		writeFileSync(join(directory, path), content);
	}
}

function createFixture(t, { importUndeclared = false } = {}) {
	const temporaryRoot = mkdtempSync(join(tmpdir(), "pi-coding-agent-smoke-test-"));
	t.after(() => rmSync(temporaryRoot, { recursive: true, force: true }));
	const root = join(temporaryRoot, "fixture with spaces");
	const repoRoot = join(root, "repo");
	mkdirSync(repoRoot, { recursive: true });
	writeFileSync(join(repoRoot, "package.json"), '{"name":"fixture","private":true}\n');
	writePackage(
		join(repoRoot, "packages", codingAgentName.split("/")[1]),
		{
			name: codingAgentName,
			version: "1.0.0",
			type: "module",
			main: "./dist/index.js",
			types: "./dist/index.d.ts",
			exports: {
				".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
				"./sdk": { types: "./dist/index.d.ts", import: "./dist/bundle/index.js" },
				"./headless": { types: "./dist/headless.d.ts", import: "./dist/bundle/headless.js" },
			},
			files: ["dist"],
			bin: { pi: "dist/bundle/cli.js" },
		},
		{
			"dist/index.js": `${importUndeclared ? 'import "@earendil-works/undeclared";' : ""}
export function createAgentSession() {}
export class SessionManager { static inMemory() {} }
export class ModelRuntime { static create() {} }
`,
			"dist/index.d.ts": "export {};\n",
			"dist/bundle/index.js": `export function createAgentSession() {}
export class SessionManager { static inMemory() {} }
export class ModelRuntime { static create() {} }
`,
			"dist/bundle/headless.js": `export class AgentSession {}
export class SessionManager { static inMemory() {} }
export class ModelRuntime { static create() {} }
export function createBackgroundCommandExtension() {}
`,
			"dist/cli.js": 'console.log("1.0.0");\n',
			"dist/bundle/cli.js": 'console.log("1.0.0");\n',
		},
	);
	const artifactSet = produceArtifactSet({ build: false, outDir: join(root, "artifacts"), repoRoot, source: null });
	const directory = join(root, "consumer");
	installConsumer({ artifactSet, directory, packageNames: [codingAgentName] });
	return directory;
}

test("accepts a valid coding-agent package", (t) => {
	smokeTestCodingAgent(createFixture(t));
});

// #9132: smoke-test the public SDK, not just a bundled CLI that hides missing imports.
test("fails when the SDK imports an undeclared package despite a working CLI", (t) => {
	const directory = createFixture(t, { importUndeclared: true });
	assert.throws(() => smokeTestCodingAgent(directory), /Cannot find package '@earendil-works\/undeclared'/);
});

test("smoke children retain the Termux environment without leaking provider keys", (t) => {
	const directory = createFixture(t);
	const pkg = join(directory, "node_modules", codingAgentName);
	const prefix = join(directory, "termux-prefix");
	const guard = `import assert from "node:assert/strict";
assert.equal(process.env.PREFIX, ${JSON.stringify(prefix)});
assert.equal(process.env.LD_PRELOAD ?? "", "");
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
`;
	for (const entry of ["dist/index.js", "dist/cli.js", "dist/bundle/cli.js"]) {
		const file = join(pkg, entry);
		writeFileSync(file, guard + readFileSync(file, "utf8"));
	}
	const platform = process.platform;
	const inherited = {
		PREFIX: process.env.PREFIX, LD_PRELOAD: process.env.LD_PRELOAD, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
	};
	try {
		Object.defineProperty(process, "platform", { value: "android", configurable: true });
		process.env.PREFIX = prefix;
		process.env.LD_PRELOAD = "";
		process.env.ANTHROPIC_API_KEY = "must-not-leak";
		smokeTestCodingAgent(directory);
	} finally {
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
		for (const [name, value] of Object.entries(inherited)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});
