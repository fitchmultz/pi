// The real coding app puts its command menu and the session's composer in the same command scope. Hold the
// choice on the page's link while sending; the provider's own answer identifies who got the first request.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import {
	BROWSER_SKIP,
	type Browser,
	DESKTOP,
	ids,
	owner,
	PHONE,
	ROOT_CONVERSATION,
	testModelProvider,
} from "@earendil-works/pi-roam/v1/testing";
import { codingWorld } from "../../../test/coding-world.ts";
import { gatedFrames, gateFrames, recordFrames, releaseFrames } from "../../../test/page-tools.ts";
import { pasteFiles, plainFile, uploadsIn } from "../../../test/page-uploads.ts";
import { asAgents } from "../../../test/sessions-server.ts";

type PendingRecord = {
	readonly expectedModel?: {
		readonly provider?: unknown;
		readonly model?: unknown;
		readonly thinking?: unknown;
	} | null;
	readonly attachments?: readonly { readonly label?: unknown }[];
} | null;

/** The first pending recovery record stored in the page's local storage. */
function storedPending(browser: Browser): Promise<PendingRecord> {
	return browser.evaluate<PendingRecord>(`(() => {
		for (let index = 0; index < localStorage.length; index++) {
			const raw = localStorage.getItem(localStorage.key(index));
			if (raw === null) continue;
			try {
				const stored = JSON.parse(raw)?.value?.pending;
				if (Array.isArray(stored) && stored.length > 0) return stored[0] ?? null;
			} catch {}
		}
		return null;
	})()`);
}

