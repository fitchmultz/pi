// The mentions plugin on a session's worker (ERNDL-1496): a send's mentions expanded as the agent and placed after the
// said text (`Expansion` through `AgentConversation.submit`), and the composer's `check` (`Mentions`). Pins: a sent
// input stores each mention's place in the said text, its block count and outcome, and the model reads the sender
// block, the said text and the expansions in order; every block carries its subject's ids, also one the agent can't
// read, which expands to its ids and no content; a grant withdrawn after `check` expands unavailable; each mention read gets its share of the input's
// bytes (all cut, the input's total within its budget, the blocks' own text counted); a mention past the first 20 is
// `over` with its ids; a mention not read by the send's deadline (10 s from the submit) fails and the rest are
// sent; a type's error is reported and the model reads a fixed reason, a type's `forbidden` is unavailable; text is cut
// by lines across a mention's blocks and by UTF-8 bytes never inside a character; images: one per mention, four per
// input; the counters count the types' expansions and the cuts; a retry with one request id places one input; a
// subject its type refuses refuses the send; a mention of a type the worker doesn't have is `failed` and stored without
// its subject; more than `MENTIONS_MAX` mentions refuse the send; a said text starting with `/` is placed as the slash
// rewrite gives it, its mentions at their new places and numbered in that text's order, also without mentions, and is
// sent as typed when the `/` is not its first character or the rewrite fails (reported); people and agents expand to who they are; the
// `mentions` section is in the prompt; a reload of the plugin's worker facet loses nothing (between sends; during an
// expansion the old facet finishes it, one input, or the send is refused and its expansion cancelled when it never
// ends: nothing placed, nothing left running); `check` answers per mention
// for a holder of Send and refuses a reader, the session's own worker and the server. Thing kinds' mentions through
// the real holding: `things-type.test.ts`. The worker loads the sessions plugin's worker facet as a Pi builds it (its
// `AgentConversation`, its holding and its settings, followed from the agent thing), and a faux model under a test
// model provider thing in the session, chosen as the agent's model.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
	awaitWithContext,
	type Ctx,
	BACKGROUND_CONTEXT as context,
	defineFacet,
	epochNow,
	epochPlus,
	forbidden,
	isChordError,
	num,
	obj,
	type PiRoamPrincipal,
	plugin,
	type SessionId,
	str,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { INPUT_ENTRY, inputMentions } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation, type SendPart } from "@earendil-works/pi-roam/v1/sessions";
