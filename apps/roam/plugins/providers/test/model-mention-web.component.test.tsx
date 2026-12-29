// The model choice's `@` sources in the session's composer in a page of its own (`model-mention-web.ts`;
// `test/mentions-page.tsx`, its session's models a test provider's, "Faux" with the model `faux-1`; the browser's
// `model-mention-web.test.ts`, ERNDL-1768): a bare `@` lists the models and the thinking levels; a picked model and a
// thinking level are chips the check finds readable (the secret plan beside them marked alone), sent as their mentions.
// A phone's suggestions also keep shared-name model ids visible.
// The browser keeps the desktop's pick and send, the sent chips in the
// transcript.
// roam-test: plugins test/plugins/mention-probe test/plugins/mention-kind src/api/v1/testing/faux-model-provider

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SendPart } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, PHONE, type Viewport } from "@earendil-works/pi-roam/v1/testing";
import { Composer, type ComposerProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { modelProvider } from "../../../test/component-world.node.ts";
import { mentionsPage, pick, write } from "../../../test/mentions-page.tsx";
import { PlanMention } from "../../../test/plugins/mention-probe/contract.ts";
import { CompatibleKind } from "../contract.ts";
import { ModelMention, ThinkingMention } from "../model-mention.ts";
import { configured, signedIn } from "./provider-case.node.ts";

/** How the composer's `check` answers: the secret plan unavailable, every other mention readable. */
const answering: NonNullable<ComposerProps["check"]> = async (mentions) =>
	mentions.map(({ subject }) => ((subject as { id?: string } | null)?.id === "secret" ? "unavailable" : "readable"));

/**
 * The session's composer at `viewport`, a test model provider in Team or `models` on a compatible one; its page and
 * what it sent.
 */
async function open(viewport: Viewport, models?: readonly { readonly id: string; readonly name: string }[]) {
	const sent: SendPart[][] = [];
	const { page, where, draft } = await mentionsPage({ viewport }, async ({ team, person }) => {
		if (models === undefined) return { faux: await modelProvider(team, person, "Faux") };
		const provider = await signedIn(CompatibleKind.name, { workspace: team, person, name: "Amazon Bedrock" });
		await configured(provider, { models });
		return {};
	});
	page.render(
		<Composer
			check={answering}
			draft={draft}
			send={(parts) => {
				sent.push([...parts]);
				return Promise.resolve(null);
			}}
			where={where}
		/>,
	);
	await page.screen.findByRole("textbox", { name: "Message" });
	return { page, sent };
}

/** The suggestion `label` answering the current query. */
const item = (label: string) =>
	document.querySelector<HTMLElement>(
		`[data-suggestions]:not([data-stale]) [data-suggestion=${JSON.stringify(label)}]`,
	);

describe("model mentions", () => {
	for (const viewport of [DESKTOP, PHONE])
		it(`a bare @ lists the models and the thinking levels (${viewport.phone ? "phone" : "desktop"})`, async () => {
			const { page } = await open(viewport);
			await write(page, "@");
			await waitFor(() => assert.ok(item("faux-1") !== null, "faux-1 listed"));
			await waitFor(() => assert.ok(item("thinking off") !== null, "thinking off listed"));
		});

	// The desktop's run stays in the browser: the sent chips in the transcript.
	it("a picked model and thinking level are readable chips, sent as their mentions (phone)", async () => {
		const { page, sent } = await open(PHONE);
		await write(page, "use @faux-1");
		await pick(page, "faux-1");
		await write(page, "with @hig");
		await pick(page, "thinking high");
		await write(page, "not @secret");
		await pick(page, "Secret plan");
		// The answer that marks the secret plan covers both chips before it: neither is marked.
		await waitFor(() =>
			assert.ok(document.querySelector("[data-message] [data-mention-unavailable]") !== null, "the secret marked"),
		);
		assert.deepEqual(
			[...document.querySelectorAll<HTMLElement>("[data-message] [data-mention-unavailable]")].map(
				(chip) => chip.dataset.mentionType,
			),
			[PlanMention.name],
		);
		await page.user.click(document.querySelector<HTMLElement>("[data-composer-send]")!);
		await waitFor(() => assert.equal(sent.length, 1, "sent"));
		assert.deepEqual(
			sent[0]!.flatMap((part) => (typeof part === "string" ? [] : [{ type: part.type, label: part.label }])),
			[
				{ type: ModelMention.name, label: "faux-1" },
				{ type: ThinkingMention.name, label: "thinking high" },
				{ type: PlanMention.name, label: "Secret plan" },
			],
			"the model and the level sent as their mentions",
		);
	});

	it("keeps shared-name model ids visible in a phone's suggestions", async () => {
		const { page } = await open(PHONE, [
			{ id: "openai.gpt-oss-120b", name: "gpt-oss-120b" },
			{ id: "openai.gpt-oss-120b-1:0", name: "gpt-oss-120b" },
			{ id: "openai.gpt-oss-20b", name: "gpt-oss-20b" },
		]);
		await write(page, "@gpt-oss-120b");
		await waitFor(() => assert.ok(item("gpt-oss-120b (openai.gpt-oss-120b)") !== null, "first model listed"));
		await waitFor(() => assert.ok(item("gpt-oss-120b (openai.gpt-oss-120b-1:0)") !== null, "second model listed"));
		const label = (text: string) => item(text)!.querySelector<HTMLElement>("span")!;
		const first = label("gpt-oss-120b (openai.gpt-oss-120b)");
		const second = label("gpt-oss-120b (openai.gpt-oss-120b-1:0)");
		assert.equal(first.textContent, "gpt-oss-120b (openai.gpt-oss-120b)");
		assert.equal(second.textContent, "gpt-oss-120b (openai.gpt-oss-120b-1:0)");
		assert.ok(first.scrollWidth <= first.clientWidth, "the first shared name and its id fit");
		assert.ok(second.scrollWidth <= second.clientWidth, "the second shared name and its id fit");
	});
});