await describe("a send right after a pick", { skip: BROWSER_SKIP }, async () => {
	for (const viewport of [DESKTOP, PHONE]) {
		const by = viewport.phone ? "composer" : "command menu";
		await it(`keeps the provider chosen in the ${by} and the thinking level picked before it landed`, async () => {
			const w = await codingWorld(viewport);
			const { page, loose } = w;
			const { browser } = page;
			try {
				const args = { workspace: w.pi, by: await owner(page.server, context) };
				const first = await testModelProvider(
					page.server,
					{ ...args, name: "First", script: ["Original"] },
					context,
				);
				const next = await testModelProvider(
					page.server,
					{ ...args, name: "Second", script: ["Selected"] },
					context,
				);
				const model = { provider: first, model: ids.model("faux-1"), thinking: "medium" } as const;
				await asAgents(
					page.server.host,
					loose,
					(agent, ctx) => {
						assert.ok(agent.setModel);
						return agent.setModel({ conversation: ROOT_CONVERSATION, model }, ctx);
					},
					context,
				);
				await recordFrames(page);
				await page.open(w.at([w.pi, loose]));
				const trigger = "[data-composer-footer] [data-providers-model-trigger]";
				await browser.wait(`document.querySelector("${trigger}")?.textContent.includes("faux-1")`);
				await gateFrames(page, '"faux-thinking"');
				if (viewport.phone) {
					await browser.click(trigger);
					await browser.click(`[data-providers-group="${next}"] [data-providers-model="faux-thinking"]`);
				} else {
					await browser.click("[data-message]");
					const modifiers = (await browser.evaluate<boolean>("/Mac/.test(navigator.platform)")) ? 4 : 2;
					for (const type of ["keyDown", "keyUp"]) {
						await browser.call("Input.dispatchKeyEvent", {
							type,
							key: "k",
							code: "KeyK",
							windowsVirtualKeyCode: 75,
							modifiers,
						});
					}
					await browser.click('[data-command-row="Change model…"]');
					await browser.type("[data-command-menu] input", "Second");
					await browser.click('[data-command-row="faux-thinking"]');
				}
				await gatedFrames(page);
				await browser.click("[data-composer-footer] [data-providers-thinking]");
				await browser.click('[data-providers-levels] [data-providers-level="high"]');
				await browser.wait(
					`document.querySelector("[data-composer-footer] [data-providers-thinking]")?.textContent.includes("high")`,
				);
				await browser.type("[data-message]", "Check the selection");
				if (viewport.phone) {
					await browser.click("[data-composer-send]");
				} else {
					await browser.enter();
				}
				await browser.wait(`document.querySelector("[data-message]")?.textContent.trim() === ""`);
				// Neither the second setting nor the input can overtake a slow validation of the first choice.
				const racing = await browser.evaluate<boolean>(
					`window.gate.held.some(([, , bytes]) => /"high"|Check the selection/.test(new TextDecoder().decode(new Uint8Array(bytes))))`,
				);
				const pending = await storedPending(browser);
				const expected = pending?.expectedModel ?? null;
				assert.ok(expected !== null, "the send is kept pending right away with its expected model");
				assert.equal(expected.provider, next, "its expected provider is stored before the pick lands");
				assert.equal(expected.model, "faux-thinking", "its expected model is stored before the pick lands");
				assert.equal(expected.thinking, "high", "its expected thinking level is stored before the pick lands");
				await releaseFrames(page);
				const answer = '[data-transcript-answer="final"] p';
				await browser.wait(`document.querySelector('${answer}') !== null`);
				assert.equal(await browser.text(answer), "Selected");
				assert.deepEqual(await asAgents(page.server.host, loose, async (agent) => agent.model.value, context), {
					provider: next,
					model: "faux-thinking",
					thinking: "high",
				});
				assert.equal(racing, false, "the second pick or the input left before the provider was accepted");
				assert.deepEqual(browser.errors, []);
			} finally {
				await w.close();
			}
		});
	}

	await it("keeps a send's expected model while its upload waits and across a page load", async () => {
		const w = await codingWorld(DESKTOP);
		const { page, loose } = w;
		const { browser } = page;
		try {
			const args = { workspace: w.pi, by: await owner(page.server, context) };
			const first = await testModelProvider(page.server, { ...args, name: "First", script: ["Original"] }, context);
			const next = await testModelProvider(page.server, { ...args, name: "Second", script: ["Selected"] }, context);
			const model = { provider: first, model: ids.model("faux-1"), thinking: "medium" } as const;
			await asAgents(
				page.server.host,
				loose,
				(agent, ctx) => {
					assert.ok(agent.setModel);
					return agent.setModel({ conversation: ROOT_CONVERSATION, model }, ctx);
				},
				context,
			);
			await recordFrames(page);
			await page.open(w.at([w.pi, loose]));
			const trigger = "[data-composer-footer] [data-providers-model-trigger]";
			await browser.wait(`document.querySelector("${trigger}")?.textContent.includes("faux-1")`);
			await uploadsIn(browser, "hold");
			await gateFrames(page, '"faux-thinking"');
			await browser.click("[data-message]");
			const modifiers = (await browser.evaluate<boolean>("/Mac/.test(navigator.platform)")) ? 4 : 2;
			for (const type of ["keyDown", "keyUp"]) {
				await browser.call("Input.dispatchKeyEvent", {
					type,
					key: "k",
					code: "KeyK",
					windowsVirtualKeyCode: 75,
					modifiers,
				});
			}
			await browser.click('[data-command-row="Change model…"]');
			await browser.type("[data-command-menu] input", "Second");
			await browser.click('[data-command-row="faux-thinking"]');
			await gatedFrames(page);
			await browser.click("[data-composer-footer] [data-providers-thinking]");
			await browser.click('[data-providers-levels] [data-providers-level="high"]');
			await browser.wait(
				`document.querySelector("[data-composer-footer] [data-providers-thinking]")?.textContent.includes("high")`,
			);
			await browser.type("[data-message]", "Check the upload");
			await pasteFiles(browser, "[data-message]", [plainFile("notes.txt", "0123456789")]);
			await browser.wait(
				`document.querySelector('[data-message] [data-chip-kind="upload"][data-upload="uploading"]') !== null`,
			);
			await browser.click("[data-composer-send]");
			await browser.wait(`document.querySelector("[data-upload-waiting]") !== null`);
			const waiting = await storedPending(browser);
			const expected = waiting?.expectedModel ?? null;
			assert.ok(expected !== null, "the waiting send keeps its expected model in the pending record");
			assert.equal(expected.provider, next, "its provider");
			assert.equal(expected.model, "faux-thinking", "its model");
			assert.equal(expected.thinking, "high", "its thinking level");
			assert.deepEqual(
				waiting?.attachments?.map(({ label }) => label),
				["notes.txt"],
				"its upload is named while it waits",
			);
			await page.open(w.at([w.pi, loose]));
			await browser.wait(`document.querySelector("[data-composer] [data-message]") !== null`);
			await browser.wait(`document.querySelector("[data-composer-unsent]") !== null`);
			const reloaded = await storedPending(browser);
			const kept = reloaded?.expectedModel ?? null;
			assert.ok(kept !== null, "the reloaded pending send still carries its expected model");
			assert.equal(kept.provider, next, "the provider survives the page load");
			assert.equal(kept.model, "faux-thinking", "the model survives the page load");
			assert.equal(kept.thinking, "high", "the thinking level survives the page load");
			assert.deepEqual(
				reloaded?.attachments?.map(({ label }) => label),
				["notes.txt"],
				"the interrupted upload stays named",
			);
			assert.deepEqual(browser.errors, []);
		} finally {
			await w.close();
		}
	});
});
