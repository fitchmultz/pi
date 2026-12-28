// The MCP server's make form (`server-make.tsx`) in a page: the name it proposes to the make step's frame
// (`MakeState.name`) follows the address's host, none while the fields give no transport. The form in a browser on the
// real server: `web.test.ts`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import type { MakeState } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import type { McpServerInput } from "../contract.ts";
import { McpServerMake } from "../server-make.tsx";

describe("the MCP server's make form", () => {
	let page: ComponentPage | undefined;

	it("starts with a suggested address and reports only the visible transport", async () => {
		page = await componentPage({ builtIns: ["things"] });
		const transport = { kind: "http", url: "https://mcp.acme.dev/mcp" } as const;
		const states: MakeState<McpServerInput>[] = [];
		page.render(
			<McpServerMake
				blocked={false}
				onState={(state) => {
					states.push(state);
				}}
				prefill={{ transport, source: "internal" }}
				workspace={ids.workspace("pi")}
			/>,
		);
		await waitFor(() =>
			assert.equal(document.querySelector<HTMLInputElement>("[data-mcp-url]")?.value, transport.url),
		);
		assert.deepEqual(states.at(-1), { kind: "ready", input: { transport }, name: "acme" });
	});

	it("keeps only new headers after moving to another origin", async () => {
		page = await componentPage({ builtIns: ["things"] });
		const states: MakeState<McpServerInput>[] = [];
		page.render(
			<McpServerMake
				blocked={false}
				workspace={ids.workspace("pi")}
				onState={(state) => {
					states.push(state);
				}}
				prefill={{
					transport: { kind: "http", url: "https://old.example", headers: { Authorization: { secret: "old" } } },
				}}
			/>,
		);
		const url = await page.screen.findByRole("textbox", { name: "Address" });
		await page.user.clear(url);
		await page.user.type(url, "https://new.example");
		await page.user.click(page.screen.getByRole("button", { name: "Add header" }));
		await page.user.type(page.screen.getByLabelText("Header name"), "X-Team");
		await page.user.type(page.screen.getByLabelText("Literal value"), "ops");
		assert.ok(page.screen.getByText(/stored as plain text/));
		await page.user.clear(url);
		await page.user.type(url, "https://new.example.dev");
		assert.deepEqual(states.at(-1), {
			kind: "ready",
			name: "new",
			input: { transport: { kind: "http", url: "https://new.example.dev", headers: { "X-Team": "ops" } } },
		});
	});

	it("keeps a fresh header added beside saved headers when the address host changes", async () => {
		page = await componentPage({ builtIns: ["things"] });
		const states: MakeState<McpServerInput>[] = [];
		page.render(
			<McpServerMake
				blocked={false}
				workspace={ids.workspace("pi")}
				onState={(state) => {
					states.push(state);
				}}
				prefill={{
					transport: {
						kind: "http",
						url: "https://old.example",
						headers: { Authorization: { secret: "old" } },
					},
				}}
			/>,
		);
		const url = await page.screen.findByRole("textbox", { name: "Address" });
		await page.user.click(page.screen.getByRole("button", { name: "Add header" }));
		const names = page.screen.getAllByLabelText("Header name");
		await page.user.type(names[1]!, "X-Team");
		await page.user.type(page.screen.getByLabelText("Literal value"), "ops");
		assert.deepEqual(states.at(-1), {
			kind: "ready",
			name: "old",
			input: {
				transport: {
					kind: "http",
					url: "https://old.example",
					headers: { Authorization: { secret: "old" }, "X-Team": "ops" },
				},
			},
		});
		await page.user.clear(url);
		await page.user.type(url, "https://new.example");
		assert.deepEqual(states.at(-1), {
			kind: "ready",
			name: "new",
			input: { transport: { kind: "http", url: "https://new.example", headers: { "X-Team": "ops" } } },
		});
		assert.deepEqual(
			page.screen.getAllByLabelText("Header name").map((input) => (input as HTMLInputElement).value),
			["X-Team"],
			"the fresh row stays visible without the inherited row",
		);
		await page.user.clear(url);
		await page.user.type(url, "https://new.example.dev");
		assert.deepEqual(states.at(-1), {
			kind: "ready",
			name: "new",
			input: { transport: { kind: "http", url: "https://new.example.dev", headers: { "X-Team": "ops" } } },
		});
		assert.deepEqual(page.errors, []);
	});

	it("restores saved headers after adding a header at a new hostname and returning", async () => {
		page = await componentPage({ builtIns: ["things"] });
		const states: MakeState<McpServerInput>[] = [];
		page.render(
			<McpServerMake
				blocked={false}
				workspace={ids.workspace("pi")}
				onState={(state) => {
					states.push(state);
				}}
				prefill={{
					transport: {
						kind: "http",
						url: "https://old.example",
						headers: { Authorization: { secret: "old" } },
					},
				}}
			/>,
		);
		const url = await page.screen.findByRole("textbox", { name: "Address" });
		await page.user.clear(url);
		await page.user.type(url, "https://new.example");
		await page.user.click(page.screen.getByRole("button", { name: "Add header" }));
		await page.user.type(page.screen.getByLabelText("Header name"), "X-Team");
		await page.user.type(page.screen.getByLabelText("Literal value"), "ops");
		assert.deepEqual(states.at(-1), {
			kind: "ready",
			name: "new",
			input: { transport: { kind: "http", url: "https://new.example", headers: { "X-Team": "ops" } } },
		});
		await page.user.clear(url);
		await page.user.type(url, "https://old.example");
		assert.deepEqual(states.at(-1), {
			kind: "ready",
			name: "old",
			input: {
				transport: {
					kind: "http",
					url: "https://old.example",
					headers: { Authorization: { secret: "old" }, "X-Team": "ops" },
				},
			},
		});
		assert.deepEqual(
			page.screen.getAllByLabelText("Header name").map((input) => (input as HTMLInputElement).value),
			["Authorization", "X-Team"],
		);
		assert.deepEqual(page.errors, []);
	});

	it("proposes the address's host as the name once the fields give a transport", async () => {
		page = await componentPage({ builtIns: ["things"] });
		const states: MakeState<McpServerInput>[] = [];
		page.render(
			<McpServerMake
				blocked={false}
				onState={(state) => {
					states.push(state);
				}}
				workspace={ids.workspace("pi")}
			/>,
		);
		const url = await waitFor(() => {
			const found = document.querySelector<HTMLInputElement>("[data-mcp-url]");
			assert.ok(found !== null, "the URL field");
			return found;
		});
		assert.equal(states.at(-1)?.kind, "missing");
		assert.equal(states.at(-1)?.name, undefined);
		await page.user.type(url, "https://mcp.acme.com/v1");
		await waitFor(() => assert.equal(states.at(-1)?.kind, "ready"));
		assert.equal(states.at(-1)?.name, "acme");
		await page.user.click(page.screen.getByRole("button", { name: "Add header" }));
		await page.user.type(page.screen.getByLabelText("Header name"), "Authorization");
		await page.user.click(page.screen.getByRole("switch", { name: "Use a saved secret" }));
		await page.user.type(page.screen.getByLabelText("Secret name"), "acme");
		await page.user.type(page.screen.getByLabelText("Key (optional)"), "token");
		await page.user.clear(url);
		await page.user.type(url, "https://mcp.acme.dev/v1");
		await waitFor(() =>
			assert.deepEqual(states.at(-1), {
				kind: "ready",
				name: "acme",
				input: {
					transport: {
						kind: "http",
						url: "https://mcp.acme.dev/v1",
						headers: { Authorization: { secret: "acme", key: "token" } },
					},
				},
			}),
		);
		await page.user.click(page.screen.getByRole("button", { name: "Remove" }));
		await waitFor(() =>
			assert.deepEqual(states.at(-1), {
				kind: "ready",
				name: "acme",
				input: { transport: { kind: "http", url: "https://mcp.acme.dev/v1" } },
			}),
		);
		assert.deepEqual(page.errors, []);
	});
});
