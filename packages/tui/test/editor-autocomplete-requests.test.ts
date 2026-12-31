import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CombinedAutocompleteProvider } from "../src/autocomplete.ts";
import type { Editor } from "../src/components/editor.ts";
import { applyCompletion, createEditor, flushAutocomplete, typeText } from "./editor-fixtures.ts";

/** Two suggestions open the menu; Tab applies a single suggestion directly. */
const twoSuggestions = {
	items: [
		{ value: "alpha", label: "alpha" },
		{ value: "beta", label: "beta" },
	],
	prefix: "",
};

await describe("Autocomplete triggers and requests", async () => {
	await it("debounces symbol completion at the start and after punctuation", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		for (const [before, trigger] of [
			["", "@"],
			["", "#"],
			["", "$"],
			["", "-"],
			["查看，", "@"],
			["\u3000", "#"],
			["(", "-"],
			["see (", "@"],
			["\x60", "#"],
			["[", "$"],
			...Array.from(
				"，．：；！？（）［］｛｝“”‘’…—。、「」『』《》【】",
				(punctuation) => [punctuation, "@"] as const,
			),
		] as const) {
			const editor = createEditor();
			const requests: string[] = [];
			editor.setAutocompleteProvider({
				triggerCharacters: ["$", "-"],
				getSuggestions: async (lines, cursorLine, cursorCol) => {
					requests.push(lines[cursorLine].slice(0, cursorCol));
					return { items: [{ value: "result", label: "result" }], prefix: before + trigger };
				},
				applyCompletion,
			});
			editor.setText(before);
			editor.handleInput(trigger);
			t.mock.timers.tick(19);
			await flushAutocomplete();
			assert.deepEqual(requests, []);
			t.mock.timers.tick(1);
			await flushAutocomplete();
			assert.deepEqual(requests, [before + trigger]);

			editor.handleInput("r");
			t.mock.timers.tick(10);
			editor.handleInput("e");
			t.mock.timers.tick(19);
			await flushAutocomplete();
			assert.deepEqual(requests, [before + trigger]);
			t.mock.timers.tick(1);
			await flushAutocomplete();
			assert.deepEqual(requests, [before + trigger, `${before + trigger}re`]);
			assert.equal(editor.isShowingAutocomplete(), true);
		}
	});

	await it("does not auto-trigger after CJK letters or for unprefixed paths", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const editor = createEditor();
		let requests = 0;
		editor.setAutocompleteProvider({
			getSuggestions: async () => {
				requests++;
				return null;
			},
			applyCompletion,
		});
		for (const text of [
			"user@example.com",
			"张三@example.com",
			"查看@src",
			"あ@src",
			"カ@src",
			"한@src",
			"ㄅ@src",
			"𠮷@src",
			"か\u3099@src",
			"禰\u{e0100}@src",
			"々@src",
			"Ａ@src",
			"文档@备份",
			"prefix#123",
			"foo(@src",
			"问题#123",
			"查看，/path/",
			"查看，./文档/",
			"src/index.ts",
			"./文档/说明.md",
			"文档/说明.md",
			"查看src/index.ts",
		]) {
			editor.setText("");
			typeText(editor, text);
			t.mock.timers.tick(20);
			await flushAutocomplete();
			assert.equal(requests, 0, text);
		}
	});

	await it("requests path completion after CJK punctuation only on Tab", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const editor = createEditor();
		const requests: Array<{ text: string; force: boolean | undefined }> = [];
		editor.setAutocompleteProvider({
			getSuggestions: async (lines, cursorLine, cursorCol, options) => {
				requests.push({ text: (lines[cursorLine] ?? "").slice(0, cursorCol), force: options.force });
				return null;
			},
			applyCompletion,
		});
		const text = "查看，/path/";
		typeText(editor, text);
		t.mock.timers.tick(20);
		await flushAutocomplete();
		assert.deepEqual(requests, []);
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.deepEqual(requests, [{ text, force: true }]);
	});

	await it("completes Chinese path prefixes after whitespace or CJK punctuation with Tab", async (t) => {
		const baseDir = mkdtempSync(join(tmpdir(), "pi-editor-autocomplete-"));
		t.after(() => rmSync(baseDir, { recursive: true, force: true }));
		mkdirSync(join(baseDir, "文档"));
		writeFileSync(join(baseDir, "文档", "说明.md"), "text");
		const editor = createEditor();
		editor.setAutocompleteProvider(new CombinedAutocompleteProvider([], baseDir));
		for (const separator of [" ", "\t", "\u3000", "\u00a0", "，", "。"]) {
			editor.setText(`查看${separator}`);
			const before = editor.getText();
			editor.handleInput("文");
			editor.handleInput("\t");
			await flushAutocomplete();
			assert.equal(editor.getText(), `${before}文档/`);
			editor.handleInput("说");
			editor.handleInput("\t");
			await flushAutocomplete();
			assert.equal(editor.getText(), `${before}文档/说明.md`);
			assert.deepEqual(editor.getCursor(), { line: 0, col: editor.getText().length });
		}
	});

	await it("ends unquoted trigger and debounce contexts at whitespace or CJK punctuation", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		for (const separator of [" ", "\u3000", "，", "。"]) {
			for (const trigger of ["@", "#", "$"]) {
				const editor = createEditor();
				const requests: string[] = [];
				const prefix = `${trigger}src`;
				editor.setAutocompleteProvider({
					triggerCharacters: ["$"],
					getSuggestions: async (lines, cursorLine, cursorCol) => {
						const text = (lines[cursorLine] ?? "").slice(0, cursorCol);
						requests.push(text);
						return text === prefix ? { prefix, items: [{ value: `${prefix}/`, label: "src/" }] } : null;
					},
					applyCompletion,
				});
				editor.setText(`${trigger}sr`);
				editor.handleInput("c");
				t.mock.timers.tick(20);
				await flushAutocomplete();
				assert.equal(editor.isShowingAutocomplete(), true);
				editor.handleInput(separator);
				await flushAutocomplete();
				assert.deepEqual(requests, [prefix, prefix + separator]);
				assert.equal(editor.isShowingAutocomplete(), false);
				editor.handleInput("文");
				t.mock.timers.tick(20);
				await flushAutocomplete();
				assert.deepEqual(requests, [prefix, prefix + separator]);
			}
		}
	});

	await it("re-triggers CJK path completion after accepting directories and deleting", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const provider = new CombinedAutocompleteProvider([], process.cwd());
		for (const directory of ["文档", "我的 文档", "资料，归档"]) {
			const quoted = directory !== "文档";
			const initial = quoted ? `@"${directory.slice(0, 2)}` : "@文";
			const directoryValue = quoted ? `@"${directory}/"` : `@${directory}/`;
			const fileValue = quoted ? `@"${directory}/说明.md"` : `@${directory}/说明.md`;
			const filePrefix = quoted ? `@"${directory}/说` : `@${directory}/说`;
			const editor = createEditor();
			editor.setAutocompleteProvider({
				getSuggestions: async (lines, cursorLine, cursorCol) => {
					const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
					const prefix = before.slice(before.indexOf("@"));
					if (prefix === initial) {
						return { prefix, items: [{ value: directoryValue, label: `${directory}/` }] };
					}
					return prefix === filePrefix ? { prefix, items: [{ value: fileValue, label: "说明.md" }] } : null;
				},
				applyCompletion: (...args) => provider.applyCompletion(...args),
			});
			editor.setText(`查看：${initial}`);
			editor.handleInput("\t");
			await flushAutocomplete();
			assert.equal(editor.getText(), `查看：${directoryValue}`);
			assert.equal(editor.isShowingAutocomplete(), false);

			editor.handleInput("说");
			t.mock.timers.tick(20);
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), true);

			for (const deletion of ["\x7f", "\x1b[3~"]) {
				editor.handleInput("错");
				t.mock.timers.tick(20);
				await flushAutocomplete();
				assert.equal(editor.isShowingAutocomplete(), false);
				if (deletion === "\x1b[3~") {
					editor.handleInput("\x1b[D");
				}
				editor.handleInput(deletion);
				t.mock.timers.tick(20);
				await flushAutocomplete();
				assert.equal(editor.isShowingAutocomplete(), true);
			}

			editor.handleInput("\t");
			assert.equal(editor.getText(), `查看：${fileValue} `);
			assert.deepEqual(editor.getCursor(), { line: 0, col: editor.getText().length });
		}
	});

	// #12758: models copy a leading `@` into tool paths, so the editor keeps an item's trigger out of the text
	await it("removes an item's trigger and continues the completion inside an accepted directory", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const provider = new CombinedAutocompleteProvider([], process.cwd());
		for (const [initial, directory, file] of [
			["@sr", "src/", "main.ts"],
			["@ty", "@types/", "global.d.ts"],
		] as const) {
			const editor = createEditor();
			const requests: string[] = [];
			editor.setAutocompleteProvider({
				getSuggestions: async (lines, cursorLine, cursorCol) => {
					const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
					requests.push(before);
					const prefix = before.slice(before.indexOf("@"));
					if (prefix === initial) {
						return { prefix, items: [{ value: `@${directory}`, label: directory, trigger: "@" }] };
					}
					if (prefix === `@${directory}${file[0]}`) {
						return { prefix, items: [{ value: `@${directory}${file}`, label: file, trigger: "@" }] };
					}
					return null;
				},
				applyCompletion: (...args) => provider.applyCompletion(...args),
			});
			editor.setText(`see ${initial}`);
			editor.handleInput("\t");
			await flushAutocomplete();
			assert.equal(editor.getText(), `see ${directory}`);

			editor.handleInput(file.charAt(0));
			t.mock.timers.tick(20);
			await flushAutocomplete();
			assert.equal(requests.at(-1), `see @${directory}${file[0]}`, "the provider sees the trigger again");
			assert.equal(editor.isShowingAutocomplete(), true);
			editor.handleInput("\r");
			assert.equal(editor.getText(), `see ${directory}${file} `);

			// A backspace back into the accepted file continues the completion, as with the trigger in the text.
			editor.handleInput("\x7f");
			t.mock.timers.tick(20);
			await flushAutocomplete();
			assert.equal(requests.at(-1), `see @${directory}${file}`);
		}
	});

	// #12758: a provider replacing less than the whole token must not leave the editor's own `@` in the text
	await it("removes a trigger put back for the provider when the provider replaced only part of the token", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const provider = new CombinedAutocompleteProvider([], process.cwd());
		const editor = createEditor();
		editor.setAutocompleteProvider({
			getSuggestions: async (lines, cursorLine, cursorCol) => {
				const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
				if (before === "see @sr") {
					return { prefix: "@sr", items: [{ value: "@src/", label: "src/", trigger: "@" }] };
				}
				return before.endsWith("=ma") ? { prefix: "ma", items: [{ value: "main.ts", label: "main.ts" }] } : null;
			},
			applyCompletion: (...args) => provider.applyCompletion(...args),
		});
		editor.setText("see @sr");
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "see src/");
		typeText(editor, "=ma");
		t.mock.timers.tick(20);
		await flushAutocomplete();
		assert.equal(editor.isShowingAutocomplete(), true);
		editor.handleInput("\r");
		assert.equal(editor.getText(), "see src/=main.ts");
	});

	// #12758: a key typed before the refreshed list arrives must not apply the item with the old prefix
	await it("applies an item of a stale list to the token as it is now, or not at all", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const provider = new CombinedAutocompleteProvider([], process.cwd());
		const create = () => {
			const editor = createEditor();
			editor.setAutocompleteProvider({
				getSuggestions: async (lines, cursorLine, cursorCol) => {
					const prefix = (lines[cursorLine] ?? "").slice(4, cursorCol);
					if (prefix === "@sr") {
						return { prefix, items: [{ value: "@src/", label: "src/", trigger: "@" }] };
					}
					return prefix.startsWith("@src/m")
						? { prefix, items: [{ value: "@src/main.ts", label: "main.ts", trigger: "@" }] }
						: null;
				},
				applyCompletion: (...args) => provider.applyCompletion(...args),
			});
			return editor;
		};
		const openList = async (editor: Editor) => {
			editor.setText("see @sr");
			editor.handleInput("\t");
			await flushAutocomplete();
			editor.handleInput("m");
			t.mock.timers.tick(20);
			await flushAutocomplete();
			assert.equal(editor.isShowingAutocomplete(), true);
		};

		// A key typed, Enter before the refreshed list: the item replaces `@src/ma`, not `@src/m`.
		let editor = create();
		await openList(editor);
		editor.handleInput("a");
		editor.handleInput("\r");
		assert.equal(editor.getText(), "see src/main.ts ");

		// The cursor left the token: the list closes without a change and Enter does not submit.
		editor = create();
		const submitted: string[] = [];
		editor.onSubmit = (text) => submitted.push(text);
		await openList(editor);
		editor.handleInput("\x01");
		editor.handleInput("\r");
		assert.equal(editor.getText(), "see src/m");
		assert.deepEqual(submitted, []);
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	// #12758: every completion decision reads the text as the provider sees it
	await it("decides on triggers and Tab with a removed trigger back in place", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const provider = new CombinedAutocompleteProvider([], process.cwd());
		const editor = createEditor();
		const requests: Array<{ text: string; force: boolean | undefined }> = [];
		const checked: string[] = [];
		editor.setAutocompleteProvider({
			getSuggestions: async (lines, cursorLine, cursorCol, options) => {
				const text = (lines[cursorLine] ?? "").slice(0, cursorCol);
				requests.push({ text, force: options.force });
				if (text === "@pack") {
					return { prefix: text, items: [{ value: "@packages/", label: "packages/", trigger: "@" }] };
				}
				if (text === "@/tm") {
					return { prefix: text, items: [{ value: "@/tmp/", label: "tmp/", trigger: "@" }] };
				}
				return null;
			},
			applyCompletion: (...args) => provider.applyCompletion(...args),
			shouldTriggerFileCompletion: (lines, cursorLine, cursorCol) => {
				const text = (lines[cursorLine] ?? "").slice(0, cursorCol);
				checked.push(text);
				return text.startsWith("@");
			},
		});

		// Typing a trigger character inside an accepted directory opens completion as before.
		editor.setText("@pack");
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "packages/");
		editor.handleInput("@");
		t.mock.timers.tick(20);
		await flushAutocomplete();
		assert.deepEqual(requests.at(-1), { text: "@packages/@", force: false });

		// An accepted absolute directory at the start of the prompt is a path for Tab, not a slash command name.
		editor.setText("@/tm");
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "/tmp/");
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.deepEqual(checked.at(-1), "@/tmp/");
		assert.deepEqual(requests.at(-1), { text: "@/tmp/", force: true });
	});

	// #12758: text that only matches an earlier completion must not revive its removed trigger
	await it("forgets a removed trigger on submit, replaced text, history and undo", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const provider = new CombinedAutocompleteProvider([], process.cwd());
		const create = () => {
			const editor = createEditor();
			const requests: string[] = [];
			editor.setAutocompleteProvider({
				getSuggestions: async (lines, cursorLine, cursorCol) => {
					const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
					requests.push(before);
					return before === "@sr"
						? { prefix: "@sr", items: [{ value: "@src/", label: "src/", trigger: "@" }] }
						: null;
				},
				applyCompletion: (...args) => provider.applyCompletion(...args),
			});
			return { editor, requests };
		};
		const accept = async (editor: Editor) => {
			editor.setText("@sr");
			editor.handleInput("\t");
			await flushAutocomplete();
			assert.equal(editor.getText(), "src/");
		};
		const typeX = async (editor: Editor) => {
			editor.handleInput("x");
			t.mock.timers.tick(20);
			await flushAutocomplete();
		};

		for (const leave of [
			// Submit, then a new prompt starting with the same path.
			(editor: Editor) => {
				editor.handleInput("\r");
				typeText(editor, "src/");
			},
			// Text replaced from outside (Ctrl+G, a dialog restoring the draft).
			(editor: Editor) => editor.setText("src/"),
			// History: the same prompt recalled.
			(editor: Editor) => {
				editor.addToHistory("src/");
				editor.handleInput("\x1b[A");
			},
		]) {
			const { editor, requests } = create();
			await accept(editor);
			leave(editor);
			await typeX(editor);
			assert.deepEqual(requests, ["@sr"]);
		}

		// Undo back to the accepted directory: completion inside it stops, the text stays plain.
		const { editor, requests } = create();
		await accept(editor);
		editor.handleInput("a");
		t.mock.timers.tick(20);
		await flushAutocomplete();
		assert.deepEqual(requests, ["@sr", "@src/a"]);
		editor.handleInput("\x1f");
		assert.equal(editor.getText(), "src/");
		await typeX(editor);
		assert.deepEqual(requests, ["@sr", "@src/a"]);
	});

	await it("forgets a removed trigger once the text before its token changes", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const provider = new CombinedAutocompleteProvider([], process.cwd());
		const editor = createEditor();
		const requests: string[] = [];
		editor.setAutocompleteProvider({
			getSuggestions: async (lines, cursorLine, cursorCol) => {
				const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
				requests.push(before);
				return before === "see @sr"
					? { prefix: "@sr", items: [{ value: "@src/", label: "src/", trigger: "@" }] }
					: null;
			},
			applyCompletion: (...args) => provider.applyCompletion(...args),
		});
		editor.setText("see @sr");
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(editor.getText(), "see src/");

		editor.handleInput("\x01");
		editor.handleInput("I");
		editor.handleInput("\x05");
		editor.handleInput("m");
		t.mock.timers.tick(20);
		await flushAutocomplete();
		assert.deepEqual(requests, ["see @sr"]);
		assert.equal(editor.getText(), "Isee src/m");
	});

	await it("offers fresh cached suggestions without a live lookup", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const editor = createEditor();
		const live = t.mock.fn(async () => null);
		editor.setAutocompleteProvider({
			getCachedSuggestions: (prefix) => ({ ...twoSuggestions, prefix, fresh: true }),
			getSuggestions: live,
			applyCompletion,
		});
		editor.handleInput("@");
		editor.handleInput("a");
		assert.equal(editor.isShowingAutocomplete(), true);
		t.mock.timers.runAll();
		await flushAutocomplete();
		assert.equal(live.mock.callCount(), 0);
		editor.handleInput("\t");
		assert.equal(editor.getText(), "alpha");
	});

	await it("paints cached suggestions in the input frame and keeps selection when the live ranking agrees", async () => {
		const editor = createEditor();
		const live = Promise.withResolvers<undefined>();
		const suggestions = { ...twoSuggestions, prefix: "@" };
		editor.setAutocompleteProvider({
			getCachedSuggestions: () => suggestions,
			getSuggestions: async () => {
				live.resolve(undefined);
				return { ...suggestions, items: structuredClone(suggestions.items) };
			},
			applyCompletion,
		});
		editor.handleInput("@");
		assert.equal(editor.isShowingAutocomplete(), true);
		editor.handleInput("\x1b[B");
		await live.promise;
		await flushAutocomplete();
		editor.handleInput("\t");
		assert.equal(editor.getText(), "beta");
	});

	await it("reconciles a changed preview without reviving a cancelled request", async () => {
		const editor = createEditor();
		const started = Promise.withResolvers<undefined>();
		const first = Promise.withResolvers<typeof twoSuggestions>();
		const second = Promise.withResolvers<undefined>();
		editor.setAutocompleteProvider({
			getCachedSuggestions: (prefix) => ({ ...twoSuggestions, prefix }),
			getSuggestions: async ([prefix]) => {
				if (prefix === "@") {
					started.resolve(undefined);
					return first.promise;
				}
				second.resolve(undefined);
				return { items: [{ label: "added", value: "added" }], prefix: "@a" };
			},
			applyCompletion,
		});
		editor.handleInput("@");
		await started.promise;
		editor.handleInput("a");
		first.resolve({ ...twoSuggestions, prefix: "@" });
		await second.promise;
		await flushAutocomplete();
		editor.handleInput("\t");
		assert.equal(editor.getText(), "added");
	});

	await it("resets custom triggerCharacters when provider changes", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const editor = createEditor();
		let suggestionCalls = 0;

		editor.setAutocompleteProvider({
			triggerCharacters: ["$"],
			getSuggestions: async () => ({ items: [{ value: "$skill-name", label: "skill-name" }], prefix: "$" }),
			applyCompletion,
		});
		editor.setAutocompleteProvider({
			getSuggestions: async () => {
				suggestionCalls += 1;
				return { items: [{ value: "$skill-name", label: "skill-name" }], prefix: "$" };
			},
			applyCompletion,
		});

		editor.handleInput("$");
		editor.handleInput("s");
		t.mock.timers.tick(20);
		await flushAutocomplete();

		assert.equal(suggestionCalls, 0);
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	await it("aborts an active symbol lookup immediately when typing continues", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const editor = createEditor();
		const started = Promise.withResolvers<AbortSignal>();
		editor.setAutocompleteProvider({
			getSuggestions: async (_lines, _line, _col, { signal }) => {
				started.resolve(signal);
				return await new Promise((resolve) => {
					signal.addEventListener("abort", () => resolve(null), { once: true });
				});
			},
			applyCompletion,
		});

		typeText(editor, "@mai");
		t.mock.timers.tick(20);
		const signal = await started.promise;
		assert.equal(signal.aborted, false);
		editor.handleInput("n");
		assert.equal(signal.aborted, true);
		editor.setText("");
		await flushAutocomplete();
	});

	await it("closes the menu when a suggestion request fails and still serves later requests", async () => {
		const editor = createEditor();
		let calls = 0;
		editor.setAutocompleteProvider({
			// Calls 1 and 3 fail; call 2 returns two suggestions.
			getSuggestions: async () => {
				calls += 1;
				if (calls !== 2) {
					throw new Error("lookup failed");
				}
				return twoSuggestions;
			},
			applyCompletion,
		});

		editor.handleInput("\t");
		await flushAutocomplete();
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(calls, 2);
		assert.equal(editor.isShowingAutocomplete(), true);

		// Typing refreshes the open menu. A failed refresh closes it instead of leaving stale suggestions.
		editor.handleInput("a");
		await flushAutocomplete();
		assert.equal(calls, 3);
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	await it("runs the superseding request when the superseded one rejects with its abort reason", async () => {
		const editor = createEditor();
		let calls = 0;
		editor.setAutocompleteProvider({
			getSuggestions: async (_lines, _cursorLine, _cursorCol, { signal }) => {
				calls += 1;
				if (calls === 1) {
					// Like fetch(), the first lookup rejects with the abort reason once a newer request supersedes it.
					await new Promise((_resolve, reject) => {
						signal.addEventListener("abort", () => reject(new DOMException("lookup aborted", "AbortError")), {
							once: true,
						});
					});
				}
				return twoSuggestions;
			},
			applyCompletion,
		});

		editor.handleInput("\t");
		await flushAutocomplete();
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.equal(calls, 2);
		assert.equal(editor.isShowingAutocomplete(), true);
	});
});
