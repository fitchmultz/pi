import assert from "node:assert";
import { describe, it } from "node:test";
import { SettingsList, type SettingsListTheme } from "../src/components/settings-list.ts";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "../src/keybindings.ts";
import { visibleWidth } from "../src/utils.ts";

const testTheme: SettingsListTheme = {
	label: (text) => text,
	value: (text) => text,
	description: (text) => text,
	cursor: "> ",
	hint: (text) => text,
};

const items = [
	{
		id: "tui-mode",
		label: "TUI mode",
		currentValue: "regular",
		values: ["regular", "fullscreen"],
	},
];

describe("SettingsList", () => {
	it("includes spaces in an active search instead of changing the selected setting", () => {
		const changes: Array<{ id: string; value: string }> = [];
		const list = new SettingsList(
			items.map((item) => ({ ...item })),
			10,
			testTheme,
			(id, value) => changes.push({ id, value }),
			() => {},
			{ enableSearch: true },
		);

		for (const character of "TUI mode") list.handleInput(character);

		assert.deepStrictEqual(changes, []);
		assert.match(list.render(80)[0] ?? "", /TUI mode/);

		list.handleInput("\r");
		assert.deepStrictEqual(changes, [{ id: "tui-mode", value: "fullscreen" }]);
	});

	it("keeps the selection when a cursor key leaves the query unchanged", () => {
		const changes: Array<{ id: string; value: string }> = [];
		const list = new SettingsList(
			["Alpha mode", "Beta mode", "Other"].map((label) => ({
				id: label,
				label,
				currentValue: "off",
				values: ["off", "on"],
			})),
			10,
			testTheme,
			(id, value) => changes.push({ id, value }),
			() => {},
			{ enableSearch: true },
		);

		// Line 0 is the search input; the selected setting is the row with the cursor below it.
		const selectedRow = () =>
			list
				.render(80)
				.slice(1)
				.find((line) => line.startsWith("> "));

		for (const character of "mode") list.handleInput(character);
		list.handleInput("\x1b[B");
		const browsed = selectedRow();
		list.handleInput("\x1b[D"); // Left
		list.handleInput("\x1b[H"); // Home

		assert.notStrictEqual(browsed, undefined);
		assert.strictEqual(selectedRow(), browsed);
		list.handleInput("\r");
		assert.strictEqual(changes.length, 1);
		assert.ok(browsed?.includes(changes[0]!.id));
	});

	it("keeps Space as a change shortcut before a search query is entered", () => {
		const changes: Array<{ id: string; value: string }> = [];
		const list = new SettingsList(
			items.map((item) => ({ ...item })),
			10,
			testTheme,
			(id, value) => changes.push({ id, value }),
			() => {},
			{ enableSearch: true },
		);

		list.handleInput(" ");

		assert.deepStrictEqual(changes, [{ id: "tui-mode", value: "fullscreen" }]);
	});

	it("moves by one visible page with selection page keys (#7629)", () => {
		const list = new SettingsList(
			Array.from({ length: 12 }, (_, index) => ({
				id: `setting-${index}`,
				label: `Setting ${index}`,
				currentValue: String(index),
			})),
			5,
			testTheme,
			() => {},
			() => {},
		);

		list.handleInput("\x1b[6~");
		assert.match(list.render(80).join("\n"), /> Setting 5/);
		list.handleInput("\x1b[6~");
		list.handleInput("\x1b[6~");
		assert.match(list.render(80).join("\n"), /> Setting 11/);
		list.handleInput("\x1b[5~");
		assert.match(list.render(80).join("\n"), /> Setting 6/);
	});

	it("names the configured select keys in the hint", () => {
		const previousKeybindings = getKeybindings();
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": "ctrl+y", "tui.select.cancel": "ctrl+q" }),
		);
		try {
			const list = new SettingsList(
				items,
				10,
				testTheme,
				() => {},
				() => {},
			);

			assert.match(list.render(80).join("\n"), /ctrl\+y\/space to change · ctrl\+q to cancel/);
		} finally {
			setKeybindings(previousKeybindings);
		}
	});

	it("returns whether selectItem found the target and avoids re-activating on failed submenu navigateTo", () => {
		let firstOpens = 0;
		let secondOpens = 0;
		let closeFirst: ((value?: string, options?: { navigateTo?: string }) => void) | undefined;

		const list = new SettingsList(
			[
				{
					id: "first",
					label: "First",
					currentValue: "a",
					submenu: (_current, done) => {
						firstOpens++;
						closeFirst = done;
						return { render: () => ["first submenu"], invalidate: () => undefined };
					},
				},
				{
					id: "second",
					label: "Second",
					currentValue: "b",
					submenu: () => {
						secondOpens++;
						return { render: () => ["second submenu"], invalidate: () => undefined };
					},
				},
			],
			10,
			testTheme,
			() => {},
			() => {},
			{ enableSearch: true },
		);

		assert.strictEqual(list.selectItem("second"), true);
		assert.strictEqual(list.selectItem("missing"), false);

		// Filter down to only "first" so "second" is not in filteredItems.
		for (const ch of "First") list.handleInput(ch);
		assert.strictEqual(list.selectItem("second"), false);

		// Open "first" submenu, then close with navigateTo pointing to a missing/filtered id.
		list.handleInput("\r");
		assert.strictEqual(firstOpens, 1);
		closeFirst?.(undefined, { navigateTo: "missing" });
		assert.strictEqual(firstOpens, 1);
		assert.strictEqual(secondOpens, 0);
		assert.match(list.render(80).join("\n"), /> First/);

		// When target exists, navigateTo selects and opens it.
		for (let i = 0; i < 5; i++) list.handleInput("\x7f");
		list.handleInput("\r");
		assert.strictEqual(firstOpens, 2);
		closeFirst?.(undefined, { navigateTo: "second" });
		assert.strictEqual(secondOpens, 1);
		assert.deepStrictEqual(list.render(80), ["second submenu"]);
	});

	it("truncates empty-list message and description lines at narrow widths without overflowing", () => {
		for (const enableSearch of [false, true]) {
			const emptyList = new SettingsList(
				[],
				10,
				testTheme,
				() => {},
				() => {},
				{ enableSearch },
			);
			for (const width of [0, 1, 2, 3, 4, 5]) {
				for (const line of emptyList.render(width)) {
					assert.ok(
						visibleWidth(line) <= width,
						`empty SettingsList overflow at width=${width}: ${JSON.stringify(line)}`,
					);
				}
			}
		}

		const listWithDesc = new SettingsList(
			[
				{
					id: "desc-item",
					label: "Setting label",
					currentValue: "value",
					description: "Detailed description with 漢字 wide glyphs",
				},
			],
			10,
			testTheme,
			() => {},
			() => {},
		);
		for (const width of [0, 1, 2, 3, 4, 5]) {
			for (const line of listWithDesc.render(width)) {
				assert.ok(
					visibleWidth(line) <= width,
					`SettingsList description overflow at width=${width}: ${JSON.stringify(line)}`,
				);
			}
		}
	});
});