import {
	builtInPlugin,
	ids,
	pluginFacet,
	ROOT_CONVERSATION,
	testModelProvider,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import {
	type EntryRecord,
	type ExecutionEnv,
	fauxAssistantMessage,
	fauxProvider,
	isStoredMedia,
	type MediaBlobStore,
	MemoryStorage,
	mediaReader,
} from "@earendil-works/pi-roam/v1/worker";
import {
	type OpenHarness,
	type SessionObjects,
	SessionSettings,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { InMemoryTelemetryContext } from "@earendil-works/pi-telemetry";
import { FAUX_MODELS, FauxModelProvider } from "../../../test/faux-model-provider.ts";
import { type HarnessWorld, harnessWorld } from "../../../test/harness-world.ts";
import { type SessionsServer, sessionsServer, withModels } from "../../../test/sessions-server.ts";
import { eventually } from "../../../test/until.ts";
import { FILE_EXPANDER } from "../../files/file-expansion.ts";
import { defineMentionType, MENTIONS_MAX, type MentionPart, Mentions, PartyMention } from "../contract.ts";
import { Expansion, mentionExpander, type Said, type SlashRewrite, SlashRewrites } from "../contract.worker.ts";
import { cutText, expandAt, INPUT_BUDGET, MENTION_BUDGET, STREAMING_IDLE_MS } from "../expansion.ts";
import { MENTIONS_TEXT } from "../section.ts";
import mentionsWorker from "../worker.ts";

const testNames = plugin("test");

/** A test type the agent reads while its id is in `readable`: its text is `text` (by id), else `note <id>`. */
const NoteMention = defineMentionType(testNames.id("note"), obj({ id: str() }));

/** A test type whose expansion never ends (until its context is cancelled). */
const SlowMention = defineMentionType(testNames.id("slow"), obj({ id: str() }));

/** A test type whose expansion throws `error` (by id): a type's bug, or its `forbidden`. */
const ThrowingMention = defineMentionType(testNames.id("throwing"), obj({ id: str() }));

/** A test type whose expansion waits for the test (`gated`), noting whether its context was cancelled. */
const GatedMention = defineMentionType(testNames.id("gated"), obj({ id: str() }));

/** The gated type's expansions so far, in order: release one, and whether its context was cancelled. */
const gated: { release: () => void; cancelled: boolean }[] = [];

/** A test type giving `count` 1x1 images and `lines` lines in each of two text blocks. */
const BulkMention = defineMentionType(testNames.id("bulk"), obj({ images: num(), lines: num() }));

/** A test type emitting generalized media attachments (`audio`, `video`, `document`) and testing reservation. */
const MediaMention = defineMentionType(
	testNames.id("media"),
	obj({ kind: str(), count: num(), stream: num(), delayMs: num(), fail: num() }),
);

/** A test type simulating active streaming progress via `ExpandAt.touch`. */
const StreamingMention = defineMentionType(
	testNames.id("streaming"),
	obj({ ticks: num(), intervalMs: num(), stallAfterTouch: num(), reserve: num() }),
);

/** A test type that delegates to `FILE_EXPANDER`, serving MIME-sniff bytes and then stalling inside `putReader`. */
const StalledFileMention = defineMentionType(testNames.id("stalled-file"), obj({ id: str() }));

/** A test type that reserves a slot, stalls until aborted, and then calls late `slot.keep()`. */
const LateKeepMention = defineMentionType(testNames.id("late-keep"), obj({ id: str() }));

let lateKeepInvoked = false;

let mediaPutReaderCalls = 0;
const mediaPutOrder: string[] = [];

/** A 1x1 PNG. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** Minimal PDF payload. */
const MINI_PDF = Buffer.from("%PDF-1.4\n% minimal\n%%EOF\n", "latin1");
/** Minimal WAV payload. */
const MINI_WAV = Buffer.concat([
	Buffer.from("RIFF"),
	Buffer.from([20, 0, 0, 0]),
	Buffer.from("WAVE"),
	Buffer.alloc(16),
]);
/** Minimal MP4 payload. */
const MINI_MP4 = Buffer.from([0, 0, 0, 20, ...Buffer.from("ftypisom"), 0, 0, 0, 0, ...Buffer.from("isom")]);

/** What the test's slash rewrite does with a send (none: it gives nothing), and the texts it was asked about. */
let rewrite: ((said: Said) => Said | undefined) | undefined;
const asked: string[] = [];

/** The test's slash rewrite, as a prompt template's would be. */
const testRewrite: SlashRewrite = async (said) => {
	asked.push(said.text);
	return rewrite?.(said);
};

const readable = new Set<string>();
const texts = new Map<string, string>();
const errors = new Map<string, Error>();

/** A test type naming nothing the agents' tools take. */
const NO_IDS = () => [];

/** The test types on the worker. */
const TYPES = {
	name: "test.mentions",
	facet: defineFacet((_host, self) => {
		mentionExpander(self, NoteMention, {
			ids: ({ id }) => [["note", id]],
			available: ({ id }) => ({ kind: readable.has(id) ? "readable" : "unavailable" }),
			expand: async ({ id }) =>
				readable.has(id)
					? {
							kind: "expanded",
							attributes: [],
							content: [{ type: "text", text: texts.get(id) ?? `note ${id}` }],
						}
					: { kind: "unavailable" },
		});
		mentionExpander(self, SlowMention, {
			ids: NO_IDS,
			available: () => ({ kind: "readable" }),
			expand: (_subject, _at, _budget, ctx) =>
				new Promise((_resolve, reject) =>
					ctx.abortSignal?.addEventListener("abort", () => reject(new Error("cut"))),
				),
		});
		mentionExpander(self, ThrowingMention, {
			ids: NO_IDS,
			available: () => ({ kind: "readable" }),
			expand: async ({ id }) => {
				throw errors.get(id)!;
			},
		});
		mentionExpander(self, GatedMention, {
			ids: NO_IDS,
			available: () => ({ kind: "readable" }),
			expand: (_subject, _at, _budget, ctx) =>
				new Promise((resolve) => {
					const run = {
						release: () =>
							resolve({ kind: "expanded", attributes: [], content: [{ type: "text", text: "gated" }] }),
						cancelled: false,
					};
					ctx.abortSignal?.addEventListener("abort", () => {
						run.cancelled = true;
					});
					gated.push(run);
				}),
		});
		self.contribute(SlashRewrites, testRewrite);
		mentionExpander(self, BulkMention, {
			ids: NO_IDS,
			available: () => ({ kind: "readable" }),
			expand: async ({ images, lines }) => {
				const text = { type: "text", text: Array(lines).fill("l").join("\n") } as const;
				const image = { type: "image", data: PIXEL, mimeType: "image/png" } as const;
				return { kind: "expanded", attributes: [], content: [text, text, ...Array(images).fill(image)] };
			},
		});
		mentionExpander(self, MediaMention, {
			ids: NO_IDS,
			available: () => ({ kind: "readable" }),
			expand: async ({ kind, count, stream, delayMs, fail }, at, _budget, ctx) => {
				if (stream === 1 && delayMs > 0) {
					await awaitWithContext(new Promise((resolve) => setTimeout(resolve, delayMs)), ctx);
				}
				if (stream === 1 || stream === 2) {
					const slot = at.reserveMedia === undefined ? undefined : await at.reserveMedia("document", ctx);
					if (at.reserveMedia !== undefined && slot === undefined) {
						return {
							kind: "expanded",
							attributes: [],
							content: [],
							cut: "a document past this message's attachment limit",
						};
					}
					try {
						if (stream === 2 && delayMs > 0) {
							await awaitWithContext(new Promise((resolve) => setTimeout(resolve, delayMs)), ctx);
						}
						if (at.media === undefined) throw new Error("expected ExpandAt.media");
						mediaPutReaderCalls += 1;
						mediaPutOrder.push(kind);
						if (fail === 1) throw new Error("simulated transfer failure");
						const payload = Buffer.from(`%PDF-1.4\n% ${kind}\n%%EOF\n`, "latin1");
						const stored = await at.media.putReader(mediaReader(payload), payload.length, {
							mimeType: "application/pdf",
							filename: `${kind}.pdf`,
						});
						slot?.keep();
						return {
							kind: "expanded",
							attributes: [],
							content: [
								{
									type: "document",
									filename: `${kind}.pdf`,
									mimeType: stored.mimeType,
									blobRef: stored.ref,
									sha256: stored.sha256,
									size: stored.size,
								},
							],
						};
					} catch (error) {
						slot?.release();
						throw error;
					}
				}
				const block =
					kind === "audio"
						? ({ type: "audio", data: MINI_WAV.toString("base64"), mimeType: "audio/wav" } as const)
						: kind === "video"
							? ({ type: "video", data: MINI_MP4.toString("base64"), mimeType: "video/mp4" } as const)
							: ({
									type: "document",
									filename: "report.pdf",
									data: MINI_PDF.toString("base64"),
									mimeType: "application/pdf",
								} as const);
				return { kind: "expanded", attributes: [], content: Array(count).fill(block) };
			},
		});
		mentionExpander(self, StreamingMention, {
			ids: NO_IDS,
			available: () => ({ kind: "readable" }),
			expand: async ({ ticks, intervalMs, stallAfterTouch, reserve }, at, _budget, ctx) => {
				const slot =
					reserve === 1 && at.reserveMedia !== undefined ? await at.reserveMedia("video", ctx) : undefined;
				if (reserve === 1 && at.reserveMedia !== undefined && slot === undefined) {
					return { kind: "expanded", attributes: [], content: [], cut: "past limit" };
				}
				try {
					if (stallAfterTouch === 1) {
						at.touch?.();
						await new Promise<never>((_resolve, reject) =>
							ctx.abortSignal?.addEventListener("abort", () => reject(new Error("stalled"))),
						);
					}
					for (let i = 0; i < ticks; i++) {
						await awaitWithContext(new Promise((resolve) => setTimeout(resolve, intervalMs)), ctx);
						at.touch?.();
					}
					slot?.keep();
					return {
						kind: "expanded",
						attributes: [],
						content:
							reserve === 1
								? [{ type: "video", data: MINI_MP4.toString("base64"), mimeType: "video/mp4" }]
								: [{ type: "text", text: `streamed ${ticks}` }],
					};
				} catch (error) {
					slot?.release();
					throw error;
				}
			},
		});
		mentionExpander(self, StalledFileMention, {
			ids: NO_IDS,
			available: () => ({ kind: "readable" }),
			expand: async (_subject, at, budget, ctx) => {
				const machine = ids.thing("stall-machine") as Parameters<typeof FILE_EXPANDER.expand>[0]["machine"];
				const fileSize = 300 * 1024;
				let reads = 0;
				const stallEnv = {
					canonicalPath: async (p: string) => ({ ok: true as const, value: p }),
					fileInfo: async () => ({ ok: true as const, value: { kind: "file" as const, size: fileSize } }),
					openBinaryReader: async () => ({
						ok: true as const,
						value: {
							info: async () => ({ ok: true as const, value: { size: fileSize } }),
							read: async (offset: number, length: number, readCtx: typeof ctx) => {
								reads += 1;
								// First read is pre-reservation MIME sniffing; succeed immediately so reserveMedia runs.
								if (reads === 1 && offset === 0) {
									return { ok: true as const, value: MINI_MP4.subarray(0, Math.min(length, MINI_MP4.length)) };
								}
								// Stall on the first putReader chunk read until cancelled.
								return await new Promise<never>((_resolve, reject) =>
									readCtx.abortSignal?.addEventListener("abort", () => reject(new Error("aborted"))),
								);
							},
							close: async () => ({ ok: true as const, value: undefined }),
						},
					}),
				} as unknown as ExecutionEnv;
				return FILE_EXPANDER.expand(
					{ machine, path: "/recording.mp4" },
					{
						...at,
						tools: async () => ({ location: { machine, folder: ids.folder("/") }, env: stallEnv }),
					},
					budget,
					ctx,
				);
			},
		});
		mentionExpander(self, LateKeepMention, {
			ids: NO_IDS,
			available: () => ({ kind: "readable" }),
			expand: async (_subject, at, _budget, ctx) => {
				const slot = at.reserveMedia === undefined ? undefined : await at.reserveMedia("document", ctx);
				await new Promise<void>((resolve) => {
					ctx.abortSignal?.addEventListener("abort", () => {
						// Call slot.keep() both immediately on abort and again after settle() runs.
						slot?.keep();
						lateKeepInvoked = true;
						setTimeout(() => slot?.keep(), 5);
						resolve();
					});
				});
				throw new Error("aborted after late keep");
			},
		});
	}),
};

/** How long a send waits for its mentions' reads: the harness's readiness bound, `READY_MS` (target-api §6), 10 s. */
const READY_MS = 10_000;

/** The mentions plugin as a worker loads it. */
const MENTIONS = { name: "pi.mentions", facet: mentionsWorker };

let s: SessionsServer;
let w: HarnessWorld;
let session: SessionId;
let telemetry: InMemoryTelemetryContext;
/** The faux model the agent's model provider thing gives: its answers the test sets. */
let faux: ReturnType<typeof fauxProvider>;

beforeEach(async () => {
	readable.clear();
	texts.clear();
	errors.clear();
	gated.length = 0;
	rewrite = undefined;
	asked.length = 0;
	mediaPutReaderCalls = 0;
	mediaPutOrder.length = 0;
	lateKeepInvoked = false;
	s = await sessionsServer(context, await withModels(context));
	session = await s.session("Robot");
	// A test model provider thing in the session (its agents hold it), chosen as the agent's model by an Editor.
	const ann = await s.n.person("Ann");
	const provider = await testModelProvider(s.n, { workspace: session, by: ann }, context);
	faux = fauxProvider({ provider, models: [{ id: FAUX_MODELS[0]!.id, input: ["text", "image"] }] });
	const model = { provider, model: FAUX_MODELS[0]!.id, thinking: "off" } as const;
	await s.n.holding(ann, session, await s.agentOf(session), (agent, ctx) => agent.setModel!({ model }, ctx));
	/** The provider thing's part on the worker: the faux model while the agent holds it. */
	const models = defineFacet((_host, self) =>
		thingHarness(self, FauxModelProvider, (things) =>
			things.some(({ thing }) => thing === provider) ? { providers: [faux.provider] } : {},
		),
	);
	telemetry = new InMemoryTelemetryContext();
	w = await harnessWorld(context, {
		standIn: false,
		session,
		server: s.n.host,
		facets: [
			await pluginFacet(builtInPlugin("sessions"), "worker", context),
			{ name: "test.models", facet: models },
			MENTIONS,
			TYPES,
		],
		telemetry,
	});
	// The send waits for the model the agent thing chose to reach the worker's settings.
	await until(
		await w.host.registry(SessionSettings, context),
		(settings) => settings?.known === true && settings.model?.provider === provider,
		within("the agent's model", context),
	);
});

afterEach(async () => {
	await w.close(context);
	await s.close();
});

/** Runs `fn` as `principal`, in a call scope on the worker. */
function as<T>(principal: PiRoamPrincipal, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return w.host.root(fn, context, { principal });
}

/** A mention of `type` naming `subject`, labelled `label`. */
const mention = (type: { readonly name: string }, subject: unknown, label: string): MentionPart => ({
	kind: "mention",
	// A thing kind's mention type is named as the kind (`thingMention`): the same text, another brand.
	type: type.name as MentionPart["type"],
	subject,
	label,
});

/** Sends `parts` as `principal` with request id `requestId`; the input entry the main conversation got last. */
async function send(principal: PiRoamPrincipal, parts: SendPart[], requestId: string = uuidv7()): Promise<EntryRecord> {
	faux.setResponses([fauxAssistantMessage("ok")]);
	await as(principal, async (ctx) => {
		const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_CONVERSATION }), "send");
		await feed!.submit({ parts, whenBusy: "steer", requestId }, ctx);
	});
	const harness = await w.harness(context);
	await harness.durable.waitForIdle(context);
	const root = await harness.durable.root(context);
	const inputs = (await root.entries({ order: "ascending" }, 100, undefined, context)).items.filter(
		({ kind }) => kind === INPUT_ENTRY,
	);
	return inputs.at(-1)!;
}

