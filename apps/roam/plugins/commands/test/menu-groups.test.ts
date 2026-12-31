// Checks how the command palette separates session actions from other commands when no search is entered.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Scope } from "@earendil-works/pi-roam/v1/web/kit";
import { commandGroup } from "../menu-groups.ts";

function scope(kind: Scope["kind"], parent: Scope | undefined, ...commands: string[]): Scope {
	return {
		kind,
		parent,
		name: kind,
		keeps: false,
		defaults: [],
		handlers: new Map(commands.map((command) => [command, [{ run: () => {} }]])),
	};
}

await describe("empty command palette groups", async () => {
	const page = scope("page", undefined, "pi.sessions.switch");
	const main = scope("main", page);

	await it("groups frame and model actions apart from workspace commands in the same scope", () => {
		const frame = scope(
			"view",
			main,
			"pi.sessions.switch",
			"pi.coding.restore-project",
			"pi.sessions.rename",
			"pi.sessions.archive",
			"pi.things.share",
		);
		const pane = scope("part", frame, "pi.providers.change-model");
		const groups = Object.groupBy(
			[
				{ command: "pi.coding.restore-project", scope: frame },
				{ command: "pi.sessions.rename", scope: frame },
				{ command: "pi.sessions.archive", scope: frame },
				{ command: "pi.providers.change-model", scope: pane },
				{ command: "pi.things.share", scope: frame },
			],
			commandGroup,
		);
		assert.deepEqual(
			groups.session?.map(({ command }) => command),
			["pi.sessions.rename", "pi.sessions.archive", "pi.providers.change-model", "pi.things.share"],
		);
		assert.deepEqual(
			groups.commands?.map(({ command }) => command),
			["pi.coding.restore-project"],
		);
	});

	await it("recognizes a standalone session view without treating its hosted document as the session", () => {
		const session = scope("view", main, "pi.sessions.switch", "pi.things.share");
		const document = scope("view", session, "pi.things.share");
		assert.equal(commandGroup({ command: "pi.sessions.switch", scope: session }), "session");
		assert.equal(commandGroup({ command: "pi.things.share", scope: session }), "session");
		assert.equal(commandGroup({ command: "pi.things.share", scope: document }), "commands");
	});

	await it("does not use the global Switch session fallback to label the start composer's Change model", () => {
		const start = scope("view", main, "pi.providers.change-model");
		assert.equal(commandGroup({ command: "pi.providers.change-model", scope: start }), "commands");
		assert.equal(commandGroup({ command: "pi.sessions.switch", scope: page }), "commands");
	});
});
