import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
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
			model: getBuiltinModel("openai", "gpt-6.3-astra"),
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
	expect(
		requests.map((opts) => [opts.reasoning, Boolean(opts.persistent), Boolean(opts.renewPersistentDeadline)]),
	).toEqual([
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
		initialState: { model: getBuiltinModel("google", "gemini-4-carbon"), thinkingLevel: "high" },
		transformContext: async (messages) => {
			agent.state.model = getBuiltinModel("openai", "gpt-6.3-astra");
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

function persistentAgent() {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: SimpleStreamOptions[] = [];
	const agent = new Agent({
		initialState: { model: getBuiltinModel("openai", "gpt-6.3-astra"), persistent: true },
		streamFn(_model, context, options) {
			requests.push(options ?? {});
			return models.streamSimple(faux.getModel(), context, options);
		},
	});
	return { agent, faux, requests };
}

it("clears a queued renewal on reset without disabling persistent mode", async () => {
	const { agent, faux, requests } = persistentAgent();
	faux.setResponses([fauxAssistantMessage("done")]);
	agent.queuePersistentDeadlineRenewal();
	agent.reset();
	await agent.prompt("new conversation");
	expect(requests).toMatchObject([{ persistent: true, renewPersistentDeadline: false }]);
});

it("consumes a queued renewal even when preparation explicitly declines it", async () => {
	const { agent, faux, requests } = persistentAgent();
	faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
	agent.queuePersistentDeadlineRenewal();
	agent.preparePersistentRequest = () => ({ renewPersistentDeadline: false });
	await agent.prompt("first");
	agent.preparePersistentRequest = undefined;
	await agent.prompt("second");
	expect(requests.map((request) => request.renewPersistentDeadline)).toEqual([false, false]);
});

it("keeps a renewal through preparation failure but consumes it on a failed provider request", async () => {
	const { agent, faux, requests } = persistentAgent();
	faux.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider failed" }),
		fauxAssistantMessage("done"),
	]);
	agent.queuePersistentDeadlineRenewal();
	agent.preparePersistentRequest = () => {
		throw new Error("preparation failed");
	};
	await agent.prompt("start");
	expect(agent.state.errorMessage).toBe("preparation failed");
	expect(requests).toHaveLength(0);
	agent.preparePersistentRequest = () => ({});
	await agent.prompt("retry");
	expect(agent.state.errorMessage).toBe("provider failed");
	await agent.prompt("retry again");
	expect(agent.state.errorMessage).toBeUndefined();
	expect(requests.map((request) => request.renewPersistentDeadline)).toEqual([true, false]);
});

it("stops instead of retrying truncated calls under an expired deadline", async () => {
	const { agent, faux } = persistentAgent();
	faux.setResponses([
		{
			...fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "length" }),
			rawStopReason: "incomplete.reasoning_deadline_exceeded",
		},
		fauxAssistantMessage("should not run"),
	]);
	await agent.prompt("start");
	const last = agent.state.messages.at(-1);
	expect(last).toMatchObject({ role: "toolResult", isError: true });
	const text = last?.role === "toolResult" && last.content[0]?.type === "text" ? last.content[0].text : "";
	expect(text).toMatch(/deadline/i);
});