/** The text blocks of `entry`'s user message (an image as `image`). */
const blocks = (entry: EntryRecord) =>
	(entry.model![0]!.content as readonly { type: string; text?: string }[]).map((block) => block.text ?? block.type);

/** What counter `name` (`pi.mentions.<name>`) counted on the worker. */
const counted = (name: string): number =>
	telemetry
		.getMetrics()
		.filter((metric) => metric.name === `pi.mentions.${name}`)
		.reduce((sum, metric) => sum + metric.value, 0);

/** UTF-8 bytes of `text`. */
const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

describe("a send's mentions", () => {
	it("are stored with their places and block counts; the model reads sender, said text, then expansions in order", async () => {
		const ann = await s.n.person("Ann");
		readable.add("n1");
		const input = await send(ann, [
			mention(NoteMention, { id: "n1" }, "Plan"),
			" and ",
			mention(PartyMention, { kind: "person", person: ann.person }, "Ann"),
		]);
		assert.deepEqual(blocks(input), [
			`<sender kind="person" person="${ann.person}" name="Ann"/>`,
			"@Plan and @Ann",
			'<mention n="1" type="test__note" note="n1" label="Plan">',
			"note n1",
			"</mention>",
			`<mention n="2" type="pi__mentions__party" person="${ann.person}" label="Ann"/>`,
		]);
		assert.deepEqual(
			inputMentions(input).map(({ type, label, at, end, blocks, outcome }) => [
				type,
				label,
				at,
				end,
				blocks,
				outcome,
			]),
			[
				["test.note", "Plan", 0, 5, 3, "expanded"],
				["pi.mentions.party", "Ann", 10, 14, 1, "expanded"],
			],
			"each mention's place, block count and outcome",
		);
	});

	it("a mention the agent can't read carries its ids and no content", async () => {
		const ann = await s.n.person("Ann");
		texts.set("secret", "the secret text");
		const input = await send(ann, ["see ", mention(NoteMention, { id: "secret" }, "Q3 plan")]);
		assert.deepEqual(blocks(input).slice(2), [
			'<mention n="1" type="test__note" note="secret" label="Q3 plan" available="false" reason="this session\'s agents may not read it; a person can give them a role where it is"/>',
		]);
		assert.ok(!JSON.stringify(input.model).includes("the secret text"), "its text never reaches the model");
		assert.equal(inputMentions(input)[0]?.outcome, "unavailable");
	});

	it("a grant withdrawn after the check expands unavailable", async () => {
		const ann = await s.n.person("Ann");
		readable.add("n1");
		const checked = await as(ann, async (ctx) =>
			withTicks(await ctx.get(Mentions, { session, conversation: ROOT_CONVERSATION }), "send")!.check(
				{ mentions: [{ type: NoteMention.name, subject: { id: "n1" } }] },
				ctx,
			),
		);
		assert.deepEqual(checked, ["readable"]);
		readable.delete("n1");
		const input = await send(ann, [mention(NoteMention, { id: "n1" }, "Plan")]);
		assert.equal(inputMentions(input)[0]?.outcome, "unavailable");
	});

	it("each mention read gets its share of the input's bytes: all cut, with ids, within the input's total", async () => {
		const ann = await s.n.person("Ann");
		for (const id of ["a", "b", "c", "d", "e"]) {
			readable.add(id);
			texts.set(id, "x".repeat(MENTION_BUDGET.bytes + 10));
		}
		const parts = ["a", "b", "c", "d", "e"].flatMap((id) => [mention(NoteMention, { id }, id), " "]);
		const input = await send(ann, parts);
		assert.deepEqual(
			inputMentions(input).map(({ outcome }) => outcome),
			["cut", "cut", "cut", "cut", "cut"],
			"five share the input's 200 KB: each read, each cut",
		);
		const text = blocks(input);
		const share = Math.floor(INPUT_BUDGET.bytes / 5);
		for (const n of [1, 2, 3, 4, 5]) {
			const at = text.findIndex((block) => block.startsWith(`<mention n="${n}" `));
			assert.match(text[at]!, /note="[a-e]".*cut="the text past this message/, `mention ${n} keeps its id`);
			if (!text[at]!.endsWith("/>")) assert.ok(bytesOf(text[at + 1]!) <= share, `mention ${n} within its share`);
		}
		const total = text.slice(2).reduce((sum, block) => sum + bytesOf(block), 0);
		assert.ok(total <= INPUT_BUDGET.bytes, `the expansions' text, ${total} bytes, inside the input's budget`);
		assert.equal(counted("cut"), 5, "five cut");
	});

	it("a mention past the first 20 is over, with its ids; the counter counts the 20 expansions", async () => {
		const ann = await s.n.person("Ann");
		readable.add("n");
		const parts = Array.from({ length: 21 }, () => [mention(NoteMention, { id: "n" }, "n"), " "]).flat();
		const input = await send(ann, parts);
		const outcomes = inputMentions(input).map(({ outcome }) => outcome);
		assert.deepEqual(outcomes.slice(0, 20), Array(20).fill("expanded"));
		assert.equal(outcomes[20], "over", "the 21st not read");
		assert.equal(
			blocks(input).at(-1),
			'<mention n="21" type="test__note" note="n" label="n" over="past this message\'s first 20 mentions: not read"/>',
		);
		assert.equal(counted("expansions"), 20);
	});

	it(`more than ${MENTIONS_MAX} mentions refuse the send`, async () => {
		const ann = await s.n.person("Ann");
		const parts = Array.from({ length: MENTIONS_MAX + 1 }, () => [
			mention(NoteMention, { id: "n" }, "n"),
			" ",
		]).flat();
		await assert.rejects(send(ann, parts), (error) => isChordError(error, "invalid"));
	});

	it("fails a mention its type still reads at the deadline the expansion is given", async () => {
		const expanded = await w.host.root(
			async (ctx) =>
				(await ctx.get(Expansion, {})).expand(
					{
						conversation: ROOT_CONVERSATION,
						text: "@slow",
						mentions: [
							{
								type: SlowMention.name as MentionPart["type"],
								subject: { id: "s" },
								label: "slow",
								at: 0,
								end: 5,
							},
						],
						// Due already: the slow type is cut at once.
						deadline: epochNow(),
					},
					ctx,
				),
			context,
		);
		assert.deepEqual(
			expanded.mentions.map(({ mention, content }) => [
				mention.outcome,
				content.map((block) => block.type === "text" && block.text),
			]),
			[["failed", ['<mention n="1" type="test__slow" label="slow" failed="it took too long to read"/>']]],
		);
	});

	// Waits out the send's deadline, the harness's `READY_MS` (10 s): a slow case, every gate runs it in a lane of its own.
	it(
		"a mention not read by the send's deadline fails, and the rest are sent (slow)",
		{ timeout: 60_000 },
		async () => {
			const ann = await s.n.person("Ann");
			readable.add("n1");
			const started = Date.now();
			const input = await send(ann, [
				mention(SlowMention, { id: "s" }, "slow"),
				" ",
				mention(NoteMention, { id: "n1" }, "Plan"),
			]);
			assert.deepEqual(
				inputMentions(input).map(({ outcome }) => outcome),
				["failed", "expanded"],
			);
			assert.equal(
				blocks(input)[2],
				'<mention n="1" type="test__slow" label="slow" failed="it took too long to read"/>',
			);
			assert.ok(Date.now() - started >= READY_MS - 1000, "the deadline is the submit's, `READY_MS` from its start");
		},
	);

	it("a streaming mention that calls touch() completes past the initial deadline and survives headroom contention", async () => {
		const pastDeadline = await w.host.root(
			async (ctx) =>
				(await ctx.get(Expansion, {})).expand(
					{
						conversation: ROOT_CONVERSATION,
						text: "@video @slow",
						mentions: [
							{
								type: StreamingMention.name as MentionPart["type"],
								subject: { ticks: 10, intervalMs: 35, stallAfterTouch: 0, reserve: 0 },
								label: "video",
								at: 0,
								end: 6,
							},
							{
								type: SlowMention.name as MentionPart["type"],
								subject: { id: "s" },
								label: "slow",
								at: 7,
								end: 12,
							},
						],
						deadline: epochPlus(epochNow(), 150),
					},
					ctx,
				),
			context,
		);
		assert.deepEqual(
			pastDeadline.mentions.map(({ mention: m }) => m.outcome),
			["expanded", "failed"],
			"actively touching mention completed past the 150 ms deadline while non-touching SlowMention still failed",
		);
		assert.ok(
			pastDeadline.mentions[0]!.content.some((block) => block.type === "text" && block.text === "streamed 10"),
		);

		// Active streaming media mention is NOT cancelled at headroom while a stalled non-touching media mention IS.
		mediaPutReaderCalls = 0;
		mediaPutOrder.length = 0;
		const contention = await w.host.root(
			async (ctx) =>
				(await ctx.get(Expansion, {})).expand(
					{
						conversation: ROOT_CONVERSATION,
						text: "@stall @stream @doc3 @doc4 @doc5",
						mentions: [
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "stall", count: 1, stream: 2, delayMs: 10_000, fail: 0 },
								label: "stall",
								at: 0,
								end: 6,
							},
							{
								type: StreamingMention.name as MentionPart["type"],
								subject: { ticks: 12, intervalMs: 40, stallAfterTouch: 0, reserve: 1 },
								label: "stream",
								at: 7,
								end: 14,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc3", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc3",
								at: 15,
								end: 20,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc4", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc4",
								at: 21,
								end: 26,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc5", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc5",
								at: 27,
								end: 32,
							},
						],
						deadline: epochPlus(epochNow(), 400),
					},
					ctx,
				),
			context,
		);
		assert.deepEqual(
			contention.mentions.map(({ mention: m }) => m.outcome),
			["failed", "expanded", "expanded", "expanded", "expanded"],
			"actively touching media transfer skipped during headroom eviction; stalled transfer cancelled for waiter",
		);
		assert.ok(mediaPutOrder.includes("doc5"), "waiting 5th mention claimed the stalled transfer's slot");
	});

	it("evicts a file mention that sniffs MIME then stalls inside putReader, and ignores late slot.keep() after abort", async () => {
		// 1. FILE_EXPANDER sniffs MIME header bytes then stalls on putReader chunk 0: headroom must still evict it!
		mediaPutReaderCalls = 0;
		mediaPutOrder.length = 0;
		const sniffThenStall = await w.host.root(
			async (ctx) =>
				(await ctx.get(Expansion, {})).expand(
					{
						conversation: ROOT_CONVERSATION,
						text: "@stallFile @doc2 @doc3 @doc4 @doc5",
						mentions: [
							{
								type: StalledFileMention.name as MentionPart["type"],
								subject: { id: "sf" },
								label: "stallFile",
								at: 0,
								end: 10,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc2", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc2",
								at: 11,
								end: 16,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc3", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc3",
								at: 17,
								end: 22,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc4", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc4",
								at: 23,
								end: 28,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc5", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc5",
								at: 29,
								end: 34,
							},
						],
						deadline: epochPlus(epochNow(), 400),
					},
					ctx,
				),
			context,
		);
		assert.deepEqual(
			sniffThenStall.mentions.map(({ mention: m }) => m.outcome),
			["failed", "expanded", "expanded", "expanded", "expanded"],
			"file mention that sniffed MIME then stalled in putReader was evicted at headroom so waiter #5 finished",
		);
		assert.ok(mediaPutOrder.includes("doc5"), "waiting 5th mention claimed the stalled file mention's slot");

		// 2. Late slot.keep() after abort/settle must be a no-op and must not consume a media slot.
		mediaPutReaderCalls = 0;
		mediaPutOrder.length = 0;
		lateKeepInvoked = false;
		const lateKeep = await w.host.root(
			async (ctx) =>
				(await ctx.get(Expansion, {})).expand(
					{
						conversation: ROOT_CONVERSATION,
						text: "@late @doc2 @doc3 @doc4 @doc5 @doc6",
						mentions: [
							{
								type: LateKeepMention.name as MentionPart["type"],
								subject: { id: "lk" },
								label: "late",
								at: 0,
								end: 5,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc2", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc2",
								at: 6,
								end: 11,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc3", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc3",
								at: 12,
								end: 17,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc4", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc4",
								at: 18,
								end: 23,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc5", count: 1, stream: 1, delayMs: 20, fail: 0 },
								label: "doc5",
								at: 24,
								end: 29,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc6", count: 1, stream: 1, delayMs: 25, fail: 0 },
								label: "doc6",
								at: 30,
								end: 35,
							},
						],
						deadline: epochPlus(epochNow(), 400),
					},
					ctx,
				),
			context,
		);
		assert.equal(lateKeepInvoked, true, "late slot.keep() was exercised after abort");
		assert.deepEqual(
			lateKeep.mentions.map(({ mention: m }) => m.outcome),
			["failed", "expanded", "expanded", "expanded", "expanded", "cut"],
			"late slot.keep() did not steal a slot; waiter #5 succeeded and #6 was cleanly cut",
		);
		assert.ok(mediaPutOrder.includes("doc5"), "#5 claimed the slot despite late slot.keep()");
		assert.ok(!mediaPutOrder.includes("doc6"), "#6 skipped putReader once 4 real slots were filled");
	});

	it(
		"a streaming mention that touches once and then stalls fails after the idle bound (slow)",
		{ timeout: 60_000 },
		async () => {
			const started = Date.now();
			const stalled = await w.host.root(
				async (ctx) =>
					(await ctx.get(Expansion, {})).expand(
						{
							conversation: ROOT_CONVERSATION,
							text: "@stalled",
							mentions: [
								{
									type: StreamingMention.name as MentionPart["type"],
									subject: { ticks: 0, intervalMs: 0, stallAfterTouch: 1, reserve: 0 },
									label: "stalled",
									at: 0,
									end: 8,
								},
							],
							deadline: epochPlus(epochNow(), 200),
						},
						ctx,
					),
				context,
			);
			const elapsed = Date.now() - started;
			assert.deepEqual(
				stalled.mentions.map(({ mention: m, content }) => [
					m.outcome,
					content.map((block) => block.type === "text" && block.text),
				]),
				[["failed", ['<mention n="1" type="test__streaming" label="stalled" failed="it took too long to read"/>']]],
			);
			assert.ok(
				elapsed >= STREAMING_IDLE_MS - 1_000,
				`expected stall timeout near ${STREAMING_IDLE_MS} ms, got ${elapsed} ms`,
			);
		},
	);

	it("a type's error is reported and the model reads a fixed reason; a type's forbidden is unavailable", async () => {
		const ann = await s.n.person("Ann");
		errors.set("t7", new Error("tally: you may not read t7"));
		errors.set("t8", forbidden("tally: Read was withdrawn"));
		const reported = mock.method(console, "error", () => undefined);
		try {
			const input = await send(ann, [
				mention(ThrowingMention, { id: "t7" }, "Tally"),
				" ",
				mention(ThrowingMention, { id: "t8" }, "Other"),
			]);
			const text = blocks(input);
			assert.equal(
				text[2],
				'<mention n="1" type="test__throwing" label="Tally" failed="it could not be read"/>',
				"an error: a fixed reason",
			);
			assert.equal(
				text[3],
				'<mention n="2" type="test__throwing" label="Other" available="false" reason="this session\'s agents may not read it; a person can give them a role where it is"/>',
				"a forbidden: unavailable",
			);
			assert.ok(!JSON.stringify(input.model).includes("you may not"), "the error's words stay out");
			assert.deepEqual(
				inputMentions(input).map(({ outcome }) => outcome),
				["failed", "unavailable"],
			);
			const lines = reported.mock.calls.map((call) => String(call.arguments[0]));
			assert.equal(lines.filter((line) => line.includes("tally: you may not read t7")).length, 1, "reported once");
			assert.ok(!lines.some((line) => line.includes("Read was withdrawn")), "a forbidden is no bug");
		} finally {
			reported.mock.restore();
		}
	});

	it("a mention's text is cut by lines across its blocks", async () => {
		const ann = await s.n.person("Ann");
		const input = await send(ann, [mention(BulkMention, { images: 0, lines: 1500 }, "Bulk")]);
		const text = blocks(input);
		assert.equal(text[3]!.split("\n").length, 1500, "the first block whole");
		assert.equal(text[4]!.split("\n").length, MENTION_BUDGET.lines - 1500, "the second cut to the lines left");
		assert.equal(inputMentions(input)[0]?.outcome, "cut");
	});

	it("images: one per mention, four per input", async () => {
		const ann = await s.n.person("Ann");
		const two = await send(ann, [mention(BulkMention, { images: 2, lines: 1 }, "Two")]);
		assert.equal(blocks(two).filter((block) => block === "image").length, 1, "one of a mention's two");
		assert.equal(inputMentions(two)[0]?.outcome, "cut");
		const parts = Array.from({ length: 5 }, () => [mention(BulkMention, { images: 1, lines: 1 }, "One"), " "]).flat();
		const five = await send(ann, parts);
		assert.equal(blocks(five).filter((block) => block === "image").length, 4, "four of five mentions' images");
		assert.deepEqual(
			inputMentions(five).map(({ outcome }) => outcome),
			["expanded", "expanded", "expanded", "expanded", "cut"],
		);
	});

	it("generalized media attachments carry accurate block counts, preserve message order under load, skip 5th putReader, and free failed slots", async () => {
		const ann = await s.n.person("Ann");
		const mixed = await send(ann, [
			mention(MediaMention, { kind: "document", count: 1, stream: 0, delayMs: 0, fail: 0 }, "Report"),
			" ",
			mention(MediaMention, { kind: "audio", count: 1, stream: 0, delayMs: 0, fail: 0 }, "Clip"),
			" ",
			mention(MediaMention, { kind: "video", count: 1, stream: 0, delayMs: 0, fail: 0 }, "Movie"),
		]);
		assert.deepEqual(
			inputMentions(mixed).map(({ label, blocks, outcome }) => [label, blocks, outcome]),
			[
				["Report", 3, "expanded"],
				["Clip", 3, "expanded"],
				["Movie", 3, "expanded"],
			],
			"each media mention adds open tag, media block, close tag",
		);
		const modelContent = mixed.model![0]!.content as readonly { type: string; blobRef?: string }[];
		assert.equal(modelContent[3]!.type, "document");
		assert.ok(isStoredMedia(modelContent[3] as never), "document externalized on submit");
		assert.equal(modelContent[6]!.type, "audio");
		assert.equal(modelContent[9]!.type, "video");
		assert.ok(isStoredMedia(modelContent[9] as never), "video externalized on submit");

		// Slow 1st mention beats fast 5th mention in strict message order, and 5th never calls putReader.
		mediaPutReaderCalls = 0;
		mediaPutOrder.length = 0;
		const orderedParts = [
			mention(MediaMention, { kind: "doc1", count: 1, stream: 1, delayMs: 40, fail: 0 }, "Doc1"),
			" ",
			mention(MediaMention, { kind: "doc2", count: 1, stream: 1, delayMs: 0, fail: 0 }, "Doc2"),
			" ",
			mention(MediaMention, { kind: "doc3", count: 1, stream: 1, delayMs: 0, fail: 0 }, "Doc3"),
			" ",
			mention(MediaMention, { kind: "doc4", count: 1, stream: 1, delayMs: 0, fail: 0 }, "Doc4"),
			" ",
			mention(MediaMention, { kind: "doc5", count: 1, stream: 1, delayMs: 0, fail: 0 }, "Doc5"),
		];
		const ordered = await send(ann, orderedParts);
		assert.equal(mediaPutReaderCalls, 4, "5th media mention skipped putReader via reservation");
		assert.ok(!mediaPutOrder.includes("doc5"), "fast 5th mention never bumped slow 1st mention");
		assert.deepEqual(
			inputMentions(ordered).map(({ outcome }) => outcome),
			["expanded", "expanded", "expanded", "expanded", "cut"],
			"strict message order preserved: mentions 1..4 win over faster 5th mention",
		);

		// Failed earlier transfer releases its slot so a readable 5th mention succeeds.
		mediaPutReaderCalls = 0;
		mediaPutOrder.length = 0;
		const reported = mock.method(console, "error", () => undefined);
		try {
			const withFailure = await send(ann, [
				mention(MediaMention, { kind: "doc1-fail", count: 1, stream: 1, delayMs: 20, fail: 1 }, "Doc1"),
				" ",
				mention(MediaMention, { kind: "doc2", count: 1, stream: 1, delayMs: 0, fail: 0 }, "Doc2"),
				" ",
				mention(MediaMention, { kind: "doc3", count: 1, stream: 1, delayMs: 0, fail: 0 }, "Doc3"),
				" ",
				mention(MediaMention, { kind: "doc4", count: 1, stream: 1, delayMs: 0, fail: 0 }, "Doc4"),
				" ",
				mention(MediaMention, { kind: "doc5", count: 1, stream: 1, delayMs: 0, fail: 0 }, "Doc5"),
			]);
			assert.deepEqual(
				inputMentions(withFailure).map(({ outcome }) => outcome),
				["failed", "expanded", "expanded", "expanded", "expanded"],
				"failed 1st mention freed its slot for the readable 5th mention",
			);
			assert.ok(mediaPutOrder.includes("doc5"), "5th mention transferred after 1st failed");
		} finally {
			reported.mock.restore();
		}
	});

	it("times out only media-slot blockers (at most waiting.size, never text) and handles late waiters after headroom", async () => {
		// 1. Late-arriving 5th mention reaches reserveMedia AFTER headroomElapsed (300ms): triggers immediate release.
		mediaPutReaderCalls = 0;
		mediaPutOrder.length = 0;
		const lateWaiter = await w.host.root(
			async (ctx) =>
				(await ctx.get(Expansion, {})).expand(
					{
						conversation: ROOT_CONVERSATION,
						text: "@stall @doc2 @doc3 @doc4 @late5",
						mentions: [
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "stall", count: 1, stream: 2, delayMs: 10_000, fail: 0 },
								label: "stall",
								at: 0,
								end: 6,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc2", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc2",
								at: 7,
								end: 12,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc3", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc3",
								at: 13,
								end: 18,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc4", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc4",
								at: 19,
								end: 24,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "late5", count: 1, stream: 1, delayMs: 325, fail: 0 },
								label: "late5",
								at: 25,
								end: 31,
							},
						],
						deadline: epochPlus(epochNow(), 400),
					},
					ctx,
				),
			context,
		);
		assert.deepEqual(
			lateWaiter.mentions.map(({ mention: m }) => m.outcome),
			["failed", "expanded", "expanded", "expanded", "expanded"],
			"late 5th mention arriving after headroomElapsed triggered stalled-slot release and succeeded",
		);
		assert.ok(mediaPutOrder.includes("late5"), "late 5th mention claimed the freed slot and streamed");
		assert.equal(mediaPutReaderCalls, 4, "all 4 media slots filled by ready mentions");

		// 2. Genuine media contention (5 media mentions, 2 slow + 1 waiter):
		//    cancels at most waiting.size (1) stalled media transfer so the other slower media transfer finishes.
		mediaPutReaderCalls = 0;
		mediaPutOrder.length = 0;
		const mediaContention = await w.host.root(
			async (ctx) =>
				(await ctx.get(Expansion, {})).expand(
					{
						conversation: ROOT_CONVERSATION,
						text: "@slow1 @stall2 @doc3 @doc4 @doc5",
						mentions: [
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "slow1", count: 1, stream: 2, delayMs: 335, fail: 0 },
								label: "slow1",
								at: 0,
								end: 6,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "stall2", count: 1, stream: 2, delayMs: 10_000, fail: 0 },
								label: "stall2",
								at: 7,
								end: 14,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc3", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc3",
								at: 15,
								end: 20,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc4", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc4",
								at: 21,
								end: 26,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc5", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc5",
								at: 27,
								end: 32,
							},
						],
						deadline: epochPlus(epochNow(), 400),
					},
					ctx,
				),
			context,
		);
		assert.deepEqual(
			mediaContention.mentions.map(({ mention: m }) => m.outcome),
			["expanded", "failed", "expanded", "expanded", "expanded"],
			"only 1 stalled media transfer cancelled for 1 waiter; slower 1st media transfer finished cleanly",
		);
		assert.ok(mediaPutOrder.includes("slow1"), "slower-but-finishing 1st media transfer completed");
		assert.ok(mediaPutOrder.includes("doc5"), "waiting 5th media mention claimed the single freed slot");

		// 3. Unrelated slow text mention + only 4 media mentions (earlierMedia < 4):
		//    NEVER cancels the text mention or any of the 4 media transfers; all 5 expand cleanly.
		mediaPutReaderCalls = 0;
		mediaPutOrder.length = 0;
		gated.length = 0;
		let textCancelledBeforeRelease: boolean | undefined;
		const releaseTextTimer = setTimeout(() => {
			textCancelledBeforeRelease = gated[0]?.cancelled;
			gated[0]?.release();
		}, 335);
		try {
			const noMediaContention = await w.host.root(
				async (ctx) =>
					(await ctx.get(Expansion, {})).expand(
						{
							conversation: ROOT_CONVERSATION,
							text: "@text @slow1 @doc2 @doc3 @doc4",
							mentions: [
								{
									type: GatedMention.name as MentionPart["type"],
									subject: { id: "t" },
									label: "text",
									at: 0,
									end: 5,
								},
								{
									type: MediaMention.name as MentionPart["type"],
									subject: { kind: "slow1", count: 1, stream: 2, delayMs: 335, fail: 0 },
									label: "slow1",
									at: 6,
									end: 12,
								},
								{
									type: MediaMention.name as MentionPart["type"],
									subject: { kind: "doc2", count: 1, stream: 1, delayMs: 0, fail: 0 },
									label: "doc2",
									at: 13,
									end: 18,
								},
								{
									type: MediaMention.name as MentionPart["type"],
									subject: { kind: "doc3", count: 1, stream: 1, delayMs: 0, fail: 0 },
									label: "doc3",
									at: 19,
									end: 24,
								},
								{
									type: MediaMention.name as MentionPart["type"],
									subject: { kind: "doc4", count: 1, stream: 1, delayMs: 0, fail: 0 },
									label: "doc4",
									at: 25,
									end: 30,
								},
							],
							deadline: epochPlus(epochNow(), 400),
						},
						ctx,
					),
				context,
			);
			assert.deepEqual(
				noMediaContention.mentions.map(({ mention: m }) => m.outcome),
				["expanded", "expanded", "expanded", "expanded", "expanded"],
				"unrelated slow text mention and all 4 media attachments survived untouched",
			);
			assert.equal(textCancelledBeforeRelease, false, "text mention was never cancelled at headroom");
			assert.equal(mediaPutReaderCalls, 4, "all 4 media attachments streamed without aborting any media transfer");
		} finally {
			clearTimeout(releaseTextTimer);
		}

		// 4. Freshly admitted fallback #5 (reserved AFTER headroom) is NEVER cancelled when #6 wakes.
		mediaPutReaderCalls = 0;
		mediaPutOrder.length = 0;
		const sixMedia = await w.host.root(
			async (ctx) =>
				(await ctx.get(Expansion, {})).expand(
					{
						conversation: ROOT_CONVERSATION,
						text: "@stall1 @doc2 @doc3 @doc4 @fallback5 @doc6",
						mentions: [
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "stall1", count: 1, stream: 2, delayMs: 10_000, fail: 0 },
								label: "stall1",
								at: 0,
								end: 7,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc2", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc2",
								at: 8,
								end: 13,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc3", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc3",
								at: 14,
								end: 19,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc4", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc4",
								at: 20,
								end: 25,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "fallback5", count: 1, stream: 2, delayMs: 30, fail: 0 },
								label: "fallback5",
								at: 26,
								end: 36,
							},
							{
								type: MediaMention.name as MentionPart["type"],
								subject: { kind: "doc6", count: 1, stream: 1, delayMs: 0, fail: 0 },
								label: "doc6",
								at: 37,
								end: 42,
							},
						],
						deadline: epochPlus(epochNow(), 400),
					},
					ctx,
				),
			context,
		);
		assert.deepEqual(
			sixMedia.mentions.map(({ mention: m }) => m.outcome),
			["failed", "expanded", "expanded", "expanded", "expanded", "cut"],
			"freshly admitted fallback #5 survived #6 waking and completed; #6 was cleanly cut",
		);
		assert.ok(mediaPutOrder.includes("fallback5"), "fallback #5 completed its transfer");
		assert.ok(!mediaPutOrder.includes("doc6"), "#6 never transferred once fallback #5 kept the 4th slot");

		// 5. Slow unprobed text mention + 4 media (1 stalled) + 5th media:
		//    after headroom, the unprobed text mention no longer blocks #5 from claiming the slot freed by the stalled media.
		mediaPutReaderCalls = 0;
		mediaPutOrder.length = 0;
		gated.length = 0;
		let probeCancelledBeforeRelease: boolean | undefined;
		const releaseProbeTimer = setTimeout(() => {
			probeCancelledBeforeRelease = gated[0]?.cancelled;
			gated[0]?.release();
		}, 355);
		try {
			const probePlusFive = await w.host.root(
				async (ctx) =>
					(await ctx.get(Expansion, {})).expand(
						{
							conversation: ROOT_CONVERSATION,
							text: "@probe @stall1 @doc2 @doc3 @doc4 @doc5",
							mentions: [
								{
									type: GatedMention.name as MentionPart["type"],
									subject: { id: "p" },
									label: "probe",
									at: 0,
									end: 6,
								},
								{
									type: MediaMention.name as MentionPart["type"],
									subject: { kind: "stall1", count: 1, stream: 2, delayMs: 10_000, fail: 0 },
									label: "stall1",
									at: 7,
									end: 14,
								},
								{
									type: MediaMention.name as MentionPart["type"],
									subject: { kind: "doc2", count: 1, stream: 1, delayMs: 0, fail: 0 },
									label: "doc2",
									at: 15,
									end: 20,
								},
								{
									type: MediaMention.name as MentionPart["type"],
									subject: { kind: "doc3", count: 1, stream: 1, delayMs: 0, fail: 0 },
									label: "doc3",
									at: 21,
									end: 26,
								},
								{
									type: MediaMention.name as MentionPart["type"],
									subject: { kind: "doc4", count: 1, stream: 1, delayMs: 0, fail: 0 },
									label: "doc4",
									at: 27,
									end: 32,
								},
								{
									type: MediaMention.name as MentionPart["type"],
									subject: { kind: "doc5", count: 1, stream: 1, delayMs: 0, fail: 0 },
									label: "doc5",
									at: 33,
									end: 38,
								},
							],
							deadline: epochPlus(epochNow(), 400),
						},
						ctx,
					),
				context,
			);
			assert.deepEqual(
				probePlusFive.mentions.map(({ mention: m }) => m.outcome),
				["expanded", "failed", "expanded", "expanded", "expanded", "expanded"],
				"5th media claimed the slot freed by stalled media without being blocked by the slow unprobed text mention",
			);
			assert.equal(probeCancelledBeforeRelease, false, "slow unprobed text mention was never cancelled");
			assert.ok(mediaPutOrder.includes("doc5"), "5th media streamed into the freed 4th slot");
		} finally {
			clearTimeout(releaseProbeTimer);
		}

		// After headroom the last four fill every slot before the first four finish probing.
		mediaPutReaderCalls = 0;
		mediaPutOrder.length = 0;
		const labels = ["p0", "p1", "p2", "p3", "d4", "d5", "d6", "d7"];
		const lateProbesAfterFull = await w.host.root(
			async (ctx) =>
				(await ctx.get(Expansion, {})).expand(
					{
						conversation: ROOT_CONVERSATION,
						text: labels.map((label) => `@${label}`).join(" "),
						mentions: labels.map((label, index) => ({
							type: MediaMention.name as MentionPart["type"],
							subject: { kind: label, count: 1, stream: 1, delayMs: index < 4 ? 340 : 0, fail: 0 },
							label,
							at: index * 4,
							end: index * 4 + 3,
						})),
						deadline: epochPlus(epochNow(), 400),
					},
					ctx,
				),
			context,
		);
		assert.equal(mediaPutReaderCalls, 4, "never transfers >4 blobs when 0..3 resolve after 4..7 claimed all 4 slots");
		assert.deepEqual(
			lateProbesAfterFull.mentions.map(({ mention: m }) => m.outcome),
			["cut", "cut", "cut", "cut", "expanded", "expanded", "expanded", "expanded"],
			"late-resolving 0..3 were cleanly cut without transferring once 4..7 filled the global 4-media budget",
		);
	});

	it("a retry with one request id places one input", async () => {
		const ann = await s.n.person("Ann");
		readable.add("n1");
		await send(ann, [mention(NoteMention, { id: "n1" }, "Plan")], "same");
		await send(ann, [mention(NoteMention, { id: "n1" }, "Plan")], "same");
		const root = await (await w.harness(context)).durable.root(context);
		const inputs = (await root.entries({ order: "ascending" }, 100, undefined, context)).items.filter(
			({ kind }) => kind === INPUT_ENTRY,
		);
		assert.equal(inputs.length, 1);
	});

	it("a subject its type refuses refuses the send; a type this worker doesn't have fails, stored without its subject", async () => {
		const ann = await s.n.person("Ann");
		await assert.rejects(
			send(ann, [mention(NoteMention, { other: 1 }, "Plan")]),
			(error) => isChordError(error, "invalid"),
			"a subject the type's schema refuses",
		);
		const gone = defineMentionType(testNames.id("gone"), obj({}));
		const input = await send(ann, [mention(gone, { secret: "s1" }, "Gone")]);
		assert.equal(inputMentions(input)[0]?.outcome, "failed");
		assert.equal(inputMentions(input)[0]?.subject, null, "a subject nothing checked is not stored");
		assert.equal(
			blocks(input)[2],
			'<mention n="1" type="test__gone" label="Gone" failed="this Pi has no mention type test__gone"/>',
		);
	});

	it("the session's own agent is told it is the one meant", async () => {
		const ann = await s.n.person("Ann");
		const input = await send(ann, [mention(PartyMention, { kind: "agent", session }, "pi"), " look"]);
		assert.deepEqual(blocks(input).slice(2), [
			`<mention n="1" type="pi__mentions__party" session="${session}" label="pi">`,
			"You: this session's agent.",
			"</mention>",
		]);
	});

	it("the mentions section is in the prompt, fixed text", async () => {
		const ann = await s.n.person("Ann");
		await send(ann, ["hi"]);
		const root = await (await w.harness(context)).durable.root(context);
		const systems = (await root.entries({ order: "ascending" }, 100, undefined, context)).items.filter(
			({ kind }) => kind === "pi.system",
		);
		const sections = (systems[0]!.model?.[0] as { sections?: Record<string, string | null> }).sections ?? {};
		assert.ok(sections.mentions?.includes(MENTIONS_TEXT), sections.mentions ?? "no mentions section");
	});
});

