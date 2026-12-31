// Mention expansion and media stored in the conversation or held in the inbox until placement.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { BACKGROUND_CONTEXT as context, defineFacet, obj, withCancel } from "@earendil-works/pi-roam/v1";
import { defineMentionType } from "@earendil-works/pi-roam/v1/mentions";
import {
	type Conversation,
	defineExtension,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	hook,
	InboxDoc,
	isStoredMedia,
	MEDIA_INLINE_MAX_BYTES,
	type MediaBlobStore,
	type PersistedContent,
	ROOT_CONVERSATION_ID,
	ToolTask,
} from "@earendil-works/pi-roam/v1/worker";
import { defined } from "../../../test/defined.ts";
import { eventually } from "../../../test/until.ts";
import { type ExpandedMention, INPUT_ENTRY } from "../contract.ts";
import { HarnessPlugins, type OpenHarness } from "../contract.worker.ts";
import { defineTool } from "../harness-part.ts";
import { READY_MS } from "../runtime.ts";
import { runtimeTools } from "./runtime-tools.ts";
import {
	extensions,
	runtimeWorlds,
	Sleeper,
	scheduling,
	settled,
	testNames,
	transcript,
	turn,
} from "./runtime-world.ts";
import {
	FAUX,
	type HarnessWorld,
	holdingOf,
	ModelProviderKind,
	PROVIDER,
	partFacet,
	SENDER,
	SETTINGS,
} from "./world.ts";

const openWorlds = runtimeWorlds();
const Note = defineMentionType("test.note", obj({}));

/** A mention with its expansion: one text block between its tags, or `content` instead. */
function expansionOf(
	label: string,
	content: ExpandedMention["content"] = [{ type: "text", text: `about ${label}` }],
): ExpandedMention {
	return {
		mention: {
			type: Note.name,
			subject: {},
			label,
			at: 0,
			end: label.length + 1,
			outcome: "expanded",
		},
		content,
	};
}

/** The blocks of the main conversation's last input, as the model reads them. */
async function lastInput(harness: OpenHarness): Promise<readonly PersistedContent[]> {
	const root = await harness.durable.root(context);
	const inputs = (await root.entries({ order: "ascending" }, 100, undefined, context)).items.filter(
		({ kind }) => kind === INPUT_ENTRY,
	);
	const message = defined(defined(inputs.at(-1)?.model)[0]);
	assert.equal(message.role, "user");
	const { content } = message;
	assert.ok(typeof content !== "string");
	return content;
}

/** Raw bytes of a persisted image part (inline base64 or deferred blobRef). */
async function persistedImageBytes(
	part: Extract<PersistedContent, { type: "image" }>,
	media: MediaBlobStore,
): Promise<Buffer> {
	if (isStoredMedia(part)) {
		const bytes = await media.read(part.blobRef);
		assert.ok(bytes !== undefined, `expected blob ${part.blobRef}`);
		return Buffer.from(bytes);
	}
	return Buffer.from(part.data, "base64");
}

