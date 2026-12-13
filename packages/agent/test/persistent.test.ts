import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { obj } from "@earendil-works/pi-schema";
import { expect, it } from "vitest";
import { Agent } from "../src/agent.ts";

it("pauses fixed effort and consumes a deadline renewal only once across tool continuations", async () => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: SimpleStreamOptions[] = [];
	const agent = new Agent({
		initialState: {
			model: getModel("openai", "gpt-6.3-astra"),
			thinkingLevel: "high",
			tools: [
				{
					name: "noop",
					label: "Noop",
					description: "Noop",
					parameters: obj({}),
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
				},
			],
		},
		streamFn(_model, context, options) {
			requests.push(options ?? {});
			return models.streamSimple(faux.getModel(), context, options);
		},
	});
	expect(agent.state.persistent).toBe(false);
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
		fauxAssistantMessage("fixed"),
	]);
	agent.setPersistent(true);
	agent.queuePersistentDeadlineRenewal();
	await agent.prompt("start");
	expect(agent.state.messages.at(-1)).toMatchObject({ persistent: true, thinkingLevel: "high" });
	agent.setPersistent(false);
	await agent.prompt("next");
	expect(requests.map((opts) => [opts.reasoning, !!opts.persistent, !!opts.renewPersistentDeadline])).toEqual([
		[undefined, true, true],
		[undefined, true, false],
		["high", false, false],
	]);
});

it("does not suppress fixed reasoning or mark a reply persistent on an unsupported dispatched model", async () => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: SimpleStreamOptions[] = [];
	const agent = new Agent({
		initialState: { model: getModel("google", "gemini-4-carbon"), thinkingLevel: "high" },
		transformContext: async (messages) => {
			agent.state.model = getModel("openai", "gpt-6.3-astra");
			agent.setPersistent(true);
			return messages;
		},
		streamFn(model, context, options) {
			expect(model.id).toBe("gemini-4-carbon");
			requests.push(options ?? {});
			return models.streamSimple(faux.getModel(), context, options);
		},
	});
	faux.setResponses([fauxAssistantMessage("fixed")]);
	await agent.prompt("start");
	expect(requests[0].persistent).toBeUndefined();
	expect(requests[0].reasoning).toBe("high");
	expect(agent.state.messages.at(-1)).not.toHaveProperty("persistent");
});

it("stops instead of retrying truncated calls under an expired deadline", async () => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const agent = new Agent({
		initialState: { model: getModel("openai", "gpt-6.3-astra"), persistent: true },
		streamFn: (_model, context, options) => models.streamSimple(faux.getModel(), context, options),
	});
	faux.setResponses([
		{
			...fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "length" }),
			rawStopReason: "incomplete.reasoning_deadline_exceeded",
		},
		fauxAssistantMessage("should not run"),
	]);
	await agent.prompt("start");
	expect(agent.state.messages.at(-1)).toMatchObject({
		role: "toolResult",
		isError: true,
		content: [{ text: expect.stringMatching(/deadline/i) }],
	});
});
