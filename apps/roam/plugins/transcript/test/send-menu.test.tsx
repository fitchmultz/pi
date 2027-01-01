import assert from "node:assert/strict";
import { it } from "node:test";
import { sessionOf } from "@earendil-works/pi-roam/v1";
import {
	mentionsOwnAgent,
	type SendPart,
	type SendTo,
	SessionWorkspace,
	type WhenBusy,
} from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { Composer } from "@earendil-works/pi-roam/v1/web/transcript";
import { getAllByRole, getByText, waitFor } from "@testing-library/dom";
import { onPlatform } from "../../../test/platform.ts";
import { present, worldPage } from "../../../test/world-page.tsx";

type Delivery = { readonly to: SendTo; readonly whenBusy: WhenBusy };

const cases: readonly {
	readonly title: string;
	readonly chatOn: boolean;
	readonly idle?: boolean;
	readonly mention?: "pick" | "type" | "dismiss";
	readonly alternate?: Delivery;
	readonly phone?: boolean;
	readonly items: readonly (readonly [label: string, shortcut: string])[];
	readonly send: readonly (readonly [label: string, delivery: Delivery, keys?: string])[];
}[] = [
	{
		title: "chat mode while Pi works",
		chatOn: true,
		items: [
			["Send to people", "Enter"],
			["Steer Pi", "Ctrl+Enter"],
			["Queue for Pi", "Alt+Enter"],
		],
		send: [
			["Send to people", { to: "people", whenBusy: "steer" }],
			["Steer Pi", { to: "agent", whenBusy: "steer" }],
			["Queue for Pi", { to: "agent", whenBusy: "followUp" }, "{ArrowDown}{ArrowDown}{ArrowDown}{Enter}"],
		],
	},
	{
		title: "chat mode while Pi is idle",
		chatOn: true,
		idle: true,
		items: [
			["Send to people", "Enter"],
			["Send to Pi", "Ctrl+Enter"],
			["Queue for Pi", "Alt+Enter"],
		],
		send: [["Send to Pi", { to: "agent", whenBusy: "steer" }]],
	},
	{
		title: "chat mode with @Pi selected",
		chatOn: true,
		mention: "pick",
		items: [
			["Steer", "Enter"],
			["Queue", "Alt+Enter"],
		],
		send: [["Steer", { to: "agent", whenBusy: "steer" }]],
	},
	{
		title: "direct mode with @Pi selected",
		chatOn: false,
		mention: "pick",
		items: [
			["Steer", "Enter"],
			["Queue", "Alt+Enter"],
		],
		send: [["Steer", { to: "agent", whenBusy: "steer" }]],
		alternate: { to: "agent", whenBusy: "steer" },
	},
	{
		title: "chat mode with a typed @pi suggestion still open",
		chatOn: true,
		mention: "type",
		items: [
			["Steer", "Enter"],
			["Queue", "Alt+Enter"],
		],
		send: [["Steer", { to: "agent", whenBusy: "steer" }]],
	},
	{
		title: "chat mode with the typed @pi suggestion dismissed",
		chatOn: true,
		mention: "dismiss",
		items: [
			["Send to people", "Enter"],
			["Steer Pi", "Ctrl+Enter"],
			["Queue for Pi", "Alt+Enter"],
		],
		send: [["Send to people", { to: "people", whenBusy: "steer" }]],
	},
	{
		title: "direct mode",
		chatOn: false,
		items: [
			["Steer", "Enter"],
			["Queue", "Alt+Enter"],
			["Send to people", "Ctrl+Enter"],
		],
		send: [["Send to people", { to: "people", whenBusy: "steer" }]],
	},
	{
		title: "chat mode on a 320px phone",
		chatOn: true,
		phone: true,
		items: [
			["Send to people", ""],
			["Steer Pi", ""],
			["Queue for Pi", ""],
		],
		send: [],
	},
];

onPlatform("Win32");

for (const test of cases) {
	await it(`Send menu: ${test.title}`, async () => {
		const viewport = test.phone === true ? { ...PHONE, width: 320 } : DESKTOP;
		const { page, workspace } = await worldPage(
			{ viewport, builtIns: ["things", "preferences", "transcript", "mentions", "providers"], facets: [] },
			async (world) => ({ workspace: await world.place("Deploy fix", world.team, SessionWorkspace) }),
		);
		const session = sessionOf(workspace);
		const sent: { readonly parts: readonly SendPart[]; readonly delivery: Delivery }[] = [];
		page.render(
			<Composer
				chat={{ on: test.chatOn, toggle: () => {} }}
				check={async (mentions) => mentions.map(() => "readable")}
				draft="send-menu"
				send={async (parts, { to, whenBusy }) => {
					sent.push({ parts, delivery: { to, whenBusy } });
					return null;
				}}
				stop={test.idle === true ? undefined : async () => {}}
				where={{ workspace, session }}
			/>,
		);

		const write = async () => {
			await page.user.click(await present("[data-message]"));
			await page.user.keyboard(test.mention === undefined ? "status check" : "status check @pi");
			if (test.mention !== undefined) {
				const suggestion = await present("[data-suggestions] [data-suggestion]");
				if (test.mention === "pick") {
					await page.user.click(suggestion);
				} else if (test.mention === "dismiss") {
					await page.user.keyboard("{Escape}");
				}
			}
		};
		const openMenu = async () => {
			await write();
			const button = await present("[data-composer-send]:enabled");
			const { mouse } = page.user;
			await mouse.move(button);
			await mouse.down("right");
			await mouse.up();
			return present("[data-composer-send-menu][data-open]");
		};

		const assertDelivery = (index: number, delivery: Delivery) =>
			waitFor(() => {
				const message = sent.at(index);
				assert.ok(message !== undefined);
				assert.deepEqual(message.delivery, delivery);
				assert.equal(mentionsOwnAgent(message.parts, session), test.mention === "pick" || test.mention === "type");
			});
		if (test.alternate !== undefined) {
			await write();
			await page.user.keyboard("{Control>}{Enter}{/Control}");
			await assertDelivery(0, test.alternate);
		}

		let menu = await openMenu();
		const items = getAllByRole(menu, "menuitem");
		assert.deepEqual(
			items.map((item) => {
				const keys = item.querySelector("kbd")?.textContent ?? "";
				return [item.textContent.slice(0, item.textContent.length - keys.length).trim(), keys];
			}),
			test.items,
		);

		if (test.phone === true) {
			const { left, top, right, bottom } = menu.getBoundingClientRect();
			assert.ok(left >= 0 && top >= 0 && right <= window.innerWidth && bottom <= window.innerHeight);
			for (const element of [menu, ...items]) {
				assert.ok(element.scrollWidth <= element.clientWidth, `${element.textContent} overflows`);
			}
		}

		for (const [index, [label, delivery, keys]] of test.send.entries()) {
			if (index > 0) {
				menu = await openMenu();
			}
			if (keys === undefined) {
				await page.user.click(getByText(menu, label));
			} else {
				await waitFor(() => assert.ok(menu.contains(document.activeElement)));
				await page.user.keyboard(keys);
			}
			await assertDelivery(index + (test.alternate === undefined ? 0 : 1), delivery);
		}
	});
}