// Astra, ERNDL-1496 review round 1 (must 6): a send waited for readiness, then for the mentions' own 10 s, then for
// readiness again; and an expansion could read the session before any holding.
const suites: Promise<void>[] = [];
suites.push(
	describe("a send's mentions", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("are expanded once, after the one readiness, with the ready bound as the send's one deadline", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, { settings: SETTINGS });
				const harness = await world.harness(context);
				FAUX.setResponses([fauxAssistantMessage("ok")]);
				const calls: { at: number; deadline: number; session: boolean }[] = [];
				// Advance just the wall clock between the submit and the give. Its deadline must start at the submit.
				const started = Date.now();
				t.mock.timers.enable({ apis: ["Date"], now: started });
				const submitting = harness.submit(
					undefined,
					{
						text: "@Plan",
						requestId: "r-mentions",
						author: SENDER,
						mentions: async (deadline) => {
							calls.push({ at: Date.now(), deadline, session: harness.objects !== undefined });
							return { text: "@Plan", mentions: [expansionOf("Plan")] };
						},
					},
					context,
				);
				t.mock.timers.tick(200);
				await turn();
				assert.equal(calls.length, 0, "not before the holding came");
				world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER] }));
				await submitting;
				t.mock.timers.reset();
				assert.equal(calls.length, 1);
				assert.ok(defined(calls[0]).session, "the session is there once a holding was applied");
				assert.equal(
					defined(calls[0]).deadline,
					started + READY_MS,
					"the deadline is the ready bound from the call",
				);
				assert.deepEqual(
					(await lastInput(harness)).slice(1).map((part) => (part.type === "text" ? part.text : undefined)),
					["@Plan", "about Plan"],
				);
			}),
		);

		cases.push(
			it("with no holding in time: expanded at the deadline, with no session to read", async (t) => {
				const { harnessWorld } = openWorlds(t);
				let world: HarnessWorld;
				const reported = t.mock.method(console, "error", () => {});
				try {
					world = await harnessWorld(context, { settings: SETTINGS });
					const harness = await world.harness(context);
					// The worker is open, no work running. Only the submit arms a timer here: the ready bound
					// (timed below in "bounds the whole wait"). Restore the clock before the worker closes.
					t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
					const seen: { late: boolean; session: boolean }[] = [];
					const submitting = harness.submit(
						undefined,
						{
							text: "@Plan",
							requestId: "r-absent",
							author: SENDER,
							mentions: async (deadline) => {
								seen.push({ late: deadline <= Date.now(), session: harness.objects !== undefined });
								return { text: "@Plan", mentions: [expansionOf("Plan", [{ type: "text", text: "nothing" }])] };
							},
						},
						context,
					);
					t.mock.timers.tick(READY_MS);
					await submitting;
					t.mock.timers.reset();
					assert.deepEqual(seen, [{ late: true, session: false }]);
					assert.ok(reported.mock.callCount() > 0, "the missing holding is reported");
				} finally {
					t.mock.restoreAll();
				}
			}),
		);

		cases.push(
			it("a cancelled send places nothing: the expansion's context ends with it", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
				});
				const harness = await world.harness(context);
				const gone = new Error("the person went");
				const { context: cancelled, cancel } = withCancel(context);
				let ended = false;
				const submitting = harness.submit(
					undefined,
					{
						text: "@Plan",
						requestId: "r-cancelled",
						author: SENDER,
						mentions: (_deadline, ctx) =>
							new Promise((_resolve, reject) => {
								ctx.abortSignal?.addEventListener("abort", () => {
									ended = true;
									reject(gone);
								});
								cancel(gone);
							}),
					},
					cancelled,
				);
				await assert.rejects(submitting, (error) => error === gone);
				assert.ok(ended);
				const root = await harness.durable.root(context);
				const inputs = (await root.entries({ order: "ascending" }, 100, undefined, context)).items.filter(
					({ kind }) => kind === INPUT_ENTRY,
				);
				assert.deepEqual(inputs, []);
			}),
		);

		cases.push(
			it("may answer another text than was typed, and the model gets that text", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
				});
				const harness = await world.harness(context);
				FAUX.setResponses([fauxAssistantMessage("ok")]);
				await harness.submit(
					undefined,
					{
						text: "/review @Plan",
						requestId: "r-rewritten",
						author: SENDER,
						mentions: async () => {
							const plan = expansionOf("Plan");
							return {
								text: "Review the diff. then @Plan",
								mentions: [{ ...plan, mention: { ...plan.mention, at: 22, end: 27 } }],
							};
						},
					},
					context,
				);
				assert.deepEqual(
					(await lastInput(harness)).slice(1).map((part) => (part.type === "text" ? part.text : undefined)),
					["Review the diff. then @Plan", "about Plan"],
				);
			}),
		);
		await Promise.all(cases);
	}),
);

/** A tool that returns a 3000x2000 PNG (and a damaged one). */
const Screens = testNames.thing("screens", { version: 1, ticks: {}, input: obj({}) });
const shot = defineTool({
	name: "screens_shot",
	direct: true,
	description: "Takes a screenshot.",
	parameters: obj({}),
	execute: async () => ({
		output: [
			{ type: "image", data: png(3000, 2000).toString("base64"), mimeType: "image/png" },
			{ type: "image", data: Buffer.from("not a png").toString("base64"), mimeType: "image/png" },
		],
	}),
});