describe("a send starting with /", () => {
	it("is placed as the slash rewrite gives it, its mentions at their new places, numbered in that order", async () => {
		const ann = await s.n.person("Ann");
		readable.add("a");
		readable.add("b");
		// "/swap @A @B" becomes "B is @B, A is @A": the mentions swap places.
		rewrite = ({ mentions: [a, b] }) => ({
			text: "B is @B, A is @A",
			mentions: [
				{ ...b!, at: 5, end: 7 },
				{ ...a!, at: 14, end: 16 },
			],
		});
		const input = await send(ann, [
			"/swap ",
			mention(NoteMention, { id: "a" }, "A"),
			" ",
			mention(NoteMention, { id: "b" }, "B"),
		]);
		assert.deepEqual(asked, ["/swap @A @B"]);
		assert.deepEqual(blocks(input).slice(1), [
			"B is @B, A is @A",
			'<mention n="1" type="test__note" note="b" label="B">',
			"note b",
			"</mention>",
			'<mention n="2" type="test__note" note="a" label="A">',
			"note a",
			"</mention>",
		]);
		assert.deepEqual(
			inputMentions(input).map(({ label, at, end }) => [label, at, end]),
			[
				["B", 5, 7],
				["A", 14, 16],
			],
		);
	});

	it("is rewritten when it has no mentions too", async () => {
		const ann = await s.n.person("Ann");
		rewrite = () => ({ text: "Hello there.", mentions: [] });
		const input = await send(ann, ["/hello"]);
		assert.deepEqual(blocks(input).slice(1), ["Hello there."]);
	});

	it("is sent as typed when the rewrite gives nothing", async () => {
		const ann = await s.n.person("Ann");
		const input = await send(ann, ["/nope something"]);
		assert.deepEqual(asked, ["/nope something"]);
		assert.deepEqual(blocks(input).slice(1), ["/nope something"]);
	});

	it("is not rewritten when the / is not the text's first character", async () => {
		const ann = await s.n.person("Ann");
		rewrite = () => ({ text: "Hello there.", mentions: [] });
		const input = await send(ann, ["say /hello"]);
		assert.deepEqual(asked, []);
		assert.deepEqual(blocks(input).slice(1), ["say /hello"]);
	});

	it("is sent as typed when the rewrite fails, and the error is reported", async () => {
		const ann = await s.n.person("Ann");
		readable.add("a");
		rewrite = () => {
			throw new Error("templates: the disk is gone");
		};
		const reported = mock.method(console, "error", () => undefined);
		try {
			const input = await send(ann, ["/review ", mention(NoteMention, { id: "a" }, "A")]);
			assert.deepEqual(blocks(input).slice(1, 3), [
				"/review @A",
				'<mention n="1" type="test__note" note="a" label="A">',
			]);
			const lines = reported.mock.calls.map((call) => String(call.arguments[0]));
			assert.equal(lines.filter((line) => line.includes("rewriting a send")).length, 1, "reported once");
		} finally {
			reported.mock.restore();
		}
	});
});

