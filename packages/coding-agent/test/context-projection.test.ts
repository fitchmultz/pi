import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { expect, expectTypeOf, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { registerCwdContext } from "../src/extensions/change-working-dir/cwd-context.ts";
import { createInMemoryModelRegistry } from "./model-runtime-test-utils.ts";

it("shares untouched messages only while the built-in cwd projection runs alone", async () => {
	const runtime = createExtensionRuntime();
	const manager = SessionManager.inMemory();
	const cwd = manager.getCwd();
	const registry = await createInMemoryModelRegistry(AuthStorage.inMemory());
	let api!: ExtensionAPI;
	const extension = await loadExtensionFromFactory(
		(pi) => {
			api = pi;
			registerCwdContext(pi, (ctx) => ctx.cwd);
		},
		cwd,
		createEventBus(),
		runtime,
	);
	const runner = new ExtensionRunner([extension], runtime, cwd, manager, registry);
	const head: AgentMessage = { role: "system", content: "", sections: {}, timestamp: 0 };
	const result: AgentMessage = {
		role: "toolResult",
		toolCallId: "call",
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "original" }],
		timestamp: 1,
	};
	const receipts = new Map<AgentMessage, AgentMessage>([[result, result]]);
	const project = () => runner.emitContext([head, result], receipts);
	const projected = await project();
	expect(projected[0]).toHaveProperty("sections.cwd", `<cwd>\n${cwd}\n</cwd>`);
	expect(head.sections).toEqual({});
	expect(projected[1]).toBe(result);
	expect(receipts.get(result)).toBe(result);

	// Type-check forbidden writes without dispatching them against the live transcript.
	api.on(
		"context_with_system",
		(event) => {
			expectTypeOf(event.messages).not.toHaveProperty("pop");
			expectTypeOf<Readonly<typeof event.messages>>().toEqualTypeOf<typeof event.messages>();
			const message = event.messages[1];
			if (message.role === "toolResult") {
				expectTypeOf<Readonly<typeof message.content>>().toEqualTypeOf<typeof message.content>();
				const block = message.content[0];
				if (block.type === "text") {
					expectTypeOf<Pick<typeof block, "text">>().toEqualTypeOf<{ readonly text: string }>();
				}
			}
		},
		{ readOnly: true },
	)();
	const offCopy = api.on("context_with_system", (event) => ({ messages: [...event.messages] }), { readOnly: true });
	expect((await project())[1]).toBe(result);
	offCopy();

	const off = api.on("context_with_system", (event) => {
		const copy = event.messages[1];
		if (copy.role !== "toolResult") {
			throw new Error("expected result");
		}
		copy.content[0] = { type: "text", text: "edited" };
		return { messages: [event.messages[0], { ...copy }] };
	});
	const edited = await project();
	expect(edited[1]).toMatchObject({ content: [{ type: "text", text: "edited" }] });
	expect(result.content[0]).toEqual({ type: "text", text: "original" });
	expect(receipts.get(result)).toEqual(edited[1]);
	expect(receipts.get(result)).not.toBe(edited[1]);
	off();
	expect((await project())[1]).toBe(result);
	api.on("context", (event) => {
		api.on("context_with_system", () => ({ messages: [head] }));
		return { messages: event.messages };
	});
	expect(await project()).toEqual([head]);
	expect(receipts.get(result)).not.toBe(result);
});