suites.push(
	describe("images", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("fits a tool result's images before they are stored, leaving a damaged one out with a note", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Screens.name]: [] }),
					settings: SETTINGS,
					facets: [partFacet("test.screens", Screens, () => ({ tools: [shot] }))],
				});
				const harness = await world.harness(context);
				FAUX.setResponses([
					fauxAssistantMessage([fauxToolCall("screens_shot", {})], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("ok")]),
				]);
				const id = await harness.submit(undefined, { text: "shoot", requestId: "r2", author: SENDER }, context);
				assert.equal((await defined(await harness.durable.submission(id, context)).wait(context)).status, "done");
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				const { messages } = await root.context(context);
				const result = messages.find((message) => message.role === "toolResult");
				assert.ok(result);
				const images = result.content.filter((part) => part.type === "image");
				assert.equal(images.length, 1);
				const [width, height] = pngSize(await persistedImageBytes(defined(images[0]), harness.media));
				assert.ok(width <= 2000 && height <= 2000, `${width}x${height}`);
				// What changed is said in the info diagnostic (code `image`), the damaged image's note included.
				const notes = result.content.filter((part) => part.type === "text").map(({ text }) => text);
				assert.ok(
					notes.some((text) => /\[info\].*cannot be prepared/s.test(text)),
					notes.join("\n"),
				);
			}),
		);

		// Astra and Opus, ERNDL-1496 review round 1 (must 5): a mention's images were stored as its type gave them.
		for (const autoResize of [true, false]) {
			cases.push(
				it(`normalizes a mention's images before storage with autoResize = ${autoResize}`, async (t) => {
					const { harnessWorld } = openWorlds(t);
					const world = await harnessWorld(context, {
						holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
						settings: { ...SETTINGS, images: { autoResize } },
					});
					const harness = await world.harness(context);
					FAUX.setResponses([fauxAssistantMessage("ok")]);
					const big = png(3000, 2000).toString("base64");
					await harness.submit(
						undefined,
						{
							text: "@Shot",
							requestId: "r-image",
							author: SENDER,
							mentions: async () => ({
								text: "@Shot",
								mentions: [
									expansionOf("Shot", [
										{ type: "image", data: big, mimeType: "image/png" },
										{
											type: "image",
											data: Buffer.from("not a png").toString("base64"),
											mimeType: "image/png",
										},
									]),
								],
							}),
						},
						context,
					);
					const blocks = (await lastInput(harness)).slice(2);
					const images = blocks.filter((part) => part.type === "image");
					assert.equal(images.length, 1, "the damaged image left out");
					const [width, height] = pngSize(await persistedImageBytes(defined(images[0]), harness.media));
					if (autoResize) {
						assert.ok(width <= 2000 && height <= 2000, `${width}x${height}`);
					} else {
						assert.deepEqual([width, height], [3000, 2000]);
					}
					assert.ok(
						blocks.some((part) => part.type === "text" && part.text.includes("cannot be prepared")),
						JSON.stringify(blocks.map((part) => (part.type === "text" ? part.text : part.type))),
					);
				}),
			);
		}

		cases.push(
			it("leaves a nested call's image to its program, fits a subagent's and an always-installed hook's", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const nested = defineTool({
					name: "screens_nested",
					direct: true,
					description: "Takes a screenshot through another tool.",
					parameters: obj({}),
					execute: async (_args, api, ctx) => {
						const run = await api.executeTool("screens_shot", {}, ctx);
						assert.ok(Array.isArray(run.structuredOutput));
						const first: unknown = run.structuredOutput[0];
						assert.ok(
							typeof first === "object" && first !== null && "data" in first && typeof first.data === "string",
						);
						return {
							output: [{ type: "text", text: pngSize(Buffer.from(first.data, "base64")).join("x") }],
						};
					},
				});
				const plain = defineTool({
					name: "screens_plain",
					direct: true,
					description: "Answers text.",
					parameters: obj({}),
					execute: async () => ({ output: [{ type: "text", text: "plain" }] }),
				});
				const hooked = defineFacet((_host, self) =>
					self.contribute(HarnessPlugins, [
						defineExtension({
							name: "test.hooked",
							tasks: [Sleeper],
							hooks: [
								hook(ToolTask, {
									afterTool: (call, result) =>
										call.name === "screens_plain"
											? {
													...result,
													output: [
														{
															type: "image",
															data: png(3000, 2000).toString("base64"),
															mimeType: "image/png",
														},
													],
												}
											: undefined,
								}),
							],
						}),
					]),
				);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Screens.name]: [] }),
					settings: SETTINGS,
					facets: [
						partFacet("test.screens", Screens, () => ({ tools: [shot, nested, plain] })),
						{ name: "test.hooked", facet: hooked },
					],
				});
				const harness = await world.harness(context);
				await eventually(
					() => scheduling(defined(world)),
					(state) => state === "running",
				);
				const calling = (tool: string) => [
					fauxAssistantMessage([fauxToolCall(tool, {})], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("ok")]),
				];
				FAUX.setResponses([...calling("screens_nested"), ...calling("screens_plain")]);
				assert.equal(
					await settled(
						harness,
						await harness.submit(undefined, { text: "n", requestId: "r-n", author: SENDER }, context),
					),
					"done",
				);
				assert.equal(
					await settled(
						harness,
						await harness.submit(undefined, { text: "p", requestId: "r-p", author: SENDER }, context),
					),
					"done",
				);
				const { results } = await transcript(harness);
				assert.equal(results[0], "3000x2000");
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				assert.ok(await fittedImage(root, "screens_plain", harness.media));
				const child = await harness.durable.commit(async (tx) => {
					const owner = await tx.createTask(Sleeper, null, {
						ownership: { kind: "conversation" },
						conversationId: ROOT_CONVERSATION_ID,
					});
					return (await tx.createConversation({ ownership: { kind: "task", taskId: owner } })).id;
				}, context);
				const subagent = defined(await harness.durable.conversation(child, context));
				FAUX.setResponses(calling("screens_shot"));
				const id = (await subagent.submit({ type: "input", content: "shoot", requestId: "r-sub" }, context)).id;
				assert.equal(await settled(harness, id), "done");
				assert.ok(await fittedImage(subagent, "screens_shot", harness.media));
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("multimodal media ingestion", async () => {
		const cases: Promise<void>[] = [];
		const wav = (payloadBytes: number): Buffer => {
			const buf = Buffer.alloc(12 + payloadBytes);
			buf.write("RIFF", 0, "latin1");
			buf.writeUInt32LE(4 + payloadBytes, 4);
			buf.write("WAVE", 8, "latin1");
			return buf;
		};
		const pdf = Buffer.from("%PDF-1.4\n% test document\n%%EOF\n", "latin1");
		const mp4 = Buffer.from([0, 0, 0, 20, ...Buffer.from("ftypisom"), 0, 0, 0, 0, ...Buffer.from("isom")]);

		cases.push(
			it("externalizes PDF, video, and large audio into Durable MediaBlobStore while preserving small inline audio", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
				});
				const harness = await world.harness(context);
				const smallAudio = wav(32);
				const largeAudio = wav(MEDIA_INLINE_MAX_BYTES + 2048);
				FAUX.setResponses([fauxAssistantMessage("ok")]);
				const id = await harness.submit(
					undefined,
					{
						text: "@files",
						requestId: "r-media-ingest",
						author: SENDER,
						mentions: async () => ({
							text: "@files",
							mentions: [
								expansionOf("files", [
									{
										type: "document",
										filename: "plan.pdf",
										data: pdf.toString("base64"),
										mimeType: "application/pdf",
									},
									{ type: "video", filename: "demo.mp4", data: mp4.toString("base64"), mimeType: "video/mp4" },
									{
										type: "audio",
										filename: "long.wav",
										data: largeAudio.toString("base64"),
										mimeType: "audio/wav",
									},
									{
										type: "audio",
										filename: "ping.wav",
										data: smallAudio.toString("base64"),
										mimeType: "audio/wav",
									},
								]),
							],
						}),
					},
					context,
				);
				assert.equal(await settled(harness, id), "done");
				const blocks = (await lastInput(harness)).slice(2);
				assert.equal(blocks.length, 4);
				const docPart = defined(blocks[0]);
				const videoPart = defined(blocks[1]);
				const bigAudioPart = defined(blocks[2]);
				const smallAudioPart = defined(blocks[3]);
				assert.ok(docPart.type === "document" && isStoredMedia(docPart));
				assert.equal(docPart.filename, "plan.pdf");
				assert.deepEqual(await harness.media.read(docPart.blobRef), new Uint8Array(pdf));
				assert.equal((await harness.media.verify(docPart.blobRef)).kind, "present");

				assert.ok(videoPart.type === "video" && isStoredMedia(videoPart));
				assert.equal(videoPart.filename, "demo.mp4");
				assert.equal((await harness.media.stat(videoPart.blobRef))?.filename, "demo.mp4");
				assert.deepEqual(await harness.media.read(videoPart.blobRef), new Uint8Array(mp4));

				assert.ok(bigAudioPart.type === "audio" && isStoredMedia(bigAudioPart));
				assert.equal(bigAudioPart.filename, "long.wav");
				assert.equal((await harness.media.stat(bigAudioPart.blobRef))?.filename, "long.wav");
				assert.deepEqual(await harness.media.read(bigAudioPart.blobRef), new Uint8Array(largeAudio));

				assert.ok(smallAudioPart.type === "audio" && !isStoredMedia(smallAudioPart));
				assert.equal(smallAudioPart.filename, "ping.wav");
				assert.equal(smallAudioPart.data, smallAudio.toString("base64"));
			}),
		);

		cases.push(
			it("stores queued attachments as deferred blob refs in InboxDoc and survives withdrawal and placement", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const work = runtimeTools(harnessWorld);
				const world = await work.open();
				const harness = await world.harness(context);
				const running = await work.submit(harness, "r-busy-run");
				await work.entered();

				const queuedWithdrawn = await harness.submit(
					undefined,
					{
						text: "@drop",
						requestId: "r-queued-drop",
						author: SENDER,
						whenBusy: "followUp",
						mentions: async () => ({
							text: "@drop",
							mentions: [
								expansionOf("drop", [
									{
										type: "document",
										filename: "drop.pdf",
										data: pdf.toString("base64"),
										mimeType: "application/pdf",
									},
								]),
							],
						}),
					},
					context,
				);
				const queuedKept = await harness.submit(
					undefined,
					{
						text: "@keep",
						requestId: "r-queued-keep",
						author: SENDER,
						whenBusy: "followUp",
						mentions: async () => ({
							text: "@keep",
							mentions: [
								expansionOf("keep", [{ type: "video", data: mp4.toString("base64"), mimeType: "video/mp4" }]),
							],
						}),
					},
					context,
				);

				const { dropPart, keepPart } = await harness.durable.commit(async (tx) => {
					const inbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
					const dropItem = inbox.items.find((item) => item.id === queuedWithdrawn);
					const keepItem = inbox.items.find((item) => item.id === queuedKept);
					assert.ok(dropItem !== undefined && dropItem.mode !== "write" && Array.isArray(dropItem.content));
					assert.ok(keepItem !== undefined && keepItem.mode !== "write" && Array.isArray(keepItem.content));
					return {
						dropPart: { ...dropItem.content[2] },
						keepPart: { ...keepItem.content[2] },
					};
				}, context);
				assert.ok(
					dropPart.type === "document" && isStoredMedia(dropPart),
					"queued PDF stored as blobRef, not base64",
				);
				assert.ok(
					keepPart.type === "video" && isStoredMedia(keepPart),
					"queued video stored as blobRef, not base64",
				);
				assert.deepEqual(await harness.media.read(dropPart.blobRef), new Uint8Array(pdf));

				// Withdraw the first queued attachment; keep the second through placement.
				assert.equal(
					await harness.durable.abortSubmission(queuedWithdrawn, context, ROOT_CONVERSATION_ID),
					"aborted",
				);
				FAUX.setResponses([fauxAssistantMessage("run done"), fauxAssistantMessage("kept done")]);
				work.release();
				assert.equal(await settled(harness, running), "done");
				assert.equal(await settled(harness, queuedKept), "done");
				const committed = defined((await lastInput(harness))[2]);
				assert.ok(committed.type === "video" && isStoredMedia(committed));
				assert.equal(committed.blobRef, keepPart.blobRef);
				assert.deepEqual(await harness.media.read(committed.blobRef), new Uint8Array(mp4));
			}),
		);
		await Promise.all(cases);
	}),
);

