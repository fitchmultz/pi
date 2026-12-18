import {
	createModels,
	type DocumentAttachment,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type InputContent,
	type Message,
} from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { expect, it } from "vitest";
import { Agent } from "../src/agent.ts";

it("preserves document references and inline media in prompt and tool order across a cached turn", async () => {
	const file: DocumentAttachment = {
		type: "document",
		filename: "map.pdf",
		mimeType: "application/pdf",
		source: { kind: "file", path: "/local/map.pdf", size: 4096, mtimeMs: 123 },
		options: { startPage: 2 },
	};
	const inline: DocumentAttachment = {
		type: "document",
		filename: "notes.pdf",
		mimeType: "application/pdf",
		data: "JVBERi0=",
	};
	const content: InputContent[] = [
		{ ...file, source: { kind: "uri", uri: "https://example.org/map.pdf" } },
		{ type: "text", text: "compare with" },
		inline,
	];
	const faux = fauxProvider({ models: [{ id: "files", input: ["text", "image", "document"] }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: Message[][] = [];
	const agent = new Agent({
		sessionId: "files",
		initialState: {
			model: faux.getModel(),
			tools: [
				{
					name: "lookup",
					label: "Lookup",
					description: "Find related files",
					parameters: obj({}),
					execute: async () => ({ content, details: undefined }),
				},
			],
		},
		streamFn(model, context, options) {
			requests.push(context.messages.slice());
			return models.streamSimple(model, context, options);
		},
	});
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("lookup", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" } as const;
	await agent.prompt("Compare", [file, image, inline]);
	expect(agent.state.errorMessage).toBeUndefined();
	expect(requests[0]?.at(-1)).toMatchObject({
		role: "user",
		content: [{ type: "text", text: "Compare" }, file, image, inline],
	});
	expect(requests[1]?.at(-1)).toMatchObject({ role: "toolResult", content });
	const reply = agent.state.messages.at(-1);
	expect(reply?.role === "assistant" && reply.usage.cacheRead).toBeGreaterThan(0);
});