describe("a reload", () => {
	/** The input entries of the main conversation. */
	const inputs = async () =>
		(
			await (
				await (await w.harness(context)).durable.root(context)
			).entries({ order: "ascending" }, 100, undefined, context)
		).items.filter(({ kind }) => kind === INPUT_ENTRY);

	it("of the plugin's worker facet while a send's expansion runs: the old facet finishes it, one input", async () => {
		const ann = await s.n.person("Ann");
		const sending = send(ann, [mention(GatedMention, { id: "g" }, "Gated")]);
		await eventually(() => gated.length === 1, Boolean);
		const reloading = w.reload(MENTIONS.name, context);
		gated[0]!.release();
		await reloading;
		const input = await sending;
		assert.equal((await inputs()).length, 1, "the send placed once");
		assert.equal(inputMentions(input)[0]?.outcome, "expanded");
		assert.equal(gated.length, 1, "expanded once");
		assert.deepEqual(w.errors, [], "nothing reported");
	});

	it("of the plugin's worker facet while an expansion never ends: the send is refused, nothing placed or running", async () => {
		const ann = await s.n.person("Ann");
		const sending = send(ann, [mention(GatedMention, { id: "g" }, "Gated")]);
		await eventually(() => gated.length === 1, Boolean);
		await w.reload(MENTIONS.name, context);
		await assert.rejects(sending, (error) => isChordError(error, "released"), "refused: the page puts it back");
		assert.equal((await inputs()).length, 0, "nothing placed");
		assert.ok(gated[0]!.cancelled, "the expansion's context ended with its facet");
	});

	it("of the plugin's worker facet between sends: the next send expands, nothing reported", async () => {
		const ann = await s.n.person("Ann");
		readable.add("n1");
		await send(ann, [mention(NoteMention, { id: "n1" }, "Plan")]);
		await w.reload(MENTIONS.name, context);
		const input = await send(ann, [mention(NoteMention, { id: "n1" }, "Plan"), " again"]);
		assert.equal(inputMentions(input)[0]?.outcome, "expanded");
		assert.deepEqual(w.errors, [], "no error from the reload");
	});
});

