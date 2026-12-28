// A password or code lives only in the masked field, including while another device can dismiss the prompt.

import assert from "node:assert/strict";
import { it } from "node:test";
import { epochNow, epochPlus, PI_WORKSPACE } from "@earendil-works/pi-roam/v1";
import { DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { SecretPromptQueue } from "../secret-prompt.tsx";

// The phone's wall clock is an hour ahead. Every server deadline below is already past on this device.
const serverNow = epochPlus(epochNow(), -3_600_000);
const view = {
	title: "Confirm sign-in",
	description: "Use the code from your phone.",
	sessionName: "Publish release",
	workspace: PI_WORKSPACE,
	workspaceName: "Website",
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
				prompts={[{ ...view, workspace: page.team, description, prompt: "code", inputMode: "numeric" }]}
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
		await page.screen.findByText("Receiving session: Publish release");
		const workspace = await page.screen.findByText(/^Workspace: Website/);
		assert.ok(workspace.textContent.includes(page.team));
		assert.ok(workspace.scrollWidth <= workspace.clientWidth);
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

await it("keeps one sheet through the queue and returns focus after keyboard submission", async () => {
	const page = await componentPage({ builtIns: ["things"], viewport: DESKTOP });
	const replies: (string | undefined)[] = [];
	const prompts = [
		{ ...view, prompt: "one" },
		{ ...view, prompt: "two" },
		{ ...view, prompt: "three" },
	];
	const show = (waiting: typeof prompts) =>
		page.render(
			<>
				<button type="button">Continue</button>
				<SecretPromptQueue
					prompts={waiting}
					respond={(_id, value) => {
						replies.push(value);
						return Promise.resolve();
					}}
				/>
			</>,
		);
	show([]);
	const button = await page.screen.findByRole("button", { name: "Continue" });
	await page.user.click(button);
	assert.ok(document.activeElement === button);
	show(prompts);
	const input = await field();
	await page.loaded();
	assert.ok(button.isConnected);
	const modal = input.closest('[data-sheet-frame="modal"]');
	assert.ok(modal);
	assert.ok(document.activeElement === input);
	await page.screen.findByText("1 of 3");
	await page.user.keyboard("a1b2c3{Enter}");
	await page.screen.findByText("1 of 2");
	assert.equal(input.value, "");
	const next = await field();
	assert.ok(document.activeElement === next);
	assert.ok(modal.contains(next));
	await page.user.keyboard("second{Control>}{Enter}{/Control}");
	await waitFor(() => assert.ok(!next.isConnected));
	assert.ok(page.screen.queryByText("1 of 2") === null);
	await page.user.keyboard("third{Meta>}{Enter}{/Meta}");
	await waitFor(() => assert.ok(document.activeElement === button));
	assert.deepEqual(replies, ["a1b2c3", "second", "third"]);
	noDraft("a1b2c3");
});

await it("retries a refused sheet without declining an unseen prompt", async () => {
	const page = await componentPage({
		builtIns: ["things"],
		viewport: DESKTOP,
		expectErrors: "History refused the first sheet",
	});
	const replies: string[] = [];
	const push = history.pushState.bind(history);
	let refused = false;
	history.pushState = () => {
		history.pushState = push;
		refused = true;
		throw new DOMException("History refused the first sheet", "SecurityError");
	};
	page.render(
		<SecretPromptQueue
			prompts={[
				{ ...view, prompt: "first" },
				{ ...view, prompt: "second", title: "Second account" },
			]}
			respond={async (id) => {
				replies.push(id);
			}}
		/>,
	);
	await waitFor(() => assert.ok(refused));
	await waitFor(() => assert.ok(page.screen.queryByText(view.title)), { timeout: 3000 });
	assert.deepEqual(replies, []);
	history.back();
	await page.screen.findByText("Second account");
	await waitFor(() => assert.deepEqual(replies, ["first"]));
});

await it("Back clears a revealed answer, declines once, and masks the next prompt", async () => {
	const page = await componentPage({ builtIns: ["things"], viewport: PHONE });
	const replies: string[] = [];
	page.render(
		<SecretPromptQueue
			prompts={[
				{ ...view, prompt: "first" },
				{ ...view, prompt: "second", sessionName: "Other session", workspaceName: "Other workspace" },
			]}
			respond={(id, value) => {
				assert.equal(value, undefined);
				replies.push(id);
				return Promise.resolve();
			}}
		/>,
	);
	const input = await field();
	assert.equal(input.maxLength, -1);
	await page.user.type(input, "753951");
	await page.user.click(await page.screen.findByRole("button", { name: "Show answer" }));
	assert.equal(input.type, "text");
	assert.equal(input.value, "753951");
	noDraft("753951");
	await page.user.click(await page.screen.findByRole("button", { name: "Hide answer" }));
	assert.equal(input.type, "password");
	await page.user.click(await page.screen.findByRole("button", { name: "Show answer" }));
	history.back();
	await page.screen.findByText("Receiving session: Other session");
	await page.screen.findByText("Workspace: Other workspace");
	assert.equal(input.value, "");
	assert.equal((await field()).value, "");
	history.back();
	await waitFor(() => assert.deepEqual(replies, ["first", "second"]));
	assert.ok(document.querySelector("[data-sheet-frame]") === null);
	noDraft("753951");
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
	await waitFor(() => assert.ok(input.readOnly));
	assert.ok(document.activeElement === input);
	assert.ok(document.querySelector('button[type="submit"]:is(:disabled, [aria-disabled="true"])'));
	assert.equal(input.value, password);
	first.reject(new Error(`Transport rejected ${password}`));
	await page.screen.findByRole("alert");
	assert.ok(document.activeElement === input);
	assert.ok(!input.readOnly);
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
	await waitFor(() => assert.ok(input.readOnly));
	await page.user.click(await page.screen.findByRole("button", { name: "Close" }));
	await declined.promise;
	await stopped.promise;
	assert.equal(input.value, "");
	await waitFor(() => assert.ok(!input.isConnected));
	answer.resolve(undefined);
	await page.loaded();
	assert.ok(document.querySelector('input[type="password"]') === null);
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
	assert.ok(page.screen.queryByText(first.title) === null);
	show(undefined);
	await waitFor(() => assert.ok(page.screen.queryByText(next.title) === null));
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
	const timer = await page.screen.findByRole("timer");
	const normal = getComputedStyle(timer).color;
	const initial = timer.textContent;
	assert.match(initial, /^Expires in \d+s$/);
	const input = await field();
	await page.user.type(input, "657291");
	await waitFor(() => assert.notEqual(timer.textContent, initial), { timeout: 2500 });
	show(epochPlus(serverNow, 5000));
	await waitFor(() => assert.notEqual(getComputedStyle(timer).color, normal));
	assert.equal(input.value, "657291");
	show(epochPlus(serverNow, 150));
	await page.screen.findByText(next.title);
	assert.equal(input.isConnected, false);
	assert.equal(input.value, "");
	assert.equal((await field()).value, "");
	assert.deepEqual(calls, []);
	noDraft("657291");
});
