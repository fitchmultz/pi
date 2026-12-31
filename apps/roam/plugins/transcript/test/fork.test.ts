// Exercises browser session forks from a saved answer and from the current branch tip without changing the original.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation, ROOT_MAIN } from "@earendil-works/pi-roam/v1/sessions";
import { BROWSER_SKIP, DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { codingWorld } from "../../../test/coding-world.ts";
import { TranscriptAnswer } from "../../../test/plugins/transcript-answer/contract.ts";

await describe("session forks", { skip: BROWSER_SKIP }, async () => {
	for (const viewport of [DESKTOP, PHONE]) {
		await it(`forks at a committed answer and resumes the original branch (${viewport.width}px)`, async () => {
			const w = await codingWorld(viewport, "light", "owner", ["test/plugins/transcript-answer"]);
			try {
				const { browser, server } = w.page;
				const params = { session: w.deployFix };
				const entries = (conversation: ConversationKey) =>
					server.host.root(async (ctx) => {
						const feed = await ctx.get(AgentConversation, { ...params, conversation });
						assert.ok(feed.entries);
						return feed.entries({ limit: 20 }, ctx);
					}, context);
				await server.host.root(async (ctx) => {
					const writer = await ctx.get(TranscriptAnswer, params);
					await writer.input(
						{
							text: "Use the original schedule?",
							author: { kind: "plugin", plugin: ids.plugin("test.writer"), name: "Test writer" },
						},
						ctx,
					);
					await writer.answer({ text: "Keep this answer." }, ctx);
				}, context);
				const prefix = await entries(ROOT_MAIN);
				await server.host.root(async (ctx) => {
					const writer = await ctx.get(TranscriptAnswer, params);
					await writer.answer({ text: "Only in the original." }, ctx);
				}, context);
				const original = await entries(ROOT_MAIN);
				assert.ok(original.items.length > prefix.items.length);

				await w.page.open(w.at([w.pi, w.p3, w.deployFix]));
				const root = `[data-transcript="${ROOT_MAIN}"]`;
				await browser.wait(`document.querySelector('${root}')?.textContent.includes("Only in the original.")`);
				const forkHere = '[aria-label="Fork and switch everyone here"]';
				await browser.click("[data-updates-toggle]");
				await browser.wait(`document.querySelector('[data-transcript-user] ${forkHere}') !== null`);
				await browser.click(`article[data-transcript-answer] ${forkHere}`);
				const other = `[data-transcript]:not(${root})`;
				await browser.wait(`document.querySelector('${other}')?.textContent.includes("Keep this answer.")`);
				const branch = await browser.evaluate<ConversationKey>(
					`document.querySelector('${other}').dataset.transcript`,
				);
				assert.deepEqual(await entries(branch), prefix, "the new branch has exactly the original prefix");
				assert.deepEqual(await entries(ROOT_MAIN), original, "the original still has its entire transcript");

				await server.host.root(async (ctx) => {
					const writer = await ctx.get(TranscriptAnswer, params);
					await writer.answer({ text: "Only in the new branch.", conversation: branch }, ctx);
				}, context);
				await browser.wait(`document.querySelector('${other}')?.textContent.includes("Only in the new branch.")`);
				assert.deepEqual(await entries(ROOT_MAIN), original, "writing in the fork leaves the original unchanged");

				// The command menu can bring the original transcript back, not just preserve it in storage.
				await browser.click("[data-message]");
				if (viewport.phone) {
					await browser.click("[data-coding-rail-open]");
					await browser.settled("[data-coding-drawer]");
					await browser.click("[data-coding-drawer] [data-command-menu-button]");
				} else {
					await browser.click("[data-command-menu-button]");
				}
				await browser.click('[data-command-row="Switch branch for everyone…"]');
				await browser.click('[data-command-row="Original branch"]');
				await browser.wait(`document.querySelector('${root}')?.textContent.includes("Only in the original.")`);

				// The slash command forks the current tip, rather than submitting a message to the model.
				await browser.type("[data-message]", "/for");
				await browser.wait(
					`document.querySelector('[data-suggestion="fork"]')?.textContent.includes("Switch everyone to a fork of the latest saved point")`,
				);
				await browser.click('[data-suggestion="fork"]');
				await browser.click("[data-composer-send]");
				const latest = `${other}:not([data-transcript="${branch}"])`;
				await browser.wait(`document.querySelector('${latest}')?.textContent.includes("Only in the original.")`);
				const tip = await browser.evaluate<ConversationKey>(
					`document.querySelector('${latest}').dataset.transcript`,
				);
				assert.deepEqual(await entries(tip), original, "the slash command preserves the whole current transcript");
				assert.deepEqual(await entries(ROOT_MAIN), original, "neither command wrote into the source");
				assert.deepEqual(browser.errors, []);
				assert.deepEqual(server.errors, []);
			} finally {
				await w.close();
			}
		});
	}
});