describe("the composer's check", () => {
	it("answers per mention, in order, for a holder of Send", async () => {
		const ann = await s.n.person("Ann");
		readable.add("n1");
		const answers = await as(ann, async (ctx) =>
			withTicks(await ctx.get(Mentions, { session, conversation: ROOT_CONVERSATION }), "send")!.check(
				{
					mentions: [
						{ type: NoteMention.name, subject: { id: "n1" } },
						{ type: NoteMention.name, subject: { id: "n2" } },
						{ type: PartyMention.name, subject: { kind: "person", person: ann.person } },
						{ type: NoteMention.name, subject: { wrong: true } },
						{ type: defineMentionType(testNames.id("gone"), obj({})).name, subject: {} },
					],
				},
				ctx,
			),
		);
		assert.deepEqual(answers, ["readable", "unavailable", "readable", "unavailable", "unavailable"]);
	});

	it("is a Send holder's: a reader gets no check; the session's worker and the server are refused", async () => {
		const ann = await s.n.person("Ann");
		const agent = await s.agentOf(session);
		// A Viewer row on the agent thing: below its Send (Participant), Read stays.
		await s.n.role(session, agent, { kind: "person", person: ann.person }, "viewer");
		const granted = await as(ann, async (ctx) => [
			...(await ctx.get(Mentions, { session, conversation: ROOT_CONVERSATION })).granted,
		]);
		assert.ok(!granted.includes("check"), "Read alone gives no check");
		for (const principal of [{ kind: "worker", session }, { kind: "server" }] as const) {
			await assert.rejects(
				as(principal, async (ctx) =>
					withTicks(await ctx.get(Mentions, { session, conversation: ROOT_CONVERSATION }), "send")!.check(
						{ mentions: [] },
						ctx,
					),
				),
				(error) => isChordError(error, "forbidden"),
				`a ${principal.kind} refused`,
			);
		}
	});
});

