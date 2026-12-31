import { describe, expect, test } from "vitest";
import { normalizeSessionName, parseArgs } from "../src/cli/args.ts";

describe("parseArgs", () => {
	test.each([
		{ args: ["--version"], expected: { version: true } },
		{ args: ["-v"], expected: { version: true } },
		{ args: ["--help"], expected: { help: true } },
		{ args: ["-h"], expected: { help: true } },
		{ args: ["--print"], expected: { print: true } },
		{ args: ["-p"], expected: { print: true } },
		{ args: ["--continue"], expected: { continue: true } },
		{ args: ["-c"], expected: { continue: true } },
		{ args: ["--resume"], expected: { resume: true } },
		{ args: ["-r"], expected: { resume: true } },
		{ args: ["--no-session"], expected: { noSession: true } },
		{ args: ["--no-extensions"], expected: { noExtensions: true } },
		{ args: ["--no-mcp"], expected: { noMcp: true } },
		{ args: ["--no-skills"], expected: { noSkills: true } },
		{ args: ["--no-prompt-templates"], expected: { noPromptTemplates: true } },
		{ args: ["--no-themes"], expected: { noThemes: true } },
		{ args: ["--no-context-files"], expected: { noContextFiles: true } },
		{ args: ["-nc"], expected: { noContextFiles: true } },
		{ args: ["--approve"], expected: { projectTrustOverride: true } },
		{ args: ["-a"], expected: { projectTrustOverride: true } },
		{ args: ["--no-approve"], expected: { projectTrustOverride: false } },
		{ args: ["-na"], expected: { projectTrustOverride: false } },
		{ args: ["--verbose"], expected: { verbose: true } },
		{ args: ["--offline"], expected: { offline: true } },
		{ args: ["--no-tools"], expected: { noTools: true } },
		{ args: ["-nt"], expected: { noTools: true } },
		{ args: ["--no-builtin-tools"], expected: { noBuiltinTools: true } },
		{ args: ["-nbt"], expected: { noBuiltinTools: true } },
	])("parses boolean flag $args", ({ args, expected }) => {
		const result = parseArgs(args);
		expect(result).toMatchObject(expected);
		expect(result.unknownFlags.size).toBe(0);
	});

	test.each([
		{ args: ["--provider", "openai"], expected: { provider: "openai" } },
		{ args: ["--model", "gpt-4o"], expected: { model: "gpt-4o" } },
		{ args: ["--api-key", "sk-test-key"], expected: { apiKey: "sk-test-key" } },
		{ args: ["--system-prompt", "You are helpful"], expected: { systemPrompt: "You are helpful" } },
		{
			args: ["--append-system-prompt", "A", "--append-system-prompt", "B"],
			expected: { appendSystemPrompt: ["A", "B"] },
		},
		{ args: ["--session", "/path/to/session.jsonl"], expected: { session: "/path/to/session.jsonl" } },
		{ args: ["--session-id", "orchestrated-session"], expected: { sessionId: "orchestrated-session" } },
		{ args: ["--fork", "1234abcd"], expected: { fork: "1234abcd", messages: [] } },
		{ args: ["--export", "session.jsonl"], expected: { export: "session.jsonl" } },
		{ args: ["--thinking", "high"], expected: { thinking: "high" } },
		{
			args: ["--models", "gpt-4o,claude-sonnet,gemini-pro"],
			expected: { models: ["gpt-4o", "claude-sonnet", "gemini-pro"] },
		},
		// Issue #10334
		{ args: ["--models", "gpt-4o, ,claude-sonnet,"], expected: { models: ["gpt-4o", "claude-sonnet"] } },
		{ args: ["--name", "my-session"], expected: { name: "my-session" } },
		{ args: ["-n", "quick-session"], expected: { name: "quick-session" } },
		{ args: ["--name", ""], expected: { name: "" } },
		{ args: ["--extension", "./ext1.ts", "-e", "./ext2.ts"], expected: { extensions: ["./ext1.ts", "./ext2.ts"] } },
		{
			args: ["--no-extensions", "-e", "foo.ts", "-e", "bar.ts"],
			expected: { noExtensions: true, extensions: ["foo.ts", "bar.ts"] },
		},
		{ args: ["--skill", "./skill-a", "--skill", "./skill-b"], expected: { skills: ["./skill-a", "./skill-b"] } },
		{
			args: ["--prompt-template", "./one", "--prompt-template", "./two"],
			expected: { promptTemplates: ["./one", "./two"] },
		},
		{
			args: ["--theme", "./dark.json", "--theme", "./light.json"],
			expected: { themes: ["./dark.json", "./light.json"] },
		},
		{ args: ["--use-theme", "light"], expected: { useTheme: "light" } },
		{ args: ["--tools", "read,bash"], expected: { tools: ["read", "bash"] } },
		{ args: ["-t", "read,bash"], expected: { tools: ["read", "bash"] } },
		{ args: ["-t", "+codemode,-write"], expected: { tools: ["+codemode", "-write"], diagnostics: [] } },
		{ args: ["--exclude-tools", "read,bash"], expected: { excludeTools: ["read", "bash"] } },
		{ args: ["-xt", "read,bash"], expected: { excludeTools: ["read", "bash"] } },
		{ args: ["--no-tools", "--tools", "read,bash"], expected: { noTools: true, tools: ["read", "bash"] } },
		{
			args: ["--no-builtin-tools", "--tools", "read,bash"],
			expected: { noBuiltinTools: true, tools: ["read", "bash"] },
		},
	])("parses value flag $args", ({ args, expected }) => {
		const result = parseArgs(args);
		expect(result).toMatchObject(expected);
		expect(result.unknownFlags.size).toBe(0);
	});

	test.each([
		["--provider", "--provider"],
		["--model", "--model"],
		["--api-key", "--api-key"],
		["--system-prompt", "--system-prompt"],
		["--append-system-prompt", "--append-system-prompt"],
		["--session", "--session"],
		["--session-id", "--session-id"],
		["--fork", "--fork"],
		["--session-dir", "--session-dir"],
		["--models", "--models"],
		["--tools", "--tools"],
		["-t", "--tools"],
		["--exclude-tools", "--exclude-tools"],
		["-xt", "--exclude-tools"],
		["--thinking", "--thinking"],
		["--export", "--export"],
		["--extension", "--extension"],
		["-e", "--extension"],
		["--skill", "--skill"],
		["--prompt-template", "--prompt-template"],
		["--theme", "--theme"],
		["--name", "--name"],
	])("reports trailing %s as missing a value", (flag, name) => {
		const result = parseArgs([flag]);
		expect(result.unknownFlags.size).toBe(0);
		expect(result.diagnostics).toEqual([{ type: "error", message: `${name} requires a value` }]);
	});

	test("continues to consume dash-prefixed values and YAML frontmatter prompts after -p", () => {
		const dashValues = parseArgs(["--system-prompt", "- Be concise", "-t", "-write"]);
		expect(dashValues).toMatchObject({ systemPrompt: "- Be concise", tools: ["-write"], diagnostics: [] });

		const prompt = "---\ntitle: hello\n---\nSay hi.";
		const frontmatter = parseArgs(["-p", prompt]);
		expect(frontmatter).toMatchObject({ print: true, messages: [prompt] });
		expect(frontmatter.unknownFlags.size).toBe(0);

		const withOptions = parseArgs(["-p", "--provider", "openai", "Say hi."]);
		expect(withOptions).toMatchObject({ print: true, provider: "openai", messages: ["Say hi."] });
	});

	test("preserves custom session IDs alongside non-persisting flags", () => {
		for (const [flag, key] of [
			["--help", "help"],
			["--list-models", "listModels"],
			["--no-session", "noSession"],
		] as const) {
			expect(parseArgs(["--session-id", "ephemeral-id", flag])).toMatchObject({
				sessionId: "ephemeral-id",
				[key]: true,
			});
		}
	});

	test("normalizes display names and rejects whitespace-only values", () => {
		expect(normalizeSessionName("  named session  ")).toBe("named session");
		expect(normalizeSessionName("   ")).toBeUndefined();
	});

	// Issue #9045
	describe("--mode, --tui-mode, --use-theme, and tool validation", () => {
		test.each(["text", "json", "rpc"] as const)("parses --mode %s", (mode) => {
			expect(parseArgs(["--mode", mode])).toMatchObject({ mode, diagnostics: [] });
		});

		test.each(["yaml", ""])("rejects invalid --mode value %j without consuming later flags", (mode) => {
			const result = parseArgs(["--mode", mode, "--version"]);
			expect(result.mode).toBeUndefined();
			expect(result).toMatchObject({
				version: true,
				messages: [],
				diagnostics: [{ type: "error", message: `Invalid mode "${mode}". Valid values: text, json, rpc` }],
			});
			expect(result.unknownFlags.size).toBe(0);
		});

		test.each([
			{
				args: ["--mode"],
				unsetKey: "mode" as const,
				expected: { diagnostics: [{ type: "error", message: "--mode requires text, json, or rpc" }] },
			},
			{
				args: ["--mode", "--version"],
				unsetKey: "mode" as const,
				expected: {
					version: true,
					diagnostics: [{ type: "error", message: "--mode requires text, json, or rpc" }],
				},
			},
			{
				args: ["--mode", "json", "--mode", "yaml"],
				unsetKey: undefined,
				expected: {
					diagnostics: [{ type: "error", message: 'Invalid mode "yaml". Valid values: text, json, rpc' }],
				},
			},
			{
				args: ["--use-theme", "--print"],
				unsetKey: "useTheme" as const,
				expected: { print: true, diagnostics: [{ type: "error", message: "--use-theme requires a theme name" }] },
			},
			{
				args: ["--tui-mode", "other"],
				unsetKey: undefined,
				expected: {
					diagnostics: [{ type: "error", message: 'Invalid TUI mode "other". Valid values: regular, fullscreen' }],
				},
			},
			{
				args: ["--tui-mode"],
				unsetKey: undefined,
				expected: { diagnostics: [{ type: "error", message: "--tui-mode requires regular or fullscreen" }] },
			},
			{
				args: ["--tools", "read,+codemode"],
				unsetKey: "tools" as const,
				expected: {
					diagnostics: [
						{ type: "error", message: "--tools: tool names cannot be mixed with +name or -name entries" },
					],
				},
			},
			{
				args: ["-t", "+mcp__radius__*"],
				unsetKey: "tools" as const,
				expected: {
					diagnostics: [
						{
							type: "error",
							message: "-t: +name and -name entries take exact tool names, not patterns: +mcp__radius__*",
						},
					],
				},
			},
		])("reports diagnostic for $args", ({ args, unsetKey, expected }) => {
			const result = parseArgs(args);
			if (unsetKey !== undefined) {
				expect(result[unsetKey]).toBeUndefined();
			}
			expect(result).toMatchObject(expected);
			expect(result.unknownFlags.size).toBe(0);
		});

		test.each(["regular", "fullscreen"] as const)("parses --tui-mode %s", (tuiMode) => {
			expect(parseArgs(["--tui-mode", tuiMode]).tuiMode).toBe(tuiMode);
		});

		test("treats removed --ui-mode as an unknown flag", () => {
			const result = parseArgs(["--ui-mode", "fullscreen"]);
			expect(result.tuiMode).toBeUndefined();
			expect(result.unknownFlags.get("ui-mode")).toBe("fullscreen");
		});
	});

	describe("messages, file args, unknown flags, and combined invocations", () => {
		test("parses mixed messages, @file args, and multiple flags together", () => {
			const result = parseArgs([
				"--provider",
				"anthropic",
				"--model",
				"claude-sonnet",
				"--name",
				"named-run",
				"--print",
				"--thinking",
				"high",
				"--version",
				"--help",
				"@prompt.md",
				"Do the task",
				"@image.png",
				"extra",
			]);
			expect(result).toMatchObject({
				provider: "anthropic",
				model: "claude-sonnet",
				name: "named-run",
				print: true,
				thinking: "high",
				version: true,
				help: true,
				fileArgs: ["prompt.md", "image.png"],
				messages: ["Do the task", "extra"],
			});
		});

		test.each([
			{ args: ["--unknown-flag", "message"], value: "message", messages: [] },
			{ args: ["--unknown-flag"], value: true, messages: [] },
			{ args: ["--unknown-flag=value"], value: "value", messages: [] },
		])("captures unknown long flag $args", ({ args, value, messages }) => {
			const result = parseArgs(args);
			expect(result.messages).toEqual(messages);
			expect(result.unknownFlags.get("unknown-flag")).toBe(value);
		});
	});
});

describe("parseArgs resumeFlags", () => {
	test("records restriction and resource flags as typed, in order, with their values", () => {
		const args = [
			"-t",
			"read,grep",
			"--no-extensions",
			"-e",
			"./ext.ts",
			"--extension",
			"/abs/other.ts",
			"--skill",
			"./skills",
			"--append-system-prompt",
			"Be terse",
			"-na",
		];
		expect(parseArgs(args).resumeFlags).toEqual(args);
	});

	test("leaves out flags kept in the session, session pickers, secrets, cosmetics and messages", () => {
		const result = parseArgs([
			"--model",
			"sonnet",
			"--thinking",
			"high",
			"--api-key",
			"secret",
			"--session",
			"abc",
			"-c",
			"--offline",
			"--tools",
			"read",
			"@notes.md",
			"hello",
			"--",
			"--no-tools",
		]);
		expect(result.resumeFlags).toEqual(["--tools", "read"]);
	});
});
