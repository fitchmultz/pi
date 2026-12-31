import assert from "node:assert/strict";
import { createModels, fauxAssistantMessage, fauxProvider, type Message } from "@earendil-works/pi-ai";
import { calculateReplayContextTokens, estimateContentTokens } from "@earendil-works/pi-ai/utils/estimate";
import { transformMessages } from "@earendil-works/pi-ai/utils/transform-messages";
import {
	CompactionTask,
	type Conversation,
	createRegistry,
	type EntryId,
	Harness,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { addHooks } from "./harness-support.ts";
import { context } from "./session-support.ts";

const WINDOW = 272_000;
const RESERVE = 64_000;
const THINKING = "Reason through the code and prior results. ".padEnd(140_000, "x");
const SIGNATURE = "s".repeat(28_000);
const WRITER = "gemini-4-helium";
const PORTABLE = "gemini-4-neon";
const modelDefinition = { contextWindow: WINDOW, maxTokens: RESERVE };

function text(label: string, tokens: number): string {
	return label.padEnd(tokens * 3.5, "x");
}

async function turn(root: Conversation, content: string) {
	const submission = await root.submit({ type: "input", content }, context);
	expect((await submission.wait(context)).status).toBe("done");
	return root.context(context);
}

async function open(keepRecentTokens: number) {
	const google = fauxProvider({
		provider: "google",
		api: "google-generative-ai",
		models: [
			{ ...modelDefinition, id: WRITER },
			{ ...modelDefinition, id: PORTABLE },
		],
		tokenSize: { min: 4096, max: 4096 },
	});
	const foreign = fauxProvider({
		provider: "anthropic",
		api: "anthropic-messages",
		models: [{ ...modelDefinition, id: "claude-opus-4-6" }],
	});
	const models = createModels();
	models.setProvider(google.provider);
	models.setProvider(foreign.provider);
	const registry = createRegistry();
	const cuts: EntryId[] = [];
	addHooks(registry, CompactionTask, {
		beforeCompact: ({ firstKept }) => {
			cuts.push(firstKept);
			return { kind: "summary", summary: "Summary" };
		},
	});
	const writer = google.getModel();
	const portable = google.getModel(PORTABLE);
	assert(portable);
	const readers = { foreign: foreign.getModel(), portable, writer };
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: {
				stream: { cacheRetention: "none" },
				compaction: {
					enabled: true,
					providerSummary: "off",
					reserveTokens: RESERVE,
					keepRecentTokens,
					backgroundTokens: 0,
				},
			},
		},
		context,
	);
	const root = await harness.root(context, { agent: { model: { provider: writer.provider, modelId: writer.id } } });
	harness.resume();
	return {
		harness,
		root,
		cuts,
		readers,
		reply(think = false) {
			google.appendResponses([
				think
					? fauxAssistantMessage([
							{ type: "thinking", thinking: THINKING, thinkingSignature: SIGNATURE },
							{ type: "text", text: "Answer" },
						])
					: fauxAssistantMessage("Answer"),
			]);
		},
		prepareReader(kind: "foreign" | "portable" | "writer") {
			const model = readers[kind];
			const requests: Message[][] = [];
			(kind === "foreign" ? foreign : google).appendResponses([
				(request) => {
					requests.push(transformMessages([...request.messages], model));
					return fauxAssistantMessage("Read");
				},
			]);
			return requests;
		},
	};
}

it.each(["foreign", "portable", "writer"] as const)(
	"cuts a 1,000-token recent tail by what the %s reader can replay",
	async (kind) => {
		const chat = await open(1_000);
		try {
			chat.reply();
			await turn(chat.root, "Old input");
			chat.reply(true);
			const reasoning = await turn(chat.root, text("Keep this input when the signature will not replay", 750));
			const priorUser = reasoning.entries.findLast((entry) => entry.kind === "pi.user");
			assert(priorUser);
			chat.reply();
			const tail = await turn(chat.root, text("Most recent input", 270));
			const newestUser = tail.entries.findLast((entry) => entry.kind === "pi.user");
			assert(newestUser);
			const reader = chat.readers[kind];
			await chat.root.configure({ model: { provider: reader.provider, modelId: reader.id } }, context);
			const task = await chat.harness.waitForTask(await chat.root.compact(undefined, context), context);
			expect(task.state.outcome.status).toBe("completed");
			expect(chat.cuts).toEqual([kind === "foreign" ? priorUser.id : newestUser.id]);
		} finally {
			await chat.harness.close(context);
		}
	},
);

it.each([
	["foreign", 130_000, false],
	["portable", 100_000, true],
	["writer", 138_000, true],
	["writer", 90_000, false],
	["portable", 75_000, false],
] as const)(
	"prices %s replay before threshold compaction with %i trailing tokens",
	async (kind, trailing, compacts) => {
		const chat = await open(30_000);
		try {
			chat.reply(true);
			const view = await turn(chat.root, text("Historical input", 50_000));
			const assistant = view.messages.findLast((message) => message.role === "assistant");
			assert(assistant);
			const reader = chat.readers[kind];
			await chat.root.configure({ model: { provider: reader.provider, modelId: reader.id } }, context);
			const requests = chat.prepareReader(kind);
			const after = await turn(chat.root, text("Read", trailing));
			expect(chat.cuts).toHaveLength(compacts ? 1 : 0);
			expect(after.head?.kind).toBe(compacts ? "pi.compaction" : undefined);
			expect(requests).toHaveLength(1);
			const replay = requests[0]?.find((message) => message.role === "assistant");
			const thought = replay?.content.find((block) => block.type === "thinking");
			expect(thought).toEqual(
				compacts || kind === "foreign"
					? undefined
					: { type: "thinking", thinking: THINKING, thinkingSignature: SIGNATURE },
			);
			// A catalog alias still budgets the wire provider, while model-free callers see the whole journal contribution.
			const replayTokens = kind === "foreign" ? 2 : 72_002;
			const alias = { ...reader, provider: "catalog-alias", underlyingProvider: reader.provider };
			expect(calculateReplayContextTokens([assistant], { model: alias })).toBe(replayTokens);
			expect(calculateReplayContextTokens([assistant], { model: reader })).toBe(replayTokens);
			expect(calculateReplayContextTokens([assistant])).toBe(72_002);
			expect(estimateContentTokens(assistant)).toBe(40_002);
		} finally {
			await chat.harness.close(context);
		}
	},
);