// Opus and Astra, ERNDL-710 review: the location was read again for the environment, so a move between the two reads
// gave machine B's environment under machine A's location.
describe("where a mention is read", () => {
	it("is the conversation's location read once, its environment asked for exactly that place", async () => {
		const a = { machine: ids.thing("machine-a"), folder: ids.folder("/a") };
		const b = { machine: ids.thing("machine-b"), folder: ids.folder("/b") };
		const reads: string[] = [];
		const asked: unknown[] = [];
		const env = {} as ExecutionEnv;
		const media: MediaBlobStore = new MemoryStorage().media;
		// A stand-in harness whose conversation moves after its first read.
		const open = {
			media,
			location: async () => {
				reads.push("location");
				return reads.length === 1 ? a : b;
			},
			env: async (location: unknown) => {
				asked.push(location);
				return env;
			},
		} as unknown as OpenHarness;
		const resolved = expandAt(open, {} as SessionObjects, ROOT_CONVERSATION);
		assert.equal(resolved.media, media, "media store forwarded onto ExpandAt");
		const tools = await resolved.tools(context);
		assert.deepEqual(reads, ["location"], "the location read once");
		assert.deepEqual(asked, [a], "the environment of the place read");
		assert.deepEqual(tools, { location: a, env });
	});
});

