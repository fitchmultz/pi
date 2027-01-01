import { deflateSync } from "node:zlib";
import type { ImageContent, InputContent, TextContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { QueuedPrompt } from "../src/core/agent-session.ts";
import { createHarness, type Harness } from "./test-harness.ts";

function crc32(data: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of data) {
		crc ^= byte;
		for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, crc]);
}

/** A solid gray RGB PNG of the given size, base64 encoded. */
function createPng(width: number, height: number): string {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 2;
	const row = Buffer.alloc(1 + width * 3, 0x80);
	row[0] = 0;
	const raw = Buffer.concat(Array.from({ length: height }, () => row));
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", header),
		pngChunk("IDAT", deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]).toString("base64");
}

function persistedUserContent(harness: Harness, text: string): InputContent[] {
	for (const entry of harness.sessionManager.getEntries()) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const content = entry.message.content;
		if (typeof content === "string") continue;
		if (content[0]?.type === "text" && content[0].text.split("\n")[0] === text) return content;
	}
	throw new Error(`No user message "${text}"`);
}

async function waitFor(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
}

describe("AgentSession queued message images", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("still resizes a drained image when the editable queue is cleared during automatic compaction", async () => {
		harness = await createHarness({
			contextWindow: 10_000,
			settings: { compaction: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 } },
			responses: ["earlier", { text: "parent", usage: { input: 9_500 } }, "summary", "finished"],
		});
		const { session, faux } = harness;
		const image: ImageContent = { type: "image", data: createPng(600, 4000), mimeType: "image/png" };
		await session.prompt("seed");
		session.agent.subscribe(async (event) => {
			if (event.type === "turn_end" && faux.callCount === 2) await session.steer("diagram", [image]);
		});
		let drained = false;
		let cleared: ReturnType<typeof session.clearQueue> | undefined;
		session.subscribe((event) => {
			if (event.type === "compaction_start" && event.reason === "threshold") {
				drained = session.getQueuedUserPrompts().steering.length === 0;
				cleared = session.clearQueue("user");
			}
		});
		await session.prompt("trigger compaction");
		expect(drained).toBe(true);
		expect(cleared).toEqual({ steering: [], followUp: [] });
		const content = persistedUserContent(harness, "diagram");
		expect((content[0] as TextContent).text).toContain("original 600x4000, displayed at 300x2000");
		expect(faux.contexts.at(-1)?.messages.at(-1)).toMatchObject({ role: "user", content });
	});

	it.each([
		{ queue: "steering", origin: "human" },
		{ queue: "followUp", origin: "human" },
		{ queue: "steering", origin: "automation" },
	] as const)(
		"recovers selected $queue on Escape only if sent by a human ($origin, PSA-330, PIF-494)",
		async ({ queue, origin }) => {
			harness = await createHarness({
				contextWindow: 10_000,
				settings: { compaction: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 } },
				responses: ["earlier", { text: "parent", usage: { input: 9_500 } }, "summary", "finished"],
			});
			const { session, faux } = harness;
			const image: ImageContent = { type: "image", data: createPng(600, 4000), mimeType: "image/png" };
			session.setSteeringMode("one-at-a-time");
			session.setFollowUpMode("one-at-a-time");
			await session.prompt("seed");
			session.agent.subscribe(async (event) => {
				if (event.type !== "turn_end" || faux.callCount !== 2) return;
				if (queue === "steering") {
					await session.steer("diagram", [image], { origin: { kind: origin } });
					await session.steer("editable");
				} else {
					await session.followUp("diagram", [image]);
					await session.followUp("editable");
				}
			});
			let stop: Promise<void> | undefined;
			let sent: QueuedPrompt[] = [];
			let draft: QueuedPrompt[] = [];
			const unsubscribe = session.subscribe((event) => {
				if (event.type !== "compaction_start" || event.reason !== "threshold") return;
				sent = session.getSubmittedSteeringPrompts();
				draft = session.getQueuedUserPrompts()[queue].filter((prompt) => prompt.origin?.kind === "human");
				session.clearQueue("user");
				stop = session.abort((restored) => draft.unshift(...restored));
			});
			await session.prompt("trigger compaction");
			expect(stop).toBeDefined();
			await stop;
			unsubscribe();
			expect(sent).toEqual([]);
			if (origin === "automation") {
				expect(draft.map(({ text }) => text)).toEqual(["editable"]);
				expect(session.getQueuedUserPrompts().steering).toEqual([
					{ text: "diagram", images: [image], origin: { kind: "automation" } },
				]);
				await session.prompt("resume");
				expect(persistedUserContent(harness, "diagram").filter(({ type }) => type === "image")).toHaveLength(1);
				expect(session.getQueuedUserPrompts().steering).toEqual([]);
				return;
			}
			expect(draft.map(({ text }) => text)).toEqual(["diagram", "editable"]);
			expect(draft[0]?.attachments ?? draft[0]?.images).toEqual([image]);
			expect(session.getQueuedUserPrompts()).toEqual({ steering: [], followUp: [] });
			expect(session.pendingMessageCount).toBe(0);

			const edited = draft.map(({ text }, index) => (index === 1 ? "revised" : text)).join("\n\n");
			await session.prompt(edited, {
				attachments: draft.flatMap((prompt) => prompt.attachments ?? prompt.images ?? []),
			});
			const content = persistedUserContent(harness, "diagram");
			expect(content[0]).toMatchObject({ type: "text", text: expect.stringContaining("diagram\n\nrevised") });
			expect(content.filter(({ type }) => type === "image")).toHaveLength(1);
			expect(faux.contexts.at(-1)?.messages.at(-1)).toMatchObject({ role: "user", content });
		},
	);

	// Regression test for #11738: queued messages skipped the image resize idle prompts get.
	it("resizes images in steering, follow-up, and streaming prompt messages", async () => {
		harness = await createHarness({ responses: [{ text: "first", delayMs: 300 }, "second", "third", "fourth"] });
		const image: ImageContent = { type: "image", data: createPng(1200, 9000), mimeType: "image/png" };

		const run = harness.session.prompt("idle");
		await waitFor(() => harness!.session.isStreaming);
		await harness.session.steer("steer", [image]);
		await harness.session.followUp("follow up", [image]);
		await harness.session.prompt("streaming prompt", { images: [image], streamingBehavior: "followUp" });
		await run;
		await waitFor(() => !harness!.session.isStreaming && harness!.faux.callCount >= 4);

		for (const text of ["steer", "follow up", "streaming prompt"]) {
			const content = persistedUserContent(harness, text);
			const images = content.filter((block): block is ImageContent => block.type === "image");
			expect(images).toHaveLength(1);
			expect(images[0].data).not.toBe(image.data);
			expect((content[0] as TextContent).text).toContain("original 1200x9000, displayed at 267x2000");
		}
		const sentImages = harness.faux.contexts
			.flatMap((context) => context.messages)
			.flatMap((message): readonly { type: string }[] =>
				typeof message.content === "string" ? [] : message.content,
			)
			.filter((block): block is ImageContent => block.type === "image");
		expect(sentImages.length).toBeGreaterThan(0);
		expect(sentImages.some((block) => block.data === image.data)).toBe(false);
		expect(harness.session.pendingMessageCount).toBe(0);
	});
});
