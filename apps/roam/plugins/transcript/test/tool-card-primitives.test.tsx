// A plugin uses the public transcript components without shipping its own density or disclosure CSS.
import assert from "node:assert/strict";
import { it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { ChevronRightIcon, TerminalIcon } from "@earendil-works/pi-roam/v1/web";
import { NoticeStrip, ToolCardLine, ToolCardPanel } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { createElement } from "react";

function present<T>(value: T | null): T {
	assert.ok(value !== null);
	return value;
}

for (const [width, height, phone, colorScheme] of [
	[1440, 900, false, "light"],
	[475, 710, true, "dark"],
	[933, 664, true, "light"],
	[704, 890, true, "dark"],
] as const) {
	await it(`uses the same compact title and wrapped output panel at ${width}px (${colorScheme})`, async () => {
		const page = await componentPage({
			builtIns: ["preferences", "transcript"],
			viewport: { width, height, phone },
			colorScheme,
		});
		const names = ["Tests", "Types", "Format", "Build", "Package"];
		const output = "a long line with selectable code ".repeat(250);
		let pressed = false;
		const press = () => {
			pressed = true;
		};
		page.render(
			<div style={{ maxInlineSize: "36rem" }}>
				{names.map((name) => (
					<ToolCardLine
						key={name}
						icon={<TerminalIcon />}
						status="done"
						summary="Passed"
						durationMs={450}
						end={<ChevronRightIcon />}
						render={
							phone
								? (line) => <button {...line} type="button" onClick={press} />
								: createElement("button", { className: "probe-button", type: "button", onClick: press })
						}
					>
						<strong>Ran</strong> {name}
					</ToolCardLine>
				))}
				<ToolCardPanel label="Output" code={output} />
			</div>,
		);
		const first = await page.screen.findByRole("button", { name: /Ran Tests/ });
		assert.equal(first.classList.contains("probe-button"), !phone);
		const lines = [...document.querySelectorAll<HTMLElement>("[data-tool-card-line]")];
		assert.deepEqual(
			lines.map((line) => line.getBoundingClientRect().height),
			Array(5).fill(phone ? 44 : 28),
		);
		assert.equal(
			getComputedStyle(present(first.querySelector("[data-step-time]"))).fontVariantNumeric,
			"tabular-nums",
		);
		assert.ok(Number(getComputedStyle(present(first.querySelector("[data-tool-disclosure]"))).opacity) > 0);
		await page.user.click(first);
		assert.equal(pressed, true);

		const expand = await page.screen.findByRole("button", { name: "Show all" });
		const copy = page.screen.getByRole("button", { name: "Copy" });
		const preview = present(document.getElementById(present(expand.getAttribute("aria-controls"))));
		const panel = present(preview.closest("[data-tool-card-panel]"));
		const code = present(preview.closest("code"));
		assert.equal(getComputedStyle(panel).borderRadius, "12px");
		assert.equal(
			getComputedStyle(panel).backgroundColor,
			colorScheme === "light" ? "rgb(243, 243, 243)" : "rgb(20, 22, 26)",
		);
		assert.equal(getComputedStyle(code).fontSize, "14px");
		assert.equal(
			Math.round(preview.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(code).lineHeight)),
			12,
		);
		assert.equal(getComputedStyle(copy).opacity, phone ? "1" : "0");
		if (!phone) {
			copy.focus();
			await waitFor(() => assert.equal(getComputedStyle(copy).opacity, "1"));
		}
		await page.user.click(expand);
		await page.screen.findByRole("button", { name: "Show less" });
		assert.ok(preview.getBoundingClientRect().height > 12 * Number.parseFloat(getComputedStyle(code).lineHeight));
		assert.equal(preview.textContent, output);
		await page.user.keyboard("{Enter}");
		await page.screen.findByRole("button", { name: "Show all" });
		if (!phone) {
			document.documentElement.style.fontSize = "125%";
			assert.equal(getComputedStyle(code).fontSize, "17.5px", "the code scales with the reader's text size");
		}
		assert.deepEqual(page.errors, []);
	});
}

await it("keeps a warning to one line and lets touch and keyboard readers unfold it without losing its action", async () => {
	const page = await componentPage({
		builtIns: ["preferences", "transcript"],
		viewport: { width: 390, height: 650, phone: true },
	});
	const warning = "The tool kept working, but this long warning needs enough room to explain what happened. "
		.repeat(4)
		.trimEnd();
	const pressed: string[] = [];
	const show = (text: string) =>
		page.render(
			<>
				<NoticeStrip text="Ready" />
				<NoticeStrip
					text={text}
					tone="warning"
					action={{ key: "inspect", label: "Inspect", onPress: () => pressed.push("inspect") }}
				/>
				<NoticeStrip
					blocked
					text="Unable to continue"
					detail="The provider disconnected."
					actions={[{ key: "retry", label: "Retry", onPress: () => pressed.push("retry") }]}
				/>
			</>,
		);
	show(warning);
	const strip = present((await page.screen.findByRole("button", { name: warning })).closest("[data-notice-strip]"));
	const compact = strip.getBoundingClientRect().height;
	assert.equal(compact, 44, "one line with a touch-size action");
	const toggle = page.screen.getByRole("button", { name: warning, expanded: false });
	await page.user.click(toggle);
	await page.screen.findByRole("button", { name: warning, expanded: true });
	assert.ok(strip.getBoundingClientRect().height > compact);
	assert.equal(
		getComputedStyle(present(document.getElementById(present(toggle.getAttribute("aria-controls"))))).whiteSpace,
		"normal",
	);
	const updated = `${warning} The tool can still finish.`;
	show(updated);
	const updatedToggle = await page.screen.findByRole("button", { name: updated });
	assert.ok(updatedToggle === toggle, "the live update keeps the same disclosure button");
	assert.ok(document.activeElement === toggle, "the live update keeps keyboard focus");
	assert.equal(toggle.getAttribute("aria-expanded"), "true", "a warning that still overflows stays open");
	await page.user.keyboard("{Enter}");
	await page.screen.findByRole("button", { name: updated, expanded: false });
	assert.equal(strip.getBoundingClientRect().height, compact);
	await page.user.click(toggle);
	await page.screen.findByRole("button", { name: updated, expanded: true });
	show("Recovered.");
	await page.screen.findByText("Recovered.");
	assert.ok(page.screen.queryByRole("button", { name: "Recovered." }) === null, "a short replacement needs no toggle");
	assert.equal(strip.getBoundingClientRect().height, compact);
	const inspect = page.screen.getByRole("button", { name: "Inspect" });
	const background = getComputedStyle(inspect).backgroundColor;
	await page.user.click(inspect);
	assert.equal(getComputedStyle(inspect).backgroundColor, background, "no sticky hover after pressing the action");
	await page.user.click(page.screen.getByRole("button", { name: "Retry" }));
	assert.deepEqual(pressed, ["inspect", "retry"]);
	assert.equal(
		document.querySelector('[data-notice-strip="blocked"]')?.textContent.includes("The provider disconnected."),
		true,
	);
	assert.deepEqual(page.errors, []);
});
