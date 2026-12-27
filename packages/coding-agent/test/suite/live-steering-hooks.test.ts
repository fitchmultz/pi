import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ExtensionAPI, ExtensionFactory } from "../../src/core/extensions/types.ts";
import { createBackgroundCommandExtension } from "../../src/extensions/background-command/index.ts";
import { createChangeWorkingDirExtension } from "../../src/extensions/change-working-dir/index.ts";
import restartExtension from "../../src/extensions/restart/index.ts";
import { createHarness, getMessageText, getUserTexts } from "./harness.ts";

/** A live-capable provider: an accepted update starts a successor without another request. */
async function steer(...extensionFactories: ExtensionFactory[]) {
	const h = await createHarness({ extensionFactories });
	onTestFinished(h.cleanup);
	const wire: string[] = [];
	h.session.agent.streamFunction = async (model, context, options) => {
		const text = getMessageText(context.messages.at(-1));
		const payload = (await options?.onPayload?.(text, model)) ?? text;
		const payloadText = typeof payload === "string" ? payload : JSON.stringify(payload);
		wire.push(`request:${payloadText}`);
		const stream = createAssistantMessageEventStream();
		let reply = fauxAssistantMessage(wire.length === 1 ? "parent" : "answer");
		stream.push({ type: "start", partial: reply });
		if (wire.length === 1) {
			await h.session.steer("draft");
			await options?.steering?.offer((input) => {
				wire.push(`steer:${input.map(getMessageText).join()}`);
				const parent = reply;
				reply = fauxAssistantMessage("successor");
				stream.push({ type: "steered", message: parent, input, partial: reply });
				return true;
			});
		}
		stream.push({ type: "done", reason: "stop", message: reply });
		return stream;
	};
	await h.session.prompt("start");
	return { wire, users: getUserTexts(h) };
}

describe("extension hooks during live steering", () => {
	it("steers immediately when no extensions are loaded", async () => {
		expect(await steer()).toEqual({ wire: ["request:start", "steer:draft"], users: ["start", "draft"] });
	});

	it("waits for a legacy message_end replacement before sending the queued user message", async () => {
		const result = await steer((pi) => {
			pi.on("message_end", ({ message }) => {
				if (message.role === "user" && getMessageText(message) === "draft") {
					return { message: { ...message, content: "revised" } };
				}
			});
		});
		expect(result).toEqual({ wire: ["request:start", "request:revised"], users: ["start", "revised"] });
	});

	it("sends a legacy payload hook's redaction without changing local history", async () => {
		const result = await steer((pi) => {
			pi.on("before_provider_request", ({ payload }) => (payload === "draft" ? "redacted" : undefined));
		});
		expect(result).toEqual({ wire: ["request:start", "request:redacted"], users: ["start", "draft"] });
	});

	it("runs input and committed message hooks once, without replaying marked request hooks", async () => {
		const events: string[] = [];
		function observer(pi: ExtensionAPI) {
			pi.on("input", ({ text, streamingBehavior }) => {
				events.push(`input:${text}`);
				if (streamingBehavior === "steer") {
					return { action: "transform", text: "revised" };
				}
			});
			pi.on("context", () => {
				events.push("context");
			});
			pi.on("context_with_system", () => {
				events.push("context_with_system");
			});
			pi.on("before_provider_request", () => {
				events.push("payload");
			});
			pi.on("message_end", ({ message }) => {
				if (message.role !== "system") {
					events.push(`${message.role}:${getMessageText(message)}`);
				}
			});
		}
		const result = await steer(Object.assign(observer, { supportsLiveSteering: true }));
		expect(result).toEqual({ wire: ["request:start", "steer:revised"], users: ["start", "revised"] });
		expect(events).toEqual([
			"input:start",
			"user:start",
			"context",
			"context_with_system",
			"payload",
			"input:draft",
			"assistant:parent",
			"user:revised",
			"assistant:successor",
		]);
	});

	it("checks current subscriptions per factory, including independent removals", async () => {
		let api!: ExtensionAPI;
		const h = await createHarness({
			extensionFactories: [
				createChangeWorkingDirExtension(),
				createBackgroundCommandExtension(),
				restartExtension,
				(pi) => {
					api = pi;
				},
			],
		});
		onTestFinished(h.cleanup);
		const runner = h.session.extensionRunner;
		expect(runner.supportsLiveSteering()).toBe(true);
		api.on("input", () => undefined);
		expect(runner.supportsLiveSteering()).toBe(true);
		const remove = api.on("context", () => undefined);
		const removeSecond = api.on("context", () => undefined);
		remove();
		expect(runner.supportsLiveSteering()).toBe(false);
		const removeSystem = api.on("context_with_system", () => undefined);
		removeSecond();
		expect(runner.supportsLiveSteering()).toBe(false);
		removeSystem();
		expect(runner.supportsLiveSteering()).toBe(true);
	});
});