/** Whether `conversation`'s result of tool `name` carries one image, fitted within 2000x2000. */
async function fittedImage(conversation: Conversation, name: string, media: MediaBlobStore): Promise<boolean> {
	const { messages } = await conversation.context(context);
	const result = messages.find((message) => message.role === "toolResult" && message.toolName === name);
	if (result?.role !== "toolResult") {
		return false;
	}
	const images = result.content.filter((part) => part.type === "image");
	const [width, height] = images.length === 1 ? pngSize(await persistedImageBytes(defined(images[0]), media)) : [0, 0];
	return width > 0 && width <= 2000 && height <= 2000;
}

suites.push(
	describe("images from kind hooks", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("fit an image a kind's afterTool returns, as every other tool result's", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Shots = testNames.thing("shots", { version: 1, ticks: {}, input: obj({}) });
				const plain = defineTool({
					name: "shots_plain",
					direct: true,
					description: "Answers text.",
					parameters: obj({}),
					execute: async () => ({ output: [{ type: "text", text: "plain" }] }),
				});
				const image = [{ type: "image" as const, data: png(3000, 2000).toString("base64"), mimeType: "image/png" }];
				const hooks = [hook(ToolTask, { afterTool: (_call, result) => ({ ...result, output: image }) })];
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Shots.name]: [PROVIDER] }),
					settings: SETTINGS,
					facets: [partFacet("test.shots", Shots, () => ({ tools: [plain], hooks }))],
				});
				const harness = await world.harness(context);
				const names = (await extensions(harness)).map(({ name }) => name);
				assert.deepEqual(
					[names.includes("test.shots"), names.at(-1)],
					[true, "fit-images"],
					"image fitting after the kind (and after every kind's)",
				);
				FAUX.setResponses([
					fauxAssistantMessage([fauxToolCall("shots_plain", {})], { stopReason: "toolUse" }),
					fauxAssistantMessage("answered"),
				]);
				assert.equal(
					await settled(
						harness,
						await harness.submit(undefined, { text: "go", requestId: "r-shot", author: SENDER }, context),
					),
					"done",
				);
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				assert.ok(await fittedImage(root, "shots_plain", harness.media), "the hook's image fitted");
			}),
		);
		await Promise.all(cases);
	}),
);

/** A solid grey PNG of `width` x `height`. */
function png(width: number, height: number): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc32(body), body.length + 4);
		return out;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 0, 0, 0, 0], 8); // 8-bit grey
	const row = Buffer.alloc(width + 1, 0x80);
	row[0] = 0;
	const raw = Buffer.concat(Array.from({ length: height }, () => row));
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** A PNG's or JPEG's size from its header. */
function pngSize(bytes: Buffer): [number, number] {
	if (bytes[0] === 0x89) {
		return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
	}
	// JPEG: the first start-of-frame marker holds height, then width.
	for (let i = 2; i < bytes.length; ) {
		const marker = defined(bytes[i + 1]);
		const length = bytes.readUInt16BE(i + 2);
		if (marker >= 0xc0 && marker <= 0xc3) {
			return [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
		}
		i += 2 + length;
	}
	throw new Error("no image size");
}

await Promise.all(suites);