describe("cutting text", () => {
	it("keeps nothing for no lines, whole lines up to the limit, and never cuts inside a character", () => {
		assert.deepEqual(cutText("first\nsecond", 0, 100), { text: "", bytes: 0, lines: 0 }, "no lines: nothing");
		assert.deepEqual(cutText("first\nsecond", 1, 100), { text: "first", bytes: 5, lines: 1 });
		assert.deepEqual(cutText("first\nsecond", 2, 100), { text: "first\nsecond", bytes: 12, lines: 2 });
		assert.deepEqual(cutText("aé€", 10, 5), { text: "aé", bytes: 3, lines: 1 }, "€ (3 bytes) past 5");
		assert.deepEqual(
			cutText("a😀b", 10, 4),
			{ text: "a", bytes: 1, lines: 1 },
			"😀 (4 bytes, two UTF-16 units) past 4",
		);
		assert.deepEqual(cutText("a😀b", 10, 5), { text: "a😀", bytes: 5, lines: 1 });
	});

	it("reads no further than the limit", () => {
		const huge = "x".repeat(10_000_000);
		// Flat before timing: a repeated text is built lazily, and its first read would flatten it all.
		assert.equal(huge.charCodeAt(9_999_999), 120);
		const started = performance.now();
		assert.equal(cutText(huge, 1, 10).text, "x".repeat(10));
		assert.ok(performance.now() - started < 50, "a text far past the budget costs only the budget");
	});
});
