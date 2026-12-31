import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { type AutocompleteProvider, CombinedAutocompleteProvider } from "../src/autocomplete.ts";
import { applyCompletion, createEditor, flushAutocomplete, typeText } from "./editor-fixtures.ts";

await describe("Autocomplete menus", async () => {
	await it("moves the autocomplete selection with selection page keys (#7629)", async () => {
		const editor = createEditor();
		let submitted = "";
		editor.onSubmit = (text) => {
			submitted = text;
		};
		editor.setAutocompleteProvider({
			getSuggestions: async () => ({
				items: Array.from({ length: 12 }, (_, index) => ({
					value: `/command-${index}`,
					label: `command-${index}`,
				})),
				prefix: "/",
			}),
			applyCompletion,
		});

		assert.equal(editor.capturesViewportInput, false);
		editor.handleInput("/");
		await flushAutocomplete();
		assert.equal(editor.capturesViewportInput, true);

		editor.handleInput("\x1b[6~");
		editor.handleInput("\x1b[6~");
		editor.handleInput("\x1b[5~");
		editor.handleInput("\r");

		assert.equal(submitted, "/command-5");
	});

	// Regression test for #12309: Enter on a Tab menu for an absolute path submitted the prompt.
	await it("Enter on a Tab path menu with a / prefix completes without submitting", async () => {
		const editor = createEditor();
		const submitted: string[] = [];
		editor.onSubmit = (text) => submitted.push(text);
		editor.setAutocompleteProvider({
			getSuggestions: async () => ({
				items: [
					{ value: "/tmp/x/file-one.md", label: "file-one.md" },
					{ value: "/tmp/x/file-two.md", label: "file-two.md" },
				],
				prefix: "/tmp/x/fi",
			}),
			applyCompletion,
		});
		editor.setText("look at /tmp/x/fi");

		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		editor.handleInput("\r");

		assert.deepEqual(submitted, []);
		assert.equal(editor.getText(), "look at /tmp/x/file-one.md");
	});

	await it("Enter on an argument menu with a / prefix completes without submitting", async () => {
		const editor = createEditor();
		const submitted: string[] = [];
		editor.onSubmit = (text) => submitted.push(text);
		editor.setAutocompleteProvider(
			new CombinedAutocompleteProvider(
				[
					{
						name: "open",
						getArgumentCompletions: (prefix) =>
							prefix.startsWith("/") ? [{ value: "/tmp/alpha", label: "alpha" }] : null,
					},
				],
				process.cwd(),
			),
		);

		typeText(editor, "/open /tm");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		editor.handleInput("\r");

		assert.deepEqual(submitted, []);
		assert.equal(editor.getText(), "/open /tmp/alpha");
	});

	await it("Enter on a Tab slash command menu submits the command", async () => {
		const editor = createEditor();
		const submitted: string[] = [];
		editor.onSubmit = (text) => submitted.push(text);
		editor.setAutocompleteProvider(
			new CombinedAutocompleteProvider([{ name: "model" }, { name: "session" }], process.cwd()),
		);
		editor.setText("/mo");

		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		editor.handleInput("\r");

		assert.deepEqual(submitted, ["/model"]);
	});

	await it("auto-applies single force-file suggestion without showing menu", async () => {
		const editor = createEditor();

		const mockProvider: AutocompleteProvider = {
			getSuggestions: async (lines, _cursorLine, cursorCol, options) => {
				if (options.force !== true) {
					return null;
				}
				const text = lines[0] ?? "";
				const prefix = text.slice(0, cursorCol);
				if (prefix === "Work") {
					return {
						items: [{ value: "Workspace/", label: "Workspace/" }],
						prefix: "Work",
					};
				}
				return null;
			},
			applyCompletion,
		};

		editor.setAutocompleteProvider(mockProvider);

		// Type "Work"
		editor.handleInput("W");
		editor.handleInput("o");
		editor.handleInput("r");
		editor.handleInput("k");
		assert.equal(editor.getText(), "Work");

		// Press Tab - should auto-apply without showing menu
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "Workspace/");
		assert.equal(editor.isShowingAutocomplete(), false);

		// Undo should restore to "Work"
		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "Work");
	});

	await it("shows menu when force-file has multiple suggestions", async () => {
		const editor = createEditor();

		const mockProvider: AutocompleteProvider = {
			getSuggestions: async (lines, _cursorLine, cursorCol, options) => {
				if (options.force !== true) {
					return null;
				}
				const text = lines[0] ?? "";
				const prefix = text.slice(0, cursorCol);
				if (prefix === "src") {
					return {
						items: [
							{ value: "src/", label: "src/" },
							{ value: "src.txt", label: "src.txt" },
						],
						prefix: "src",
					};
				}
				return null;
			},
			applyCompletion,
		};

		editor.setAutocompleteProvider(mockProvider);

		// Type "src"
		editor.handleInput("s");
		editor.handleInput("r");
		editor.handleInput("c");
		assert.equal(editor.getText(), "src");

		// Press Tab - should show menu because there are multiple suggestions
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "src");
		assert.equal(editor.isShowingAutocomplete(), true);

		// Press Tab again to accept first suggestion
		editor.handleInput("\t");
		assert.equal(editor.getText(), "src/");
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	await it("keeps suggestions open when typing in force mode (Tab-triggered)", async () => {
		const editor = createEditor();

		const allFiles = [
			{ value: "readme.md", label: "readme.md" },
			{ value: "package.json", label: "package.json" },
			{ value: "src/", label: "src/" },
			{ value: "dist/", label: "dist/" },
		];

		const mockProvider: AutocompleteProvider = {
			getSuggestions: async (lines, _cursorLine, cursorCol, options) => {
				const text = lines[0] ?? "";
				const prefix = text.slice(0, cursorCol);
				const shouldMatch = options.force === true || prefix.includes("/") || prefix.startsWith(".");
				if (!shouldMatch) {
					return null;
				}
				const filtered = allFiles.filter((f) => f.value.toLowerCase().startsWith(prefix.toLowerCase()));
				if (filtered.length > 0) {
					return { items: filtered, prefix };
				}
				return null;
			},
			applyCompletion,
		};

		editor.setAutocompleteProvider(mockProvider);

		// Press Tab on empty prompt - should show all files (force mode)
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);

		// Type "r" - should narrow to "readme.md" (force mode keeps suggestions open)
		editor.handleInput("r");
		await flushAutocomplete();
		assert.equal(editor.getText(), "r");
		assert.equal(editor.isShowingAutocomplete(), true);

		// Type "e" - should still show "readme.md"
		editor.handleInput("e");
		await flushAutocomplete();
		assert.equal(editor.getText(), "re");
		assert.equal(editor.isShowingAutocomplete(), true);

		// Accept with Tab
		editor.handleInput("\t");
		assert.equal(editor.getText(), "readme.md");
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	await it("re-queries the autocomplete picker when the cursor moves back into the command name", async () => {
		// Regression for earendil-works/pi#5496: arrowing left out of a slash
		// command's argument region must re-query the picker, not leave the
		// stale argument list showing. Before the fix, moveCursor() never
		// called updateAutocomplete(), so `/cmd ` (argument menu) + Left kept
		// displaying the arguments against a `/cmd` prefix — and a Tab there
		// would concatenate the stale suggestion onto the partial command name.
		const editor = createEditor();

		const mockProvider: AutocompleteProvider = {
			getSuggestions: async (lines, _cursorLine, cursorCol) => {
				const before = (lines[0] ?? "").slice(0, cursorCol);
				if (!before.startsWith("/")) {
					return null;
				}
				// Past the command name (a space before the cursor): offer arguments.
				if (before.includes(" ")) {
					return {
						items: [
							{ value: "repo", label: "repo" },
							{ value: "message", label: "message" },
							{ value: "help", label: "help" },
						],
						prefix: before.slice(before.indexOf(" ") + 1),
					};
				}
				// Inside the command name: offer the command name only.
				return { items: [{ value: "cmd", label: "cmd" }], prefix: before };
			},
			applyCompletion,
		};

		editor.setAutocompleteProvider(mockProvider);

		// Type `/cmd ` so the picker ends up showing the argument list.
		for (const ch of "/cmd ") {
			editor.handleInput(ch);
			await flushAutocomplete();
		}
		assert.equal(editor.getText(), "/cmd ");
		assert.equal(editor.isShowingAutocomplete(), true);
		const atArg = editor
			.render(80)
			.map((l) => stripVTControlCharacters(l))
			.join("\n");
		assert.ok(atArg.includes("repo"), "argument menu should be visible at `/cmd `");

		// Arrow Left back into the command name (`/cmd`).
		editor.handleInput("\x1b[D");
		await flushAutocomplete();

		// The picker must have re-queried: the stale argument items are gone
		// (replaced by the command-name suggestion, or the picker closed).
		const afterMove = editor
			.render(80)
			.map((l) => stripVTControlCharacters(l))
			.join("\n");
		assert.ok(!afterMove.includes("repo"), "stale argument menu must not survive the cursor move");
		assert.ok(!afterMove.includes("message"), "stale argument menu must not survive the cursor move");
	});

	await it("hides autocomplete when backspacing slash command to empty", async () => {
		const editor = createEditor();

		// Mock provider with slash commands
		const mockProvider: AutocompleteProvider = {
			getSuggestions: async (lines, _cursorLine, cursorCol) => {
				const text = lines[0] ?? "";
				const prefix = text.slice(0, cursorCol);
				// Only return slash command suggestions when line starts with /
				if (prefix.startsWith("/")) {
					const commands = [
						{ value: "/model", label: "model", description: "Change model" },
						{ value: "/help", label: "help", description: "Show help" },
					];
					const query = prefix.slice(1); // Remove leading /
					const filtered = commands.filter((c) => c.value.startsWith(query));
					if (filtered.length > 0) {
						return { items: filtered, prefix };
					}
				}
				return null;
			},
			applyCompletion,
		};

		editor.setAutocompleteProvider(mockProvider);

		// Type "/" - should show slash command suggestions
		editor.handleInput("/");
		await flushAutocomplete();
		assert.equal(editor.getText(), "/");
		assert.equal(editor.isShowingAutocomplete(), true);

		// Backspace to delete "/" - should hide autocomplete completely
		editor.handleInput("\x7f"); // Backspace
		await flushAutocomplete();
		assert.equal(editor.getText(), "");
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	for (const [prefix, expected] of [
		["two", "two"],
		["th", "three"],
		["t", "three"],
	] as const) {
		await it(`accepts the best argument for ${prefix} rather than the first suggestion`, async () => {
			const editor = createEditor();
			const submitted: string[] = [];
			editor.onSubmit = (text) => submitted.push(text);
			// Extension completers may return unfiltered choices. The exact match must win
			// even when a longer prefix match comes before it.
			editor.setAutocompleteProvider(
				new CombinedAutocompleteProvider(
					[
						{
							name: "choose",
							getArgumentCompletions: () =>
								["one", "three", "two-more", "two"].map((value) => ({ value, label: value })),
						},
					],
					process.cwd(),
				),
			);
			editor.setText("/choose ");
			typeText(editor, prefix);
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), true);
			editor.handleInput("\r");
			assert.equal(editor.getText(), `/choose ${expected}`);
			assert.deepEqual(submitted, []);
			assert.equal(editor.isShowingAutocomplete(), false);
		});
	}

	await it("awaits async slash command argument completions", async () => {
		const editor = createEditor();
		const provider = new CombinedAutocompleteProvider(
			[
				{
					name: "load-skills",
					description: "Load skills",
					getArgumentCompletions: async (prefix) =>
						prefix.startsWith("s") ? [{ value: "skill-a", label: "skill-a" }] : null,
				},
			],
			process.cwd(),
		);
		editor.setAutocompleteProvider(provider);
		editor.setText("/load-skills ");

		editor.handleInput("s");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);

		editor.handleInput("\t");
		assert.equal(editor.getText(), "/load-skills skill-a");
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	await it("ignores an invalid argument completion returned by a JavaScript extension", async () => {
		const editor = createEditor();
		const command = { name: "load-skills" };
		Object.defineProperty(command, "getArgumentCompletions", { value: () => "not-an-array" });
		editor.setAutocompleteProvider(new CombinedAutocompleteProvider([command], process.cwd()));
		editor.setText("/load-skills ");

		editor.handleInput("s");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), false);
		assert.equal(editor.getText(), "/load-skills s");
	});

	await it("does not show argument completions when command has no argument completer", async () => {
		const editor = createEditor();
		const provider = new CombinedAutocompleteProvider(
			[
				{ name: "help", description: "Show help" },
				{
					name: "model",
					description: "Switch model",
					getArgumentCompletions: () => [{ value: "claude-opus", label: "claude-opus" }],
				},
			],
			process.cwd(),
		);
		editor.setAutocompleteProvider(provider);

		editor.handleInput("/");
		editor.handleInput("h");
		editor.handleInput("e");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);

		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "/help ");
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	await it("opens arguments on Tab but submits on Enter from the same slash command menu", async () => {
		const editor = createEditor();
		const submitted: string[] = [];
		editor.onSubmit = (text) => submitted.push(text);
		const argumentPrefixes: string[] = [];
		const provider = new CombinedAutocompleteProvider(
			[
				{
					name: "google-tier",
					description: "Select Google API tier",
					getArgumentCompletions: (prefix) => {
						argumentPrefixes.push(prefix);
						return ["free", "pro", "enterprise"]
							.filter((tier) => tier.startsWith(prefix))
							.map((tier) => ({ value: tier, label: tier }));
					},
				},
			],
			process.cwd(),
		);
		editor.setAutocompleteProvider(provider);

		typeText(editor, "/goog");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		editor.handleInput("\r");
		assert.deepEqual(submitted, ["/google-tier"]);
		assert.equal(editor.getText(), "");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), false);
		assert.deepEqual(argumentPrefixes, []);

		typeText(editor, "/goog");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);

		// Tab completes the command name and opens argument completions immediately.
		editor.handleInput("\t");
		assert.equal(editor.getText(), "/google-tier ");
		await flushAutocomplete();
		assert.deepEqual(argumentPrefixes, [""]);
		assert.equal(editor.isShowingAutocomplete(), true);
		const argMenu = editor
			.render(80)
			.map((line) => stripVTControlCharacters(line))
			.join("\n");
		assert.ok(argMenu.includes("free"));
		assert.ok(argMenu.includes("pro"));

		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "/goog");
		assert.equal(editor.isShowingAutocomplete(), false);
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "/goog");
		assert.equal(editor.isShowingAutocomplete(), true);
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "/google-tier ");
		assert.equal(editor.isShowingAutocomplete(), true);

		// Escape dismisses the auto-opened argument menu cleanly.
		editor.handleInput("\x1b");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), false);
		assert.equal(editor.getText(), "/google-tier ");

		// Re-run via leading whitespace and accept an argument item with Tab (must not reopen in a loop).
		editor.setText("");
		typeText(editor, "  /goog");
		await flushAutocomplete();
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "  /google-tier ");
		assert.equal(editor.isShowingAutocomplete(), true);

		editor.handleInput("\x1b[B"); // Down -> "pro"
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "  /google-tier pro");
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	await it("opens argument completions immediately when clicking a slash command name", async () => {
		const editor = createEditor();
		const provider = new CombinedAutocompleteProvider(
			[
				{
					name: "google-tier",
					description: "Select Google API tier",
					getArgumentCompletions: (prefix) =>
						["free", "pro"]
							.filter((tier) => tier.startsWith(prefix))
							.map((tier) => ({ value: tier, label: tier })),
				},
			],
			process.cwd(),
		);
		editor.setAutocompleteProvider(provider);

		typeText(editor, "/goog");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);

		// Render to populate hit-test geometry, then click row 0 of the autocomplete list (y = 3).
		editor.render(80);
		const clickRow = (y: number) => {
			const base = {
				button: "left" as const,
				x: 2,
				y,
				screenX: 2,
				screenY: y,
				width: 80,
				height: 10,
				shift: false,
				alt: false,
				ctrl: false,
			};
			editor.handleMouse({ ...base, type: "press" });
			editor.handleMouse({ ...base, type: "click", clickCount: 1 });
		};

		clickRow(3);
		assert.equal(editor.getText(), "/google-tier ");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		const argMenu = editor
			.render(80)
			.map((line) => stripVTControlCharacters(line))
			.join("\n");
		assert.ok(argMenu.includes("free"));
		assert.ok(argMenu.includes("pro"));

		// Clicking the second argument item ("pro" at y = 4) applies it without reopening autocomplete.
		clickRow(4);
		await flushAutocomplete();
		assert.equal(editor.getText(), "/google-tier pro");
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	await it("opens argument completions when typing a space after a slash command (menu open or closed)", async () => {
		const editor = createEditor();
		let providerCalls = 0;
		const baseProvider = new CombinedAutocompleteProvider(
			[
				{
					name: "google-tier",
					description: "Select Google API tier",
					getArgumentCompletions: (prefix) =>
						["free", "pro"]
							.filter((tier) => tier.startsWith(prefix))
							.map((tier) => ({ value: tier, label: tier })),
				},
				{
					name: "mcp",
					description: "Manage MCP servers",
					getArgumentCompletions: (prefix) => {
						const words = prefix.trimStart().split(/\s+/);
						const [action] = words;
						const server = words.at(1);
						if (server === undefined) {
							return ["login", "logout"]
								.filter((item) => item.startsWith(action))
								.map((item) => ({ value: `${item} `, label: item }));
						}
						if (action === "login") {
							return ["github", "linear"]
								.filter((name) => name.startsWith(server))
								.map((name) => ({ value: `${action} ${name}`, label: name }));
						}
						return null;
					},
				},
			],
			process.cwd(),
		);
		editor.setAutocompleteProvider({
			getSuggestions: (...args) => {
				providerCalls += 1;
				return baseProvider.getSuggestions(...args);
			},
			applyCompletion: (...args) => baseProvider.applyCompletion(...args),
		});

		// 1. Autocomplete open: typing space transitions cleanly from command list to argument list.
		typeText(editor, "/google-tier");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		editor.handleInput(" ");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		assert.ok(editor.render(80).map(stripVTControlCharacters).join("\n").includes("pro"));

		// 2. Typing space opens argument completions even after Escape closes the command-name picker.
		editor.setText("");
		typeText(editor, "/google-tier");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		editor.handleInput("\x1b");
		assert.equal(editor.isShowingAutocomplete(), false);
		editor.handleInput(" ");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		assert.ok(editor.render(80).map(stripVTControlCharacters).join("\n").includes("free"));

		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "/google-tier");
		assert.equal(editor.isShowingAutocomplete(), false);
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "/google-tier");

		// 2b. Rapid typing without waiting for intermediate lookups to settle still opens argument completions.
		editor.setText("");
		typeText(editor, "/google-tier ");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		assert.ok(editor.render(80).map(stripVTControlCharacters).join("\n").includes("pro"));

		// 3. Multi-word argument with autocomplete closed: typing space triggers next-argument completions.
		editor.setText("/mcp login");
		editor.handleInput(" ");
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		assert.ok(editor.render(80).map(stripVTControlCharacters).join("\n").includes("github"));

		// 4. Outside slash command context (prose or second line): typing space does not trigger autocomplete.
		editor.setText("hello");
		const callsBeforeProse = providerCalls;
		editor.handleInput(" ");
		await flushAutocomplete();
		assert.equal(providerCalls, callsBeforeProse);
		assert.equal(editor.isShowingAutocomplete(), false);

		editor.setText("first line\n/google-tier");
		const callsBeforeSecondLine = providerCalls;
		editor.handleInput(" ");
		await flushAutocomplete();
		assert.equal(providerCalls, callsBeforeSecondLine);
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	await it("keeps autocomplete closed when command returns empty or null argument completions", async () => {
		for (const result of [[], null]) {
			const editor = createEditor();
			const argumentPrefixes: string[] = [];
			editor.setAutocompleteProvider(
				new CombinedAutocompleteProvider(
					[
						{
							name: "no-matches",
							getArgumentCompletions: (prefix) => {
								argumentPrefixes.push(prefix);
								return result;
							},
						},
					],
					process.cwd(),
				),
			);
			typeText(editor, "/no-matches");
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), true);

			editor.handleInput("\t");
			await flushAutocomplete();
			assert.equal(editor.getText(), "/no-matches ");
			assert.deepEqual(argumentPrefixes, [""]);
			assert.equal(editor.isShowingAutocomplete(), false);

			editor.setText("/no-matches");
			editor.handleInput(" ");
			await flushAutocomplete();
			assert.deepEqual(argumentPrefixes, ["", ""]);
			assert.equal(editor.isShowingAutocomplete(), false);
		}
	});

	await it("refreshes or closes open autocomplete after cursor and kill/yank/scroll/jump mutations", async () => {
		const createEditorWithAutocomplete = () => {
			const queried: Array<{ line: string; before: string }> = [];
			const editor = createEditor(80, 15);
			editor.setAutocompleteProvider({
				getSuggestions: async (lines, cursorLine, cursorCol) => {
					const line = lines[cursorLine] ?? "";
					const before = line.slice(0, cursorCol);
					queried.push({ line, before });
					if (!before.startsWith("/")) {
						return null;
					}
					return {
						items: [
							{ value: "/model", label: "model" },
							{ value: "/mode", label: "mode" },
						],
						prefix: before,
					};
				},
				applyCompletion,
			});
			return { editor, queried };
		};

		// Ctrl+A closes autocomplete when cursor moves before "/"
		{
			const { editor } = createEditorWithAutocomplete();
			typeText(editor, "/mo");
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), true);
			editor.handleInput("\x01"); // Ctrl+A
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), false);
		}

		// Ctrl+E refreshes autocomplete with full text before cursor
		{
			const { editor, queried } = createEditorWithAutocomplete();
			editor.setText("/mo extra");
			editor.handleInput("\x01");
			for (let i = 0; i < 3; i++) {
				editor.handleInput("\x1b[C");
			}
			editor.handleInput("\t");
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), true);
			queried.length = 0;
			editor.handleInput("\x05"); // Ctrl+E
			await flushAutocomplete();
			assert.equal(queried.at(-1)?.before, "/mo extra");
		}

		// Alt+B / Alt+F refresh autocomplete
		{
			const { editor, queried } = createEditorWithAutocomplete();
			typeText(editor, "/mo foo");
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), true);
			queried.length = 0;
			editor.handleInput("\x1bb"); // Alt+B
			await flushAutocomplete();
			assert.equal(queried.at(-1)?.before, "/mo ");
			queried.length = 0;
			editor.handleInput("\x1bf"); // Alt+F
			await flushAutocomplete();
			assert.equal(queried.at(-1)?.before, "/mo foo");
		}

		// Ctrl+W, Alt+D, Ctrl+U, Ctrl+K refresh/close autocomplete
		{
			const { editor, queried } = createEditorWithAutocomplete();
			typeText(editor, "/mo foo");
			await flushAutocomplete();
			queried.length = 0;
			editor.handleInput("\x17"); // Ctrl+W deletes "foo"
			await flushAutocomplete();
			assert.equal(queried.at(-1)?.before, "/mo ");

			editor.handleInput("\x15"); // Ctrl+U clears line -> closes autocomplete
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), false);
		}

		{
			const { editor, queried } = createEditorWithAutocomplete();
			editor.setText("/mo bar baz");
			editor.handleInput("\x01");
			for (let i = 0; i < 3; i++) {
				editor.handleInput("\x1b[C");
			}
			editor.handleInput("\t");
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), true);
			queried.length = 0;
			editor.handleInput("\x1bd"); // Alt+D deletes " bar"
			await flushAutocomplete();
			assert.deepEqual(queried.at(-1), { line: "/mo baz", before: "/mo" });

			queried.length = 0;
			editor.handleInput("\x0b"); // Ctrl+K deletes " baz"
			await flushAutocomplete();
			assert.deepEqual(queried.at(-1), { line: "/mo", before: "/mo" });
		}

		// Ctrl+Y (yank) and Alt+Y (yankPop) refresh autocomplete
		{
			const { editor, queried } = createEditorWithAutocomplete();
			editor.setText("one");
			editor.handleInput("\x15"); // kill "one"
			editor.setText("two");
			editor.handleInput("\x15"); // kill "two"
			typeText(editor, "/mo ");
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), true);

			queried.length = 0;
			editor.handleInput("\x19"); // Ctrl+Y -> "/mo two"
			await flushAutocomplete();
			assert.equal(queried.at(-1)?.before, "/mo two");

			queried.length = 0;
			editor.handleInput("\x1by"); // Alt+Y -> "/mo one"
			await flushAutocomplete();
			assert.equal(queried.at(-1)?.before, "/mo one");
		}

		// pageScroll (Ctrl+PageDown) refreshes/closes autocomplete
		{
			const { editor } = createEditorWithAutocomplete();
			editor.setText("/mo\nline2\nline3\nline4\nline5\nline6");
			editor.render(80);
			editor.handleInput("\x1b[5;5~"); // Ctrl+PageUp to line 0
			editor.handleInput("\x05"); // end of "/mo"
			editor.handleInput("\t");
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), true);

			editor.handleInput("\x1b[6;5~"); // Ctrl+PageDown -> moves off line 0
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), false);
		}

		// jumpToChar (Ctrl+]) refreshes/closes autocomplete
		{
			const { editor, queried } = createEditorWithAutocomplete();
			editor.setText("/mo target");
			editor.handleInput("\x01");
			for (let i = 0; i < 3; i++) {
				editor.handleInput("\x1b[C");
			}
			editor.handleInput("\t");
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), true);

			queried.length = 0;
			editor.handleInput("\x1d"); // Ctrl+]
			editor.handleInput("g");
			await flushAutocomplete();
			assert.equal(queried.at(-1)?.before, "/mo tar");
		}
	});

	await it("exits history browsing when accepting a completion so Down keeps the completion", async () => {
		// Case 1: slash command accepted from menu
		{
			const editor = createEditor();
			editor.setAutocompleteProvider({
				getSuggestions: async (lines, cursorLine, cursorCol) => {
					const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
					if (!before.startsWith("/mo")) {
						return null;
					}
					return {
						items: [
							{ value: "/model", label: "model" },
							{ value: "/mode", label: "mode" },
						],
						prefix: before,
					};
				},
				applyCompletion,
			});

			editor.addToHistory("/mo");
			typeText(editor, "unsent draft");

			editor.handleInput("\x01"); // start of line so Up enters history
			editor.handleInput("\x1b[A"); // Up -> recalls "/mo"
			assert.equal(editor.getText(), "/mo");

			editor.handleInput("\x05"); // Ctrl+E -> end of "/mo" (stays in history browsing)
			editor.handleInput("\t"); // open menu
			await flushAutocomplete();
			editor.handleInput("\t"); // accept "/model"
			assert.equal(editor.getText(), "/model");

			// Down arrow must NOT revert back to "unsent draft"
			editor.handleInput("\x1b[B");
			assert.equal(editor.getText(), "/model");
		}

		// Case 2: single-match forced Tab auto-accept
		{
			const editor = createEditor();
			editor.setAutocompleteProvider({
				getSuggestions: async (lines, cursorLine, cursorCol) => {
					const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
					if (before !== "src/in") {
						return null;
					}
					return {
						items: [{ value: "src/index.ts", label: "src/index.ts" }],
						prefix: before,
					};
				},
				applyCompletion,
			});

			editor.addToHistory("src/in");
			typeText(editor, "unsent draft");

			editor.handleInput("\x01");
			editor.handleInput("\x1b[A"); // recalls "src/in"
			assert.equal(editor.getText(), "src/in");

			editor.handleInput("\x05"); // end of "src/in"
			editor.handleInput("\t"); // single-match force auto-accept
			await flushAutocomplete();
			assert.equal(editor.getText(), "src/index.ts");

			editor.handleInput("\x1b[B"); // Down must keep "src/index.ts"
			assert.equal(editor.getText(), "src/index.ts");
		}
	});
});
