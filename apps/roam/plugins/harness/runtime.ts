// The harness on a session's worker (target §6, §19): one host-lifetime object that runs Durable for the session.
// Nothing is given a pair of the session's objects that is not live. The work left resumes once the holding is applied,
// the parts are ready and the settings applied (`ready`: one bound; a submit waits the same, and neither configures a
// model). The worker stays alive for a runnable task or an armed sleep (Durable §5.6: without the server taking over
// its wakes, the process that sleeps stays up and wakes the sleep itself).
//
// Once the session's work ended (archived or removed) it closes Durable (no invocation runs once that resolved; the
// tasks it stopped are written back as pending, no outcome; queued inputs kept) and ends the worker; its close is an
// end step registered at its open, so no reload or object's end cancels it. From the end on nothing on this worker
// starts or touches Durable, a restore meanwhile included (`closing`, which readers of the open harness see too): a
// worker started after the restore opens Durable again and resumes where it was.

import type { SubmissionDraft, SubmissionId } from "@earendil-works/pi-durable";
import {
	AssistantEntry,
	awaitWithContext,
	BACKGROUND_CONTEXT,
	CompactionEntry,
	type Context,
	epochNow,
	epochPlus,
	forbidden,
	invalid,
	type PiRoamPrincipal,
	type RegistryValue,
	ResetEntry,
	reportError,
	type StoreSelf,
	SystemEntry,
	ThingKindsView,
	ToolResultEntry,
	UserEntry,
	until,
	withAbortSignal,
	withCancel,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import {
	AgentDoc,
	type AgentState,
	type Conversation,
	createFitImagesExtension,
	createModels,
	createRegistry,
	externalizeContent,
	fitImages,
	Harness,
	hold,
	httpIdleFetch,
	type ImageContent,
	type ImageProcessor,
	imageLimits,
	isStoredMedia,
	loadToolSearchExtension,
	type MediaBlobStore,
	type PersistedContent,
	StoreStorage,
	type Wake,
	WorkerBusy,
	WorkerRuntime,
	withChordHost,
} from "@earendil-works/pi-roam/v1/worker";
import { TypedModels } from "@earendil-works/pi-roam/v1/worker/providers";
import { AgentParts, type Owners, type Plugins, type Tables } from "./agent-parts.ts";
import { sessionCodemode, workerSandbox } from "./codemode.ts";
import { type CodemodeChoice, codemodeIn } from "./codemode-choice.ts";
import {
	type ConversationKey,
	conversationId,
	type ExpandedContent,
	type ExpandedMention,
	INPUT_ENTRY,
	inputDraft,
	type ModelChoice,
	validateMaxTurns,
} from "./contract.ts";
import {
	type Deadline,
	HarnessPlugins,
	HarnessSettings,
	HeldThings,
	type Holding,
	type OpenHarness,
	type RunSettings,
	SessionHarness,
	SessionModelCatalog,
	SessionSettings,
} from "./contract.worker.ts";
import { effectsOf } from "./effects.ts";
import { follow } from "./follow.ts";
import { messages } from "./messages.ts";
import { AppliedHolding, LOADING_MS } from "./pair.ts";
import { harnessPlugin } from "./plugin.ts";
import { REPLIES } from "./reply.ts";
import { SENDERS } from "./senders.ts";
import { ConversationSettings, locationsOf } from "./settings.ts";
import { staySilent } from "./stay-silent.ts";
import { InterfaceHarnessParts, ThingHarnessParts } from "./thing-harness.ts";
import { KindTools } from "./thing-tools.ts";
import { Wakeups } from "./wakeups.ts";

/**
 * How long a resume or a submit waits, in all, for the holding's first value, the parts' readiness and effects and the
 * settings applied before it goes on with what was given (reported): a holding or a model provider that never gets
 * ready must not stop the agent. A liveness bound, not a limit on data.
 */
export const READY_MS = 10_000;

/** Why a wait for readiness ended early: the session's work ended. */
const ENDED = new Error("harness: the session's work ended");

function modelNotApplied() {
	return invalid("args", "harness: the selected model was not applied", {
		message: messages.message("modelNotApplied"),
	});
}

/** An input without mentions (the same array each time). */
const NO_MENTIONS: readonly ExpandedMention[] = [];
/**
 * The owner name of Durable's tables and documents in the session's store: the first part of their SQL names, beside
 * every object's contract name there, so the plugin's name prefixes it.
 */
const STORAGE_OWNER = harnessPlugin.id("durable");

/** The open harness: Durable, what the agent holds applied, which holding it applies and its settings. */
type Opened = {
	readonly durable: Harness;
	readonly parts: AgentParts;
	readonly env: OpenHarness["env"];
	readonly applied: AppliedHolding;
	readonly settings: ConversationSettings;
	/** Aborts the harness's own context (`again`'s watches, effects, held objects). */
	readonly cancel: () => void;
};

/** Why an ending worker's harness opens nothing. */
const ENDING = new Error("harness: the worker is ending");

/** The harness object's setup (`contribute(host, harnessPlugin.id("runtime"), harnessRuntime)`). */
export function harnessRuntime(self: StoreSelf<PiRoamPrincipal>): void {
	const runtime = self.registry(WorkerRuntime);
	const parts = self.registry(ThingHarnessParts);
	const interfaces = self.registry(InterfaceHarnessParts);
	const tools = self.registry(KindTools);
	const plugins = self.registry(HarnessPlugins);
	const holding = self.registry(HeldThings);
	const settings = self.registry(SessionSettings);
	const run = self.registry(HarnessSettings);
	const active = self.writable(false);
	/**
	 * Counts the changes the settings follower takes, of the settings or of the composed models (a model a choice
	 * waits for offered): one routine over it, so two follows never run at once.
	 */
	const changes = self.writable(0);
	const changed = (): void => changes.set(changes.value + 1);
	const publishModels = (): void => modelCatalog.set({ harness, models: opened.value.parts.models });
	const deadline = self.writable<Deadline>({ wakeAt: undefined });
	/** Where each conversation works now, as the settings want it. */
	const locations = self.derive([settings], ([now]) => locationsOf(now));
	const wakeups = new Wakeups(active, deadline, () => opened.value.durable.resume());
	/**
	 * Whether the session's work ended (archived or removed): its Durable closes and the worker stops, sends refused.
	 */
	const ended = self.derive([settings], ([now]) => now?.ended === true);
	/**
	 * Whether the worker is ending (`WorkerRuntime.end`, the first end's latch): for good, a restore (settings no longer
	 * ended) included, as only a new worker reopens Durable. Nothing on this worker touches Durable once it is set.
	 */
	const closing = (): boolean => runtime.value.ending;
	/** Whether the work is over for this harness: ended now, or the worker ending since an earlier end. */
	const over = (): boolean => closing() || ended.value;
	/** Each installed interface's owner, as the harness last saw them (`ThingKindsView`; none until it is live). */
	const owners = self.writable<Owners>({});
	/** The tables last given to the parts: a new object only when one of them changed. */
	let tables: Tables | undefined;
	/** The holding last given to the parts (none: withdrawn), whose nearest code mode thing decides code mode. */
	const chosen = self.writable<Holding | undefined>(undefined);
	/**
	 * Ends what `opened` holds: the pair's watches, the parts' watches and effects, the wakeups, Durable (the join), the
	 * held objects. Under no caller's context: the close is owed whole, whoever started it and whoever stopped waiting
	 * for it.
	 */
	const shut = async ({ durable, parts, applied, cancel }: Opened): Promise<void> => {
		applied.close();
		wakeups.close();
		parts.close();
		await durable.close(BACKGROUND_CONTEXT);
		cancel();
	};
	const opened = self.open(
		async (opening) => {
			// An ending worker opens no Durable: its session's next worker reopens it.
			if (closing()) throw ENDING;
			// The end's obligation covers the whole time this object owns Durable: registered before the open starts,
			// taken back only once the close settled. An end in between joins the open under way and closes what it opened
			// (or nothing, when it opened nothing); this object's end and the worker's end await the same one close, which
			// runs under no caller's context: a caller's context bounds only its own wait (the worker's end never stops
			// waiting).
			const acquired = Promise.withResolvers<Opened | undefined>();
			let shutting: Promise<void> | undefined;
			const once = (context: Context): Promise<void> => {
				if (shutting === undefined) {
					shutting = acquired.promise.then((value) => (value === undefined ? undefined : shut(value)));
					void shutting.then(unregister, unregister);
				}
				return awaitWithContext(shutting, context);
			};
			const unregister = runtime.value.atEnd(once);
			let now: Opened;
			try {
				now = await open(
					runtime.value,
					{
						settings,
						run,
						plugins,
						composed: () => {
							publishModels();
							changed();
						},
						installed: changed,
						woken: wakeups.woken,
						paired: () => apply(),
						owners: (value) => owners.set(value),
						codemode: () => codemodeIn(chosen.value),
					},
					opening,
				);
			} catch (error) {
				// What it opened was closed (whole, by `open`'s own cleanup): nothing is left to close, the obligation is
				// done.
				acquired.resolve(undefined);
				unregister();
				throw error;
			}
			acquired.resolve(now);
			// Ended while it opened (a restore since erases nothing): what opened closes, and nothing of it starts.
			if (closing()) {
				await once(opening);
				throw ENDING;
			}
			return { ...now, once };
		},
		// The registration is taken back once the close settled (`once`), also when this wait is cut short.
		async (value, _reason, context) => value.once(context),
	);
	/**
	 * Applies what the agent holds now: the holding `AppliedHolding` chooses (the newest published one whose pair is
	 * live, else the last applied while its pair is), with the tables; none clears the parts (they change nothing for
	 * the inputs they were given last).
	 */
	const apply = (): void => {
		// Nothing starts once the work ended (no part is given, no effect runs).
		if (over()) return;
		const { parts: given, applied } = opened.value;
		const now = applied.choose(holding.value);
		chosen.set(now);
		if (now === undefined) given.withdraw();
		else given.apply(now, tablesNow());
	};
	/** The tables as they are now: the last object while none changed. */
	const tablesNow = (): Tables => {
		const last = tables;
		if (
			last?.parts === parts.value &&
			last.interfaces === interfaces.value &&
			last.tools === tools.value &&
			last.owners === owners.value
		)
			return last;
		tables = { parts: parts.value, interfaces: interfaces.value, tools: tools.value, owners: owners.value };
		return tables;
	};
	// A queued notification can be older than the contribution already applied at readiness.
	const applyPlugins = (): void => {
		if (!over()) opened.value.parts.plugins(plugins.value);
	};
	/**
	 * Waits, all of it within `READY_MS`, until the holding's first value is known (when a plugin gives one) and
	 * applied, and then, both at once, the parts are ready with their effects run and the follower has written what the
	 * settings and the models allow (the settings and the holding come apart, and a worker's first input must run on the
	 * row's model; settings known as none don't delay). A give started while the settings
	 * were waited for (a model provider added) is waited for too, then the settings again, as its models may offer a
	 * choice still to write; settings that changed meanwhile ask the parts' readiness again (a new choice may wait for
	 * its model's definition). A send or retry waits for its own missing model while its provider is reloading.
	 * `null` targets the main conversation; `undefined` only waits for shared readiness. Past the bound, or on a
	 * failure, it goes on, reported; the session's work ending ends it at once, unreported; the caller's own
	 * cancellation stays one and lets go of the caller at once (each shared wait a `Completion` the caller leaves).
	 */
	const ready = async (
		context: Context,
		conversation?: ConversationKey | null,
		expectedModel?: ModelChoice,
	): Promise<void> => {
		const { context: bound, cancel } = withCancel(context);
		if (over()) return cancel();
		const timer = setTimeout(() => cancel(new Error(`not ready in ${READY_MS} ms`)), READY_MS);
		// The end stops the wait: its Durable is closing, and what waited goes no further. (Rejects at the wait's end.)
		until(ended, (over) => over, bound).then(
			() => cancel(ENDED),
			() => {},
		);
		let waiting = "the holding";
		try {
			await until(holding, (value) => value !== undefined, bound);
			apply();
			for (;;) {
				const generation = opened.value.parts.generation;
				const current = settings.value;
				waiting = "the parts";
				// The parts' readiness is for the settings now (a changed choice may wait for a model's definition).
				await opened.value.parts.ready(bound, () => settings.value);
				waiting = "the settings";
				const models = opened.value.parts.models;
				await opened.value.settings.applied(bound, conversation ?? undefined, expectedModel);
				// A contribution can change during either wait, before its notification runs. Releasing a plugin
				// name can also let a waiting model provider in, so its models need the settings applied again.
				applyPlugins();
				if (opened.value.parts.models !== models) continue;
				// Ready means ready for the settings as they are now: changed during either wait, it goes round again.
				if (opened.value.parts.generation !== generation || settings.value !== current) continue;
				// An expected pick has already been applied with its model offered by the current catalog.
				if (conversation === undefined || expectedModel !== undefined || over()) break;
				const published = holding.value;
				if (published?.reloading === undefined && chosen.value?.reloading === undefined) break;
				if (published !== chosen.value) {
					// A recovery can publish a new holding before its queued apply runs.
					apply();
					if (opened.value.parts.generation !== generation || opened.value.parts.models !== models) continue;
				}
				// During a hand-over the published holding can disappear before the applied one is replaced.
				const appliedHolding = chosen.value;
				const reloading: ReadonlySet<string> | undefined = appliedHolding?.reloading;
				if (!reloading?.size) break;
				const known = current?.known ? current : undefined;
				const key = conversation ?? known?.main;
				if (key === undefined) break;
				waiting = "the model provider";
				const own = known?.conversations.get(key)?.model;
				let saved: AgentState["model"];
				if (own === undefined || own === null) {
					saved = (await opened.value.durable.snapshot(AgentDoc, conversationId(key), bound))?.model;
					if (over()) break;
					apply();
					applyPlugins();
					if (
						chosen.value !== appliedHolding ||
						settings.value !== current ||
						opened.value.parts.models !== models ||
						opened.value.parts.generation !== generation
					)
						continue;
				}
				const choice = own ?? (saved === undefined ? opened.value.settings.modelForUnsetAgent(key) : undefined);
				const provider = choice?.provider ?? saved?.provider;
				const model = choice?.model ?? saved?.modelId;
				if (provider === undefined || !reloading.has(provider)) break;
				if (model === undefined || models.getModel(provider, model) !== undefined) break;

				const { context: watch, cancel: stop } = withCancel(bound);
				const waits = [
					until(chosen, (value) => value !== appliedHolding, watch),
					until(settings, (value) => value !== current, watch),
					until(modelCatalog, (value) => value.models !== models, watch),
				];
				try {
					await Promise.race(waits);
				} finally {
					stop();
					await Promise.allSettled(waits);
				}
				apply();
			}
		} catch (error) {
			if (context.abortSignal?.aborted === true) throw error;
			if (over()) return;
			if (expectedModel !== undefined && waiting === "the settings") throw modelNotApplied();
			const why = bound.abortSignal?.aborted === true ? `not ready in ${READY_MS} ms` : "failed";
			const pending = waiting === "the parts" ? opened.value.parts.pendingReadiness() : [];
			const detail = pending.length === 0 ? "" : ` (${pending.join(", ")})`;
			reportError(
				`pi-roam harness: ${runtime.value.session}: ${waiting} ${why}${detail}`,
				error,
				BACKGROUND_CONTEXT,
			);
			if (expectedModel !== undefined)
				throw invalid("args", "harness: the session is not ready", {
					message: messages.message("sessionNotReady"),
				});
		} finally {
			clearTimeout(timer);
			cancel();
		}
	};
	self.contribute(
		WorkerBusy,
		self.derive([active, deadline], ([now, { wakeAt }]) => (now || wakeAt !== undefined ? 1 : 0)),
	);
	self.on(holding, apply);
	self.on(parts, apply);
	self.on(interfaces, apply);
	self.on(tools, apply);
	self.on(owners, apply);
	self.on(plugins, applyPlugins);
	// The settings are written into the conversations' agents when they, run agent defaults, or models change, never at a submit.
	self.on(settings, changed);
	self.on(run, changed);
	// Nothing is written once the work ended: its Durable is closing.
	self.on(changes, (_value, ctx) => (over() ? undefined : opened.value.settings.follow(ctx)));
	// The work the last worker left resumes once what the agent holds is applied and ready, unless the session's work
	// ended meanwhile (its Durable is closing).
	self.onLive(async (ctx) => {
		publishModels();
		await ready(ctx);
		if (!over()) wakeups.resumed();
	});
	// The end freezes the work (Durable's close, registered as the worker's end step at the open, not an abort: an
	// abort enables scheduling first, so a paused harness would start work at the end) and ends the worker, as whoever
	// sees the end first does (the sessions plugin's follower, as it publishes it); a restore starts a new one.
	self.on(ended, ({ value: now }) => {
		if (now) runtime.value.end();
	});
	/**
	 * The main conversation the settings name, once they are known; refused where there are none (no session here, so
	 * no main conversation to send to).
	 */
	const mainNow = async (context: Context): Promise<ConversationKey> => {
		const known = await until(settings, (value) => value !== undefined, context);
		if (known === null || known === undefined)
			throw invalid("args", "harness: no session's settings here: a send needs its conversation");
		// Ended before any settings were known: no main conversation, and the work is over.
		if (!known.known)
			throw forbidden("harness: this session's work ended", { message: messages.message("workEnded") });
		return known.main;
	};
	/** Refuses a send once the session's work ended. */
	const refuseEnded = (): void => {
		if (over()) throw forbidden("harness: this session's work ended", { message: messages.message("workEnded") });
	};
	/**
	 * Admits `submission` into `target`, checking `expectedModel` in the same commit when the sender named one: another
	 * choice can land while a send or retry is being prepared, without configuring the agent or pinning later requests.
	 */
	const admitSubmission = async (
		target: Conversation,
		submission: SubmissionDraft,
		expectedModel: ModelChoice | undefined,
		context: Context,
	): Promise<SubmissionId> => {
		if (expectedModel === undefined) return (await target.submit(submission, context)).id;
		return opened.value.durable.commit(async (tx) => {
			const agent = await tx.doc(AgentDoc, target.id);
			if (!modelApplied(agent, expectedModel)) throw modelNotApplied();
			refuseEnded();
			return target.admit(tx, submission);
		}, context);
	};
	const harness: OpenHarness = {
		get models() {
			return opened.value.parts.models;
		},
		get durable() {
			return opened.value.durable;
		},
		get media() {
			return opened.value.durable.media;
		},
		get closing() {
			return closing();
		},
		deadline,
		active,
		get objects() {
			return opened.value.parts.objects;
		},
		location: (conversation, context) => opened.value.settings.location(conversationId(conversation), context),
		locations,
		env: (location, context) => opened.value.env(location, context),
		compactionPolicy: (conversation, context) =>
			opened.value.settings.compactionPolicy(conversationId(conversation), context),
		moveLocation: async ({ conversation, location }, context) => {
			await ready(context);
			refuseEnded();
			// Task-owned conversations may exist only in Durable, without a registered agent or a report.
			if (conversation !== undefined) {
				const target = await opened.value.durable.conversation(conversationId(conversation), context);
				if (target === undefined) throw invalid("args", `harness: no conversation ${conversation}`);
				refuseEnded();
			}
			const objects = opened.value.parts.objects;
			if (objects === undefined)
				throw invalid("args", "harness: no session's objects here: a move needs the session");
			const agent = withTicks(objects.agent, "configure");
			if (agent === undefined) throw forbidden("harness: the session's agents cannot move the conversation");
			return agent.moveLocation({ ...(conversation === undefined ? {} : { conversation }), location }, context);
		},
		ready,
		submit: async (
			conversation,
			{ text, requestId, author, whenBusy, maxTurns, expectedModel, mentions, entry, chat },
			context,
		) => {
			if (entry !== undefined && RESERVED_KINDS.has(entry.kind))
				throw invalid("args", `harness: ${entry.kind} is an entry kind the transcript draws itself`);
			if (maxTurns !== undefined) {
				const error = validateMaxTurns(maxTurns);
				if (error !== undefined) throw invalid("args", `harness: invalid maxTurns: ${error}`);
			}
			// The send's one deadline: readiness and the mentions' expansion share the ready bound.
			const deadline = epochPlus(epochNow(), READY_MS);
			await ready(context, conversation ?? null, expectedModel);
			refuseEnded();
			const expanded = mentions === undefined ? { text, mentions: NO_MENTIONS } : await mentions(deadline, context);
			refuseEnded();
			const { durable, parts } = opened.value;
			const key = conversation ?? (await mainNow(context));
			const target = await durable.conversation(conversationId(key), context);
			if (target === undefined) throw invalid("args", `harness: no conversation ${key}`);
			const placed = await prepareAttachments(
				expanded.mentions,
				target,
				parts,
				durable.media,
				runtime.value.images,
				context,
			);
			// Again at the write: the work may have ended (its Durable closing) while the conversation was looked up; a
			// send submitted before the end is frozen with the rest of the work.
			refuseEnded();
			const draft = {
				...inputDraft(author, expanded.text, placed, entry, chat),
				requestId,
				whenBusy,
				...(maxTurns === undefined ? {} : { maxTurns }),
			};
			return admitSubmission(target, draft, expectedModel, context);
		},
		continueRun: async (conversation, { expectedModel }, context) => {
			await ready(context, conversation ?? null, expectedModel);
			refuseEnded();
			const { durable } = opened.value;
			const key = conversation !== undefined ? conversation : await mainNow(context);
			const target = await durable.conversation(conversationId(key), context);
			if (target === undefined) throw invalid("args", `harness: no conversation ${key}`);
			const continuation = { type: "continue" as const };
			refuseEnded();
			await admitSubmission(target, continuation, expectedModel, context);
		},
	};
	// Before the harness applies the holding, no providers are offered.
	const modelCatalog = self.writable<SessionModelCatalog>({ harness, models: createModels() });
	self.contribute(SessionHarness, harness);
	self.contribute(SessionModelCatalog, modelCatalog);
}

/** Entry kinds no drawn input takes: Durable's own and the harness's input, which the transcript draws itself. */
const RESERVED_KINDS: ReadonlySet<string> = new Set([
	INPUT_ENTRY,
	UserEntry.kind,
	AssistantEntry.kind,
	ToolResultEntry.kind,
	CompactionEntry.kind,
	ResetEntry.kind,
	SystemEntry.kind,
]);

/** Whether `expectedModel` is the provider, model, thinking level and optional persistence settings applied to `agent`. */
function modelApplied(agent: AgentState, expectedModel: ModelChoice): boolean {
	return (
		agent.model?.provider === expectedModel.provider &&
		agent.model.modelId === expectedModel.model &&
		(agent.thinkingLevel ?? "off") === expectedModel.thinking &&
		(expectedModel.persistence === undefined || agent.persistence === expectedModel.persistence) &&
		(expectedModel.renewPersistentDeadline === undefined ||
			agent.renewPersistentDeadline === expectedModel.renewPersistentDeadline)
	);
}

/**
 * `mentions` with each image fitted to `target`'s model (Durable's `fitImages`, as a tool's result is) and every media
 * attachment externalized into Durable's `MediaBlobStore` according to the shared threshold policy (video, documents,
 * and large image/audio become deferred `blobRef` entries; small inline image/audio stay inline). An image that can't
 * be fitted is left out with a note right after it. Returns `mentions` unchanged when no mention carries media.
 */
async function prepareAttachments(
	mentions: readonly ExpandedMention[],
	target: Conversation,
	parts: AgentParts,
	media: MediaBlobStore,
	processor: ImageProcessor,
	context: Context,
): Promise<readonly ExpandedMention[]> {
	if (!mentions.some(({ content }) => content.some((block) => block.type !== "text"))) {
		return mentions;
	}
	const hasImages = mentions.some(({ content }) => content.some((block) => block.type === "image"));
	const agent = hasImages ? await target.agent(context) : undefined;
	const ref = agent?.model;
	const limits = imageLimits(
		ref === undefined ? undefined : parts.models.getModel(ref.provider, ref.modelId),
		agent?.images?.autoResize,
	);
	return Promise.all(
		mentions.map(async ({ mention, content }) => {
			const blocks: ExpandedContent[] = [];
			for (const block of content) {
				if (block.type === "text") {
					blocks.push(block);
					continue;
				}
				if (block.type === "image") {
					blocks.push(...(await prepareImage(block, limits, media, processor)));
					continue;
				}
				blocks.push(...toExpandedContent(await externalizeContent([block], media)));
			}
			return { mention, content: blocks };
		}),
	);
}

/**
 * Fits an inline or already-deferred image block to `limits`, then applies Durable's shared externalization policy.
 * An already-deferred image that fits unchanged reuses its existing blob reference without re-writing.
 */
async function prepareImage(
	block: Extract<ExpandedContent, { type: "image" }>,
	limits: ReturnType<typeof imageLimits>,
	media: MediaBlobStore,
	processor: ImageProcessor,
): Promise<readonly ExpandedContent[]> {
	if (isStoredMedia(block)) {
		await externalizeContent([block], media);
		const bytes = await media.read(block.blobRef);
		if (bytes === undefined) {
			return [block];
		}
		const inline: ImageContent = {
			type: "image",
			data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
			mimeType: block.mimeType,
			...(block.width === undefined ? {} : { width: block.width }),
			...(block.height === undefined ? {} : { height: block.height }),
			...(block.resolution === undefined ? {} : { resolution: block.resolution }),
		};
		const fitted = await fitImages([inline], limits, processor);
		if (fitted.kind === "unchanged") {
			return [block];
		}
		const result = toExpandedContent(await externalizeContent(fitted.content, media));
		if (fitted.notes.length > 0) {
			result.push({ type: "text", text: fitted.notes.join(" ") });
		}
		return result;
	}
	const fitted = await fitImages([block], limits, processor);
	const kept = fitted.kind === "unchanged" ? [block] : fitted.content;
	const result = toExpandedContent(await externalizeContent(kept, media));
	if (fitted.kind === "fitted" && fitted.notes.length > 0) {
		result.push({ type: "text", text: fitted.notes.join(" ") });
	}
	return result;
}

/** Narrow `externalizeContent` output (which never introduces provider/file sources) back to `ExpandedContent[]`. */
function toExpandedContent(parts: readonly PersistedContent[]): ExpandedContent[] {
	const result: ExpandedContent[] = [];
	for (const part of parts) {
		if (part.type === "text" || isStoredMedia(part) || part.type === "image" || part.type === "audio") {
			result.push(part);
			continue;
		}
		if (part.data !== undefined) {
			result.push(part);
		}
	}
	return result;
}

/** The registries and writables the harness opens with, read at each use. */
type Sources = {
	readonly settings: RegistryValue<SessionSettings | undefined | null>;
	readonly run: RegistryValue<RunSettings>;
	readonly plugins: RegistryValue<Plugins>;
	/** Told each new `Models` the parts compose. */
	readonly composed: () => void;
	/**
	 * Told each change of the installed tools while a subagent has an allowlist (its Durable filter is made of them).
	 */
	readonly installed: () => void;
	/** Durable's `onWake`. */
	readonly woken: (wake: Wake) => void;
	/** Told each state change of the holding's pair (`PairWatch`). */
	readonly paired: () => void;
	/** Told each value of the interfaces' owners (`ThingKindsView.interfaces`). */
	readonly owners: (owners: Owners) => void;
	/** Code mode for the agents now, read at each use. */
	readonly codemode: () => CodemodeChoice;
};

/**
 * Durable on the session's store, paused, with the harness's own extensions and the always-installed ones installed
 * (code mode, the senders section, the `HarnessPlugins` ones, image fitting), and the root conversation made. Its base
 * context is the background one (aborted with the opening), carrying the worker's host for `chord()`: every task phase
 * inherits it.
 */
async function open(runtime: WorkerRuntime, sources: Sources, opening: Context): Promise<Opened> {
	const toolSearch = await loadToolSearchExtension();
	// Chord gives every opener's context a signal (aborted when the object closes).
	const { context, cancel } = withCancel(
		withChordHost(runtime.host, withAbortSignal(opening.abortSignal!, BACKGROUND_CONTEXT)),
	);
	const registry = createRegistry();
	// Made before Durable opens: its open publishes the commit that puts the runs a stopped worker left back to pending,
	// and Durable reads its settings for that publication (and for each run end it delivers), whose selection names code
	// mode. Its sandbox is made at the first script, so making it early costs nothing.
	const codemode = sessionCodemode(
		() => workerSandbox(runtime.codemode),
		() => {
			const now = sources.codemode();
			return now.kind === "on" ? now.maxOutputTokens : undefined;
		},
		() => {
			const now = sources.codemode();
			return now.kind === "on" && now.models && parts.models.getProviders().length > 0;
		},
		// The providers plugin is optional and can connect or reload independently of this harness.
		() => runtime.host.usableRegistry(TypedModels)?.value,
	);
	// Both need the open Durable and are assigned right after its open returns. Nothing its open awaits ends a run or
	// makes a conversation (the reconcile pass it schedules publishes only after it returns), so it asks for the models,
	// environments and its creation hook, and `settings` for the models or this Durable, only for later work: a task
	// once work resumes, the root made below, a run end.
	let parts!: AgentParts;
	let durable!: Harness;
	// Background facets also ask for environments. Keep the caller's cancellation and trace, but resolve as this worker.
	const env: OpenHarness["env"] = (location, ctx) => parts.env(location, withChordHost(runtime.host, ctx));
	const settings = new ConversationSettings({
		// Ended before any settings were known: nothing is wanted anywhere, as with no session here.
		settings: () => (sources.settings.value?.known === false ? null : sources.settings.value),
		run: () => sources.run.value,
		models: () => parts.models,
		installed: () => registry.snapshot(),
		codemode: () => codemode,
		toolSearch,
		registry,
		durable: () => durable,
	});
	// A failed open closes what it acquired whole, under no caller's context (the opening's may be what aborted it).
	let close = async () => cancel();
	try {
		let transport: { timeoutMs: number; fetch: typeof fetch } | undefined;
		const storage = await StoreStorage.open(runtime.store, STORAGE_OWNER, context);
		close = async () => {
			await storage.close(BACKGROUND_CONTEXT);
			cancel();
		};
		durable = await Harness.open(
			storage,
			{
				models: () => parts.models,
				images: runtime.images,
				// Every model request through the harness (runs, compaction, hooks, tools, the prompt cache refreshes that
				// replay a request's options) ends its `User-Agent` in `pi-roam`. The attribution is pi's on purpose (Durable's
				// default, `PI_ATTRIBUTION`): OpenRouter counts Roam's requests in pi's app and keeps that app's title.
				identity: { client: "pi-roam" },
				registry,
				// The base selection is the harness's: every installed extension but the conversations' own replies, and
				// code mode only while it is on. Roam-only `agent` defaults are reconciled into `AgentDoc` by `ConversationSettings`.
				settings: () => {
					const { agent: _agent, ...durableSettings } = sources.run.value;
					const stream = durableSettings.stream;
					const timeoutMs = stream?.timeoutMs;
					if (timeoutMs !== undefined && stream?.fetch === undefined) {
						if (transport?.timeoutMs !== timeoutMs) transport = { timeoutMs, fetch: httpIdleFetch(timeoutMs) };
						durableSettings.stream = { ...stream, fetch: transport.fetch };
					}
					return {
						...durableSettings,
						...(sources.settings.value?.known && sources.settings.value.images
							? { images: sources.settings.value.images }
							: {}),
						extensions: settings.selection(registry.snapshot(), sources.codemode().kind === "on"),
					};
				},
				// Where the conversation works now: a move applies from its next request or tool call.
				env: async ({ conversationId }, ctx) => {
					const at = await settings.location(conversationId, ctx);
					return at === undefined ? undefined : env(at, ctx);
				},
				conversationCreated: settings.created,
				onWake: sources.woken,
				onReport: (report) => reportError(`pi-roam harness: ${runtime.session}`, report, BACKGROUND_CONTEXT),
			},
			context,
		);
		// A subagent's tools allowlist is made of the tools installed now: a change of them is followed while there is
		// one, but not the follower's own reply installs (the follow under way takes them). Counted after the install
		// returns: a listener runs inside `install`, which may be inside a follow.
		const unsubscribe = registry.subscribe(() => {
			if (settings.allowlists() && !settings.installing()) queueMicrotask(sources.installed);
		});
		context.abortSignal!.addEventListener("abort", unsubscribe, { once: true });
		close = async () => {
			await durable.close(BACKGROUND_CONTEXT);
			cancel();
		};
		// Held with the harness's context, released at its close: an interface's namespace takes its owner's description.
		follow(hold(ThingKindsView, {}, context).interfaces, sources.owners, context);
		// Code mode first, so its section leads the prompt; the senders section right after it, before every part's.
		const own = {
			before: [codemode, toolSearch, SENDERS, staySilent(durable)],
			after: [REPLIES, createFitImagesExtension(runtime.images)],
		};
		parts = new AgentParts(
			{
				registry,
				session: runtime.session,
				own,
				plugins: sources.plugins.value,
				effects: effectsOf(durable),
				composed: sources.composed,
				readyMs: READY_MS,
			},
			context,
		);
		const applied = new AppliedHolding(sources.paired, context, LOADING_MS);
		// The root conversation exists from the first open on: the transcript and the reporter follow it while it is
		// main.
		await durable.root(context);
		return { durable, parts, env, applied, settings, cancel };
	} catch (error) {
		await close();
		throw error;
	}
}
