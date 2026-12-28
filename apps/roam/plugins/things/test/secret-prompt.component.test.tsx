// A password or code lives only in the masked field, including while another device can dismiss the prompt.

import assert from "node:assert/strict";
import { it } from "node:test";
import { epochNow, epochPlus } from "@earendil-works/pi-roam/v1";
import { DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { SecretPromptQueue } from "../secret-prompt.tsx";

// The phone's wall clock is an hour ahead. Every server deadline below is already past on this device.
const serverNow = epochPlus(epochNow(), -3_600_000);
const view = {
	title: "Confirm sign-in",
	description: "Use the code from your phone.",
	serverNow,
	expiresAt: epochPlus(serverNow, 60_000),
};

function noDraft(value: string) {
	for (const text of [
		document.body.innerHTML,
		JSON.stringify(localStorage),
		JSON.stringify(sessionStorage),
		location.href,
	]) {
		assert.ok(!text.includes(value));
	}
}

async function field() {
	return waitFor(() => {
		const input = document.querySelector<HTMLInputElement>('[data-sheet-frame] input[type="password"]');
		assert.ok(input);
		assert.equal(input.autocomplete, "off");
		return input;
	});
}

for (const colorScheme of ["dark", "light"] as const) {
	await it(`fits a long prompt on a ${colorScheme} phone and clears it on Escape`, async () => {
		const page = await componentPage({ builtIns: ["things"], viewport: PHONE, colorScheme });
		const description = `Sign in to ${"a".repeat(120)}.example`;
		const replies: (string | undefined)[] = [];
		page.render(
			<SecretPromptQueue
				prompts={[{ ...view, description, prompt: "code", inputMode: "numeric" }]}
				respond={(_id, value) => {
					replies.push(value);
					return Promise.resolve();
				}}
			/>,
		);
		const input = await field();
		const drawer = input.closest<HTMLElement>('[data-sheet-frame="drawer"]');
		assert.ok(drawer);
		const words = await page.screen.findByText(description);
		const expiry = await page.screen.findByText(/^Expires /);
		assert.notEqual(getComputedStyle(expiry).color, getComputedStyle(words).color);
		assert.ok(words.scrollWidth <= words.clientWidth);
		assert.ok(drawer.scrollWidth <= drawer.clientWidth);
		assert.ok(input.getBoundingClientRect().height >= 24);
		assert.equal(input.enterKeyHint, "go");
		assert.ok(input.matches(":required"));
		const submit = await page.screen.findByRole("button", { name: "Submit" });
		assert.ok(submit.matches(':disabled, [aria-disabled="true"]'));
		await page.user.type(input, "923108");
		assert.ok(!submit.matches(':disabled, [aria-disabled="true"]'));
		await page.user.keyboard("{Escape}");
		await waitFor(() => assert.deepEqual(replies, [undefined]));
		assert.equal(input.value, "");
		assert.ok(!input.isConnected);
		noDraft("923108");
	});
}

await it("focuses the desktop password field and submits with Enter without a pointer", async () => {
	const page = await componentPage({ builtIns: ["things"], viewport: DESKTOP });
	const replies: (string | undefined)[] = [];
	page.render(
		<SecretPromptQueue
			prompts={[{ ...view, prompt: "desktop" }]}
			respond={(_id, value) => {
				replies.push(value);
				return Promise.resolve();
			}}
		/>,
	);
	const input = await field();
	await page.loaded();
	assert.ok(input.closest('[data-sheet-frame="modal"]'));
	assert.ok(document.activeElement === input);
	await page.user.keyboard("a1b2c3{Enter}");
	await waitFor(() => assert.deepEqual(replies, ["a1b2c3"]));
	assert.equal(input.value, "");
	noDraft("a1b2c3");
});

await it("keeps a failed password for retry and advances on success without declining or waiting for an inbox update", async () => {
	const page = await componentPage({ builtIns: ["things"], viewport: PHONE });
	const password = "d6!mQ#19";
	const replies: (string | undefined)[] = [];
	const first = Promise.withResolvers<undefined>();
	page.render(
		<SecretPromptQueue
			prompts={[
				{ ...view, prompt: "password" },
				{ ...view, prompt: "next", title: "Next account" },
			]}
			respond={(_id, value) => {
				replies.push(value);
				return replies.length === 1 ? first.promise : Promise.resolve();
			}}
		/>,
	);
	const input = await field();
	assert.equal(input.hasAttribute("inputmode"), false);
	await page.user.type(input, password);
	assert.equal(input.value, password);
	noDraft(password);
	await page.user.keyboard("{Enter}");
	await waitFor(() => assert.ok(input.disabled));
	assert.ok(document.querySelector('button[type="submit"]:is(:disabled, [aria-disabled="true"])'));
	assert.equal(input.value, password);
	first.reject(new Error(`Transport rejected ${password}`));
	await page.screen.findByRole("alert");
	assert.equal(input.value, password);
	noDraft(password);
	await page.user.click(await page.screen.findByRole("button", { name: "Submit" }));
	await page.screen.findByText("Next account");
	await page.loaded();
	assert.equal(input.value, "");
	assert.equal(input.isConnected, false);
	assert.equal((await field()).value, "");
	assert.deepEqual(replies, [password, password]);
	noDraft(password);
	page.render(null);
	await page.loaded();
	noDraft(password);
});

await it("uses a numeric keyboard only by request and drops an unsent code on replacement or decline", async () => {
	const page = await componentPage({ builtIns: ["things"], viewport: PHONE });
	const code = "824067";
	const replies: (string | undefined)[] = [];
	const show = (key: string) =>
		page.render(
			<SecretPromptQueue
				prompts={[{ ...view, prompt: key, inputMode: "numeric" }]}
				respond={(_id, value) => {
					replies.push(value);
					return Promise.resolve();
				}}
			/>,
		);
	show("first");
	const first = await field();
	assert.equal(first.inputMode, "numeric");
	await page.user.type(first, code);
	assert.equal(first.value, code);
	noDraft(code);
	show("second");
	await waitFor(() => assert.ok(!first.isConnected));
	assert.equal(first.value, "");
	const second = await field();
	assert.equal(second.value, "");
	assert.deepEqual(replies, []);
	await page.user.type(second, code);
	await page.user.click(await page.screen.findByRole("button", { name: "Decline" }));
	assert.equal(second.value, "");
	assert.deepEqual(replies, [undefined]);
	noDraft(code);
});

await it("closes and clears a stalled submission and stays dismissed when declining fails", async () => {
	const page = await componentPage({ builtIns: ["things"] });
	const answer = Promise.withResolvers<undefined>();
	const declined = Promise.withResolvers<undefined>();
	const stopped = Promise.withResolvers<undefined>();
	page.render(
		<SecretPromptQueue
			prompts={[{ ...view, prompt: "first" }]}
			respond={(_id, value, ctx) => {
				if (value !== undefined) {
					ctx.abortSignal?.addEventListener("abort", () => stopped.resolve(undefined), { once: true });
					return answer.promise;
				}
				declined.resolve(undefined);
				return Promise.reject(new Error("Decline unavailable"));
			}}
		/>,
	);
	const input = await field();
	await page.user.type(input, "103218");
	await page.user.keyboard("{Enter}");
	await waitFor(() => assert.ok(input.disabled));
	await page.user.click(await page.screen.findByRole("button", { name: "Close" }));
	await declined.promise;
	await stopped.promise;
	assert.equal(input.value, "");
	await waitFor(() => assert.ok(!input.isConnected));
	answer.resolve(undefined);
	await page.loaded();
	assert.equal(document.querySelector('input[type="password"]'), null);
	noDraft("103218");
});

await it("advances immediately, retries only the decline, and forgets IDs once they leave the inbox", async () => {
	const page = await componentPage({ builtIns: ["things"] });
	const first = { ...view, prompt: "first", title: "First account" };
	const next = { ...view, prompt: "next", title: "Next account" };
	const calls: string[] = [];
	const retry = Promise.withResolvers<undefined>();
	const show = (prompts: (typeof first)[] | undefined) =>
		page.render(
			<SecretPromptQueue
				prompts={prompts}
				respond={(id, value) => {
					assert.equal(value, undefined);
					calls.push(id);
					if (calls.length === 1) {
						return Promise.reject(new Error("Offline"));
					}
					retry.resolve(undefined);
					return Promise.resolve();
				}}
			/>,
		);
	show([first, next]);
	await page.screen.findByText(first.title);
	await page.user.click(await page.screen.findByRole("button", { name: "Decline" }));
	await page.screen.findByText(next.title);
	await retry.promise;
	assert.deepEqual(calls, ["first", "first"]);
	assert.equal(page.screen.queryByText(first.title), null);
	show(undefined);
	await waitFor(() => assert.equal(page.screen.queryByText(next.title), null));
	show([first, next]);
	await page.screen.findByText(next.title);
	show([next]);
	await page.loaded();
	show([first, next]);
	await page.screen.findByText(first.title);
});

await it("uses the remaining server time on a fast phone clock and advances without a server update", async () => {
	const page = await componentPage({ builtIns: ["things"] });
	const expired = { ...view, prompt: "expired", expiresAt: serverNow, title: "Already expired" };
	const next = { ...view, prompt: "next", title: "Next account" };
	const calls: string[] = [];
	const show = (expiresAt: typeof view.expiresAt) =>
		page.render(
			<SecretPromptQueue
				prompts={[expired, { ...view, prompt: "current", expiresAt }, next]}
				respond={(id) => {
					calls.push(id);
					return Promise.resolve();
				}}
			/>,
		);
	show(view.expiresAt);
	await page.screen.findByText(view.title);
	const input = await field();
	await page.user.type(input, "657291");
	assert.equal(input.value, "657291");
	show(epochPlus(serverNow, 150));
	await page.screen.findByText(next.title);
	assert.equal(input.isConnected, false);
	assert.equal(input.value, "");
	assert.equal((await field()).value, "");
	assert.deepEqual(calls, []);
	noDraft("657291");
});
