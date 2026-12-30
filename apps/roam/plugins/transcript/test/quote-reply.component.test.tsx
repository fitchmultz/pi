// Reply to a transcript selection in Chromium, through the real transcript and session composer.
// roam-test: plugins test/plugins/transcript-probe test/plugins/answer-paths

import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { ids, PHONE, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import type { ComponentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { CommandScope } from "@earendil-works/pi-roam/v1/web";
import {
	Composer,
	type ComposerHandle,
	SessionComposer,
	Transcript,
	useSessionComposerRef,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { useRef } from "react";
import { menuRows } from "../../../test/command-menu.ts";
import { asAgent } from "../../../test/component-world.node.ts";
import { KnownPath } from "../../../test/plugins/answer-paths/contract.ts";
import paths from "../../../test/plugins/answer-paths/web.tsx";
import { ProbeProvider } from "../../../test/plugins/transcript-probe/contract.ts";
import { gone, present } from "../../../test/world-page.tsx";
import { SelectionReply } from "../selection-reply.tsx";
import { transcriptPage } from "./transcript-page.tsx";

const ANSWER = "[data-transcript-answer] p";
const COMPOSER = "[data-message]";
const FLOATING = "[data-transcript-selection-reply]";
const PREVIEW = "[data-composer-reply]";
const LIST = "[data-transcript-scroller]";
const FIRST = "First paragraph for review.";
const SECOND = "Second paragraph for review.";

async function opened(
	options: {
		readonly phone?: boolean;
		readonly history?: boolean;
		readonly composer?: false;
		readonly paths?: boolean;
		readonly commands?: boolean;
	} = {},
) {
	const world = await transcriptPage(
		{
			name: "Quote reply",
			as: "participant",
			...(options.phone === true ? { viewport: PHONE } : {}),
			...(options.paths === true ? { facets: [{ name: "answer-paths", facet: paths }] } : {}),
			...(options.commands === true ? { builtIns: ["commands"] } : {}),
		},
		async (tree, session) => {
			await tree.role(session, "participant");
			const provider = await tree.thing(ProbeProvider, "Probe models", session);
			await asAgent(session, "setModel", {
				model: { provider: ids.thing(provider, ModelProvider), model: ids.model("m1"), thinking: "off" },
			});
			return {};
		},
	);
	const probe = await world.probe();
	if (options.history === true) {
		await probe.seed({ count: 20 }, context);
	}
	await probe.stream({ text: `${FIRST}\n\n${SECOND}`, deltas: 1 }, context);
	if (options.composer === false) {
		history.replaceState(history.state, "", `${location.href}&composer=0`);
	}
	world.show();
	await world.page.loaded();
	// Elanor places the last two words in a span, so the paragraph's text can span several nodes.
	const first = await world.page.screen.findByText(
		(_, node) => node?.matches(ANSWER) === true && node.textContent === FIRST,
	);
	const second = await world.page.screen.findByText(
		(_, node) => node?.matches(ANSWER) === true && node.textContent === SECOND,
	);
	const composer = options.composer === false ? undefined : await present(COMPOSER);
	return { ...world, first, second, composer };
}

async function withComposer(options?: Omit<NonNullable<Parameters<typeof opened>[0]>, "composer">) {
	const world = await opened(options);
	assert.ok(world.composer !== undefined);
	return { ...world, composer: world.composer };
}

function submissions(page: ComponentPage): readonly unknown[] {
	return page.calls.log
		.filter(({ contract, method }) => contract === AgentConversation.name && method === "submit")
		.map(({ args }) => {
			const request = args[0];
			assert.ok(typeof request === "object" && request !== null && "parts" in request);
			return request.parts;
		});
}

function selection(): Selection {
	const selected = document.getSelection();
	assert.ok(selected !== null);
	return selected;
}

/** Make a DOM selection spanning the rendered words (the browser supplies their paragraph and line breaks). */
function select(first: Element, last = first): void {
	const range = document.createRange();
	range.setStart(first, 0);
	range.setEnd(last, last.childNodes.length);
	const selected = selection();
	selected.removeAllRanges();
	selected.addRange(range);
}

/** Drag over a word with actual pointer input, rather than directly dispatching a selection event. */
async function dragWord(page: ComponentPage, paragraph: Element, word: string): Promise<void> {
	const node = paragraph.firstChild;
	assert.ok(node instanceof Text);
	const offset = node.data.indexOf(word);
	assert.notEqual(offset, -1);
	const range = document.createRange();
	range.setStart(node, offset);
	range.setEnd(node, offset + word.length);
	const box = range.getBoundingClientRect();
	const y = box.top + box.height / 2;
	await page.user.mouse.move({ x: box.left + 1, y });
	await page.user.mouse.down();
	await page.user.mouse.move({ x: box.right - 1, y });
	await page.user.mouse.up();
	assert.equal(document.getSelection()?.toString(), word);
}

/** Send macOS's actual key value, checking whether the dispatcher prevented its default text insertion. */
function optionR(modifiers: KeyboardEventInit = {}): boolean {
	return !(document.activeElement ?? document.body).dispatchEvent(
		new KeyboardEvent("keydown", {
			altKey: true,
			bubbles: true,
			cancelable: true,
			code: "KeyR",
			key: "®",
			...modifiers,
		}),
	);
}

await it("shows Reply for a mouse selection, and dismisses it on collapse, Escape, outside press, and scroll", async () => {
	const w = await withComposer({ history: true });
	await dragWord(w.page, w.first, "paragraph");
	const reply = await w.page.screen.findByRole("button", { name: "Reply" });
	assert.ok(reply.matches(FLOATING) && reply.checkVisibility());
	selection().collapseToStart();
	await gone(FLOATING);

	await dragWord(w.page, w.first, "paragraph");
	await present(FLOATING);
	await w.page.user.keyboard("{Escape}");
	await gone(FLOATING);
	assert.equal(document.getSelection()?.toString(), "paragraph", "Escape leaves the text available to copy");

	select(w.second);
	await present(FLOATING);
	await w.page.user.click(w.composer);
	await gone(FLOATING);

	select(w.first);
	await present(FLOATING);
	const list = await present(LIST);
	const before = list.scrollTop;
	await w.page.user.mouse.move(w.first);
	await w.page.user.mouse.wheel(-100);
	await waitFor(() => assert.notEqual(list.scrollTop, before, "the transcript scrolled"));
	await gone(FLOATING);
});

await it("clicking the floating Reply in a phone-width transcript attaches only the selection and focuses the composer", async () => {
	const w = await withComposer({ phone: true });
	select(w.first, w.second);
	assert.equal(document.getSelection()?.toString().trim(), `${FIRST}\n\n${SECOND}`);
	await w.page.user.click(await w.page.screen.findByRole("button", { name: "Reply" }));
	const preview = await present(PREVIEW);
	assert.equal(preview.querySelector("blockquote")?.textContent, `${FIRST} ${SECOND}`);
	assert.equal(preview.getAttribute("aria-label"), "Replying to:");
	assert.ok(preview.getBoundingClientRect().bottom <= w.composer.getBoundingClientRect().top, "above the field");
	assert.ok(w.composer.contains(document.activeElement), "Reply focuses the composer");
	assert.equal(w.composer.textContent, "", "no quote syntax in the field");
	await gone(FLOATING);
});

await it("Option+R uses the physical R key, cancels ®, focuses the composer, and ignores editor selections", async () => {
	const w = await withComposer();
	await dragWord(w.page, w.first, "paragraph");
	await present(FLOATING);
	assert.equal(optionR({ ctrlKey: true }), false, "Alt+Ctrl+R does not reply");
	assert.equal(optionR({ metaKey: true }), false, "Alt+Cmd+R does not reply");
	assert.equal(optionR({ code: "KeyT", key: "r" }), false, "a character from another physical key does not reply");
	assert.equal(optionR(), true, "Option+R prevents the character's insertion");
	const preview = await present(PREVIEW);
	assert.equal(preview.querySelector("blockquote")?.textContent, "paragraph");
	assert.ok(w.composer.contains(document.activeElement), "the editor has focus");
	assert.equal(w.composer.textContent, "");

	await w.page.user.keyboard("Draft words");
	select(w.composer);
	await w.page.loaded();
	assert.ok(document.querySelector(FLOATING) === null, "the editor selection doesn't offer Reply");
	assert.equal(optionR(), false, "the editor's option key isn't taken");
	assert.equal(preview.querySelectorAll("blockquote").length, 1);
});

await it("removes just the chosen snippet, sends the others with the draft, and draws the quote without raw syntax", async () => {
	const w = await withComposer();
	for (const paragraph of [w.first, w.second]) {
		select(paragraph);
		await w.page.user.click(await present(FLOATING));
	}
	await w.page.user.keyboard("Please explain.");
	const preview = await present(PREVIEW);
	assert.deepEqual(
		[...preview.querySelectorAll("blockquote")].map((node) => node.textContent),
		[FIRST, SECOND],
	);
	await w.page.user.click(w.page.screen.getByRole("button", { name: `Remove quote: ${FIRST}` }));
	assert.equal(w.composer.textContent, "Please explain.");
	assert.deepEqual(
		[...preview.querySelectorAll("blockquote")].map((node) => node.textContent),
		[SECOND],
	);

	await w.page.user.click(await w.page.screen.findByRole("button", { name: "Send" }));
	await gone(PREVIEW);
	const sent = await present("[data-transcript-user]:not([data-pending])");
	assert.deepEqual(submissions(w.page), [[`> ${SECOND}\n\nPlease explain.`]]);
	assert.equal(sent.querySelector("[data-transcript-quoted]")?.textContent, SECOND);
	assert.equal(sent.querySelector("p")?.textContent, "Please explain.");
	assert.equal(w.composer.textContent, "");
	await (await w.probe()).letAnswer(context);
});

await it("offers Reply from user messages and does not quote whitespace", async () => {
	const w = await withComposer();
	const probe = await w.probe();
	await probe.say({ from: w.reader, text: "Old message here." }, context);
	const message = await present("[data-transcript-user] p");
	const node = message.firstChild;
	assert.ok(node instanceof Text);
	selection().setBaseAndExtent(node, 3, node, 4);
	await w.page.loaded();
	assert.ok(document.querySelector(FLOATING) === null);
	select(message);
	await w.page.user.click(await present(FLOATING));
	assert.equal((await present(PREVIEW)).querySelector("blockquote")?.textContent, "Old message here.");
});

await it("owns Option+R and Escape in the selected pane while a sibling composer has focus", async () => {
	const w = await withComposer();
	let stopped = 0;
	function Split() {
		const { attach, quote } = useSessionComposerRef();
		return (
			<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", height: "100dvh" }}>
				<CommandScope>
					<div data-other-pane="">
						<Composer
							draft="other-pane"
							where={{ workspace: w.session }}
							send={async () => undefined}
							stop={async () => {
								stopped++;
							}}
						/>
					</div>
				</CommandScope>
				<CommandScope>
					<div data-selected-pane="" style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
						<div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
							<Transcript session={w.session} conversation={ROOT_CONVERSATION} onQuote={quote} />
						</div>
						<SessionComposer session={w.session} conversation={ROOT_CONVERSATION} ref={attach} />
					</div>
				</CommandScope>
			</div>
		);
	}
	w.page.render(<Split />);
	const sibling = await present(`[data-other-pane] ${COMPOSER}`);
	const paragraph = await present(`[data-selected-pane] ${ANSWER}`);
	const recipient = await present(`[data-selected-pane] ${COMPOSER}`);
	await w.page.user.click(sibling);
	const focused = document.activeElement;
	assert.ok(sibling.contains(focused));
	select(paragraph);
	await present(FLOATING);
	assert.equal(document.activeElement, focused, "the selection did not move keyboard focus");
	assert.equal(optionR(), true);
	await present(`[data-selected-pane] ${PREVIEW}`);
	assert.ok(recipient.contains(document.activeElement));
	assert.equal(document.querySelector(`[data-other-pane] ${PREVIEW}`), null);
	assert.equal(sibling.textContent, "");

	await w.page.user.click(sibling);
	select(paragraph);
	await present(FLOATING);
	assert.equal(document.activeElement, focused);
	await w.page.user.keyboard("{Escape}");
	await gone(FLOATING);
	assert.equal(stopped, 0, "Escape did not stop the other pane");
	assert.equal(document.getSelection()?.toString().trim(), FIRST);
	await w.page.user.keyboard("{Escape}");
	await waitFor(() => assert.equal(stopped, 1, "the other pane normally takes Escape"));
});

await it("does not offer temporary selection actions in the command menu", async () => {
	const w = await withComposer({ commands: true });
	select(w.first);
	await present(FLOATING);
	const mod = navigator.platform.startsWith("Mac") ? "Meta" : "Control";
	await w.page.user.keyboard(`{${mod}>}k{/${mod}}`);
	await waitFor(() => assert.ok(menuRows().includes("Detail level…")));
	assert.ok(!menuRows().includes("Reply"));
	assert.ok(!menuRows().includes("Dismiss the selection's Reply button"));
});

await it("keeps the selection and Reply if the host's composer is unavailable", async () => {
	const w = await opened({ composer: false });
	assert.equal(document.querySelector(COMPOSER), null);
	select(w.first);
	const reply = await present(FLOATING);
	await w.page.user.click(reply);
	assert.equal(document.getSelection()?.toString().trim(), FIRST);
	assert.equal(document.querySelector(FLOATING), reply);
});

await it("quotes an inline mention using its full copy text without an extra line break", async () => {
	const w = await withComposer({ paths: true });
	await (await w.probe()).stream({ text: "See (`known/plan.md`) first.", deltas: 1 }, context);
	const chip = await present(`[data-transcript-answer] [data-mention-type="${KnownPath.name}"]`);
	const paragraph = chip.closest("p");
	assert.ok(paragraph !== null);
	select(paragraph);
	assert.match(selection().toString(), /\) first\./, "the original selection includes the words after the chip");
	await w.page.user.click(await present(FLOATING));
	assert.equal(
		(await present(PREVIEW)).querySelector("blockquote")?.textContent,
		"See (/home/me/known/plan.md) first.",
	);
	await w.page.user.click(await w.page.screen.findByRole("button", { name: "Send" }));
	await waitFor(() => assert.deepEqual(submissions(w.page), [["> See (/home/me/known/plan.md) first.\n\n"]]));
	await (await w.probe()).letAnswer(context);
});

await it("preserves indented code, literal fences, and the next paragraph boundary, without quoting code controls", async () => {
	const w = await withComposer();
	const code = "    for x in items:\n        print(x)\n```";
	const fenced = `\`\`\`\`\n${code}\n\`\`\`\``;
	await (await w.probe()).stream(
		{
			text: `Intro prose.\n\n\`\`\`\`python\n${code}\n\`\`\`\`\n\nNext prose.`,
			deltas: 1,
		},
		context,
	);
	const pre = await present("[data-transcript-answer] pre");
	const next = await w.page.screen.findByText(
		(_, node) => node?.matches(ANSWER) === true && node.textContent === "Next prose.",
	);
	const intro = await w.page.screen.findByText(
		(_, node) => node?.matches(ANSWER) === true && node.textContent === "Intro prose.",
	);
	const range = document.createRange();
	range.setStart(pre, 0);
	// Chromium's triple click on a last code line can reach the start of the following paragraph.
	range.setEnd(next, 0);
	selection().removeAllRanges();
	selection().addRange(range);
	await w.page.user.click(await present(FLOATING));
	const preview = await present(PREVIEW);
	assert.equal(preview.querySelector("blockquote")?.textContent, "for x in items: print(x) ```");
	await w.page.user.click(w.page.screen.getByRole("button", { name: "Remove quote: for x in items: print(x) ```" }));
	await gone(PREVIEW);

	select(intro, next);
	await w.page.user.click(await present(FLOATING));
	assert.equal(
		(await present(PREVIEW)).querySelector("blockquote")?.textContent,
		"Intro prose. for x in items: print(x) ``` Next prose.",
	);
	await w.page.user.click(await w.page.screen.findByRole("button", { name: "Send" }));
	const markdown = `Intro prose.\n\n${fenced}\n\nNext prose.`;
	const expected = markdown
		.split("\n")
		.map((line) => (line === "" ? ">" : `> ${line}`))
		.join("\n");
	await waitFor(() => assert.deepEqual(submissions(w.page), [[`${expected}\n\n`]]));
	const quoted = await present("[data-transcript-user]:not([data-pending]) [data-transcript-quoted]");
	assert.equal(quoted.textContent, "Intro prose. for x in items: print(x) ``` Next prose.");
	await (await w.probe()).letAnswer(context);
});

await it("removing both quotes after a quote-only refusal leaves an empty composer that can stop", async () => {
	const w = await withComposer();
	const first = Promise.withResolvers<never>();
	let sendCount = 0;
	let stops = 0;
	function Field() {
		const ref = useRef<ComposerHandle>(null);
		return (
			<>
				<Composer
					draft="quote-only"
					where={{ workspace: w.session }}
					ref={ref}
					send={() => {
						sendCount++;
						return first.promise;
					}}
					stop={async () => {
						stops++;
					}}
				/>
				<button
					type="button"
					onClick={() => ref.current?.quote({ kind: "text", markdown: "First\r\nline.\rA line." })}
				>
					Attach first
				</button>
				<button type="button" onClick={() => ref.current?.quote({ kind: "text", markdown: SECOND })}>
					Attach second
				</button>
			</>
		);
	}
	w.page.render(<Field />);
	await w.page.user.click(await w.page.screen.findByRole("button", { name: "Attach first" }));
	const firstLabel = "First line. A line.";
	assert.equal((await present(PREVIEW)).querySelector("blockquote")?.textContent, firstLabel);
	await w.page.user.click(await w.page.screen.findByRole("button", { name: "Send" }));
	await waitFor(() => assert.equal(sendCount, 1));
	await w.page.user.click(w.page.screen.getByRole("button", { name: "Attach second" }));
	first.reject(new Error("Refused"));
	const preview = await present(PREVIEW);
	await waitFor(() =>
		assert.deepEqual(
			[...preview.querySelectorAll("blockquote")].map((node) => node.textContent),
			[firstLabel, SECOND],
		),
	);
	for (const label of [firstLabel, SECOND]) {
		await w.page.user.click(w.page.screen.getByRole("button", { name: `Remove quote: ${label}` }));
	}
	await gone(PREVIEW);
	assert.equal((await present(COMPOSER)).textContent, "");
	assert.equal(w.page.screen.queryByRole("button", { name: "Send" }), null);
	await w.page.screen.findByRole("button", { name: "Stop" });
	await w.page.user.keyboard("{Escape}");
	await waitFor(() => assert.equal(stops, 1));
});

await it("ignores text selected in controls and leaves collapsed details out of a visible passage", async () => {
	const w = await withComposer();
	let markdown: string | undefined;
	function Controls() {
		const root = useRef<HTMLElement>(null);
		return (
			<>
				<article ref={root} style={{ userSelect: "text" }}>
					<button type="button" style={{ userSelect: "text" }}>
						Open a tool step
					</button>
					<div role="dialog" aria-label="Tool details">
						<p>Already in a dialog</p>
					</div>
					<p>Part of the transcript</p>
					<details>
						<summary>More</summary>
						<pre>Hidden code</pre>
					</details>
					<p>End of passage</p>
				</article>
				<SelectionReply
					scroller={root}
					onQuote={(quote) => {
						markdown = quote.markdown;
					}}
				/>
			</>
		);
	}
	w.page.render(<Controls />);
	for (const text of ["Open a tool step", "Already in a dialog"]) {
		select(await w.page.screen.findByText(text));
		assert.equal(document.getSelection()?.toString().trim(), text);
		await w.page.loaded();
		assert.equal(document.querySelector(FLOATING), null);
	}
	select(w.page.screen.getByText("Part of the transcript"), w.page.screen.getByText("End of passage"));
	const visible = selection().toString().trim();
	assert.ok(!visible.includes("Hidden code"));
	await w.page.user.click(await present(FLOATING));
	assert.equal(markdown, visible);
});
