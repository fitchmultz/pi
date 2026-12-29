// The harness plugin's contract (`@earendil-works/pi-roam/v1/harness`, target §9): conversations' names, places and models,
// and who sent an input. Data only; browser-safe (Durable's types only, nothing of Durable loads).

import type { ConversationId, InputEntry, MediaBlobRef, PersistedContent, UserInput } from "@earendil-works/pi-durable";
import {
	arr,
	type Brand,
	bool,
	calculateContextTokens,
	checkValue,
	estimateContentTokens,
	estimateMessageTokens,
	FolderPath,
	int,
	type JsonValue,
	lit,
	map,
	num,
	obj,
	oneOf,
	opt,
	PersonId,
	PluginName,
	Session,
	SessionId,
	type Static,
	str,
	ThingId,
	TypedPath,
	union,
	unknown,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { MentionTypeName } from "@earendil-works/pi-roam/v1/mentions";
import type { ModelId, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { senderText } from "./own.ts";
import { harnessPlugin } from "./plugin.ts";

// The agent tools interface, under whose heading a place's Settings groups every kind giving the agents tools.
export { AgentTools } from "./agent-tools-interface.ts";
// Code mode: whether the agents get it, and a script's default output budget.
export {
	CODEMODE_CHANGE_FIELDS,
	CodemodeChange,
	CodemodeId,
	CodemodeInput,
	CodemodeKind,
	CodemodeValues,
	DEFAULT_MAX_OUTPUT_TOKENS,
	MaxOutputTokens,
} from "./codemode-kind.ts";
// The plugin's message catalog, for translations (`translations`).
export { messages } from "./messages.ts";
// The places and things tools: which tools of `pi__things__workspace` the agents get.
export { PLACES_SWITCHES, type PlacesToolsId, PlacesToolsKind } from "./places-kind.ts";
// The declaration of an agent tools kind that only switches tools on and off.
export {
	MANAGE,
	MANAGED,
	ManageOff,
	manageValue,
	switchesValue,
	switchOf,
	switchSchemas,
	toolSwitches,
} from "./tool-switches.ts";
// Pure token estimators from Durable, browser- and worker-safe (Posthorse / context budgeting seam).
export { calculateContextTokens, estimateContentTokens, estimateMessageTokens };

/** Durable's `ConversationId` as decimal text: a conversation's one spelling outside Durable (as on main). */
export const ConversationKey = str<ConversationKey>({ max: 20, pattern: "^[1-9][0-9]*$" });

/**
 * A conversation's key (see `ConversationKey`): made only by `conversationKey`. Its brand's name is the harness's own
 * (`<plugin>.<noun>`), so another plugin's conversation id never passes for it.
 */
export type ConversationKey = Brand<string, "pi.harness.conversation">;

/** The key of Durable's conversation `id`. */
export function conversationKey(id: ConversationId): ConversationKey {
	return String(id) as ConversationKey;
}

/** Durable's conversation id of `key` (a key is the decimal text of an id: `ConversationKey`). */
export function conversationId(key: ConversationKey): ConversationId {
	// Durable's ids are numbers branded by Durable; a key spells one.
	return Number(key) as ConversationId;
}

/**
 * A conversation's tools allowlist (a subagent's, set by the main agent only): direct tool names (`read`, `bash`) and
 * code-mode namespaces (`pi__markdown_documents__document`); `[]`: no tools at all. `null` on a
 * setting: none of its own, everything the main agent has.
 */
export const ToolsAllowlist = arr(str({ min: 1, max: 200 }));

/** A conversation's tools allowlist (see `ToolsAllowlist`). */
export type ToolsAllowlist = Static<typeof ToolsAllowlist>;

/**
 * Where a conversation works: a machine (its thing's id) and a placed folder on it (`FolderPath`: as the machine spells
 * it, POSIX or Windows), as every location is stored and answered; two are one place exactly when their fields are
 * `===`. A request names one as `LocationInput`, which the server places at the write.
 */
export const Location = obj({ machine: str<MachineId>({ min: 1, max: 200 }), folder: FolderPath });

/** Where a conversation works (see `Location`). */
export type Location = Static<typeof Location>;

/**
 * A location as a request names it: a machine and a full path on it as typed (`TypedPath`), which the server places on
 * that machine (`placedFolder`) before it stores the `Location`.
 */
export const LocationInput = obj({ machine: str<MachineId>({ min: 1, max: 200 }), folder: TypedPath });

/** A location as a request names it (see `LocationInput`). */
export type LocationInput = Static<typeof LocationInput>;

/** The thinking levels, in order (Durable's): what a picker offers. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** How hard the model thinks (Durable's levels). */
export const ThinkingLevel = oneOf(...THINKING_LEVELS);

/** How hard the model thinks (see `ThinkingLevel`). */
export type ThinkingLevel = Static<typeof ThinkingLevel>;

/** How reasoning persists across turns: standard fixed effort or persistent reasoning. */
export const REASONING_PERSISTENCE_MODES = ["standard", "persistent"] as const;

/** Reasoning persistence mode (Durable's `ReasoningPersistence`). */
export const ReasoningPersistence = oneOf(...REASONING_PERSISTENCE_MODES);

/** Reasoning persistence mode (see `ReasoningPersistence`). */
export type ReasoningPersistence = Static<typeof ReasoningPersistence>;

/** How reasoning summaries are displayed when a provider supports omitting them. */
export const THINKING_DISPLAY_MODES = ["summarized", "omitted"] as const;

/** Thinking display mode (Durable's `ConversationStreamOptions.thinkingDisplay`). */
export const ThinkingDisplay = oneOf(...THINKING_DISPLAY_MODES);

/** Thinking display mode (see `ThinkingDisplay`). */
export type ThinkingDisplay = Static<typeof ThinkingDisplay>;

/** Provider service tier preference for model requests. */
export const SERVICE_TIERS = ["auto", "default", "flex", "priority", "standard_only"] as const;

/** Service tier preference (Durable's `ConversationStreamOptions.serviceTier`). */
export const ServiceTier = oneOf(...SERVICE_TIERS);

/** Service tier preference (see `ServiceTier`). */
export type ServiceTier = Static<typeof ServiceTier>;

/** Stream and retry controls checked independently when plugins contribute settings. */
export const STREAM_FIELDS = {
	timeoutMs: opt(int({ min: 0 })),
	websocketConnectTimeoutMs: opt(int({ min: 0 })),
	maxRetries: opt(int({ min: 0 })),
	maxRetryDelayMs: opt(int({ min: 0 })),
	thinkingDisplay: opt(ThinkingDisplay),
	serviceTier: opt(ServiceTier),
	disableContinuation: opt(bool()),
};

export const RETRY_FIELDS = {
	enabled: opt(bool()),
	maxRetries: opt(int({ min: 0 })),
	baseDelayMs: opt(int({ min: 0 })),
	maxAgentDelayMs: opt(int({ min: 0 })),
};

export const StreamOptionsSettings = obj(STREAM_FIELDS);

/** Validated stream options (see `StreamOptionsSettings`). */
export type StreamOptionsSettings = Static<typeof StreamOptionsSettings>;

/** Native provider-side compaction summary modes. */
export const COMPACTION_PROVIDER_SUMMARIES = ["off", "auto", "prefix", "window"] as const;

/** Provider compaction summary mode (Durable's `CompactionProviderSummary`). */
export const CompactionProviderSummary = oneOf(...COMPACTION_PROVIDER_SUMMARIES);

/** Provider compaction summary mode (see `CompactionProviderSummary`). */
export type CompactionProviderSummary = Static<typeof CompactionProviderSummary>;

/** Original conversation compaction fields, before provider summaries and search-tool pruning. */
export const COMPACTION_FIELDS_V1 = {
	enabled: opt(bool()),
	reserveTokens: opt(int({ min: 0 })),
	keepRecentTokens: opt(int({ min: 0 })),
	backgroundTokens: opt(int({ min: 0 })),
};

/** Durable's policy fields shared by run settings and conversation overrides. */
const POLICY = {
	...COMPACTION_FIELDS_V1,
	providerSummary: opt(CompactionProviderSummary),
	pruneSearchTools: opt(bool()),
};
export const CompactionSettings = obj({ ...POLICY, modelOverrides: opt(map(obj(POLICY))) });

/** Positive integer cap on tool rounds per run (matches Durable's `AgentChange.maxTurns`). */
export const MaxTurns = int({ min: 1 });

/** Positive integer cap on tool rounds per run (see `MaxTurns`). */
export type MaxTurns = Static<typeof MaxTurns>;

/** Validates `maxTurns` as a safe positive integer (`>= 1`), returning an error description or `undefined`. */
export function validateMaxTurns(value: unknown): string | undefined {
	return checkValue(MaxTurns, value);
}

/** Validates typed stream control options. */
export function validateStreamOptions(value: unknown): string | undefined {
	return checkValue(StreamOptionsSettings, value);
}

/**
 * A model choice's fields (`ModelChoice`'s), bounds included: what another form of a choice builds on (a config file
 * naming the provider by key keeps the provider's bound beside it).
 */
export const MODEL_CHOICE_FIELDS = {
	provider: str<ProviderId>({ max: 200 }),
	model: str<ModelId>({ max: 200 }),
	thinking: ThinkingLevel,
	persistence: opt(ReasoningPersistence),
	renewPersistentDeadline: opt(bool()),
};

/**
 * A model choice: the model provider (its thing's id: a provider is registered under it), the model's id there,
 * the thinking level, and optional reasoning persistence settings.
 */
export const ModelChoice = obj(MODEL_CHOICE_FIELDS, { title: "ModelChoice" });

/** A model choice (see `ModelChoice`). */
export type ModelChoice = Static<typeof ModelChoice>;

/** Model metadata checked when validating a `ModelChoice`'s persistence and thinking compatibility. */
export type ModelPersistenceCapability = {
	readonly reasoning?: boolean;
	readonly thinkingLevels?: readonly ThinkingLevel[];
	readonly persistent?: { readonly clocks: readonly ("hosted" | "client")[] };
};

/** Result of checking whether a `ModelChoice` is compatible with a model's capabilities. */
export type ModelChoiceCompatibility =
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly reason: "unsupported_persistent" | "unsupported_thinking";
			readonly message: string;
	  };

/**
 * Validates whether `choice` is compatible with `capability`:
 * - `persistence: "persistent"` requires a reasoning model declaring at least one persistent clock; any thinking value
 *   is valid because persistent mode replaces fixed effort while preserving the prior effort for switching back.
 * - In standard mode, when `strictThinking` is set and `thinkingLevels` are provided, `choice.thinking` must be offered.
 */
export function validateModelChoiceCompatibility(
	choice: ModelChoice,
	capability: ModelPersistenceCapability,
	options?: { readonly strictThinking?: boolean },
): ModelChoiceCompatibility {
	if (choice.persistence === "persistent") {
		if (
			capability.reasoning === false ||
			capability.persistent === undefined ||
			capability.persistent.clocks.length === 0
		) {
			return {
				ok: false,
				reason: "unsupported_persistent",
				message: `model ${choice.model} does not support persistent reasoning`,
			};
		}
		return { ok: true };
	}
	if (
		options?.strictThinking === true &&
		capability.thinkingLevels !== undefined &&
		capability.thinkingLevels.length > 0 &&
		!capability.thinkingLevels.includes(choice.thinking)
	) {
		return {
			ok: false,
			reason: "unsupported_thinking",
			message: `model ${choice.model} does not support thinking level "${choice.thinking}"`,
		};
	}
	return { ok: true };
}

/** Whether two model choices are equal, field by field (distinguishing omitted/inherited fields from explicit values). */
export function sameModelChoice(a: ModelChoice | null | undefined, b: ModelChoice | null | undefined): boolean {
	if (a == null || b == null) return a === b;
	return (
		a.provider === b.provider &&
		a.model === b.model &&
		a.thinking === b.thinking &&
		a.persistence === b.persistence &&
		a.renewPersistentDeadline === b.renewPersistentDeadline
	);
}

/**
 * The entry kind of every input the harness places (Durable's input entry: its `model` is the input's user message,
 * its data `InputData`). A `pi.user` entry is Durable's own: a hook's continuation.
 */
export const INPUT_ENTRY = harnessPlugin.id("input");

/**
 * Who sent an input, by what renders at once and the id for later lookups: a person (their id, and their name when
 * they sent it); another session's agent (its session, and the session's name then); a subagent's report to the main
 * conversation (its conversation, its name when it reported, and how the run it reports ended: answered, failed, or
 * stopped by a person); an agent of this session writing to another (its conversation and its name: the main agent's
 * message to a subagent, `main` set as it was the main conversation when it wrote; a subagent's to the main agent or a
 * sibling); a plugin's server code speaking for no person (a webhook's news: the plugin's name, and the name it signs
 * with). Written by trusted code from who called, never from what a page says. Stored in entries (never migrated): a
 * kind or an outcome may only be added.
 */
export const InputAuthor = union([
	obj({ kind: lit("person"), person: PersonId, name: str() }),
	obj({ kind: lit("agent"), session: SessionId, name: str() }),
	obj({
		kind: lit("subagent"),
		conversation: ConversationKey,
		name: str(),
		outcome: oneOf("answered", "failed", "stopped"),
	}),
	obj({ kind: lit("conversation"), conversation: ConversationKey, name: str(), main: opt(lit(true)) }),
	obj({ kind: lit("plugin"), plugin: PluginName, name: str() }),
]);

/** Who sent an input (see `InputAuthor`). */
export type InputAuthor = Static<typeof InputAuthor>;

/**
 * A send's mention as its expansion takes it: its type and subject (checked against the type's schema at send), its
 * label, and where its words (`@<label>`) are in the said text block (UTF-16 offsets, `end` exclusive). The fields
 * `SentMention` and `ExpandedMention` build on.
 */
const PLACED_FIELDS = {
	// `MentionTypeName`'s bounds, repeated: the mentions contract imports this one (`ConversationKey`), so this one
	// can't import its schema.
	type: str<MentionTypeName>({ min: 1, max: 200 }),
	subject: unknown(),
	label: str(),
	at: int({ min: 0 }),
	end: int({ min: 0 }),
};

/** A send's mention as its expansion takes it (see `PLACED_FIELDS`): the mentions plugin's `Expansion`. */
export const PlacedMention = obj(PLACED_FIELDS);

/** A send's mention as its expansion takes it (see `PlacedMention`). */
export type PlacedMention = Static<typeof PlacedMention>;

/**
 * How a mention's expansion went: `expanded` whole, `cut` to the budget, `unavailable` to the agent, `failed`, or
 * `over` the input's budget.
 */
const OUTCOME = oneOf("expanded", "cut", "unavailable", "failed", "over");

/**
 * A mention as an input stores it (`InputData.mentions`): a `PlacedMention` (its subject `null` when the worker had no
 * such type: nothing unchecked is stored), how many content blocks its expansion added after the said text, and how
 * its expansion went. A stored format (entries are never migrated): only optional fields may join it.
 */
export const SentMention = obj({ ...PLACED_FIELDS, blocks: int({ min: 0 }), outcome: OUTCOME });

/** A mention as an input stores it (see `SentMention`). */
export type SentMention = Static<typeof SentMention>;

/**
 * An input entry's data. Later fields come beside `author`, optional, so entries written before them stay valid:
 * `chat`, the chat digest the input carries (its message count; its text block right after the sender block).
 */
type InputData = {
	readonly author: InputAuthor;
	readonly mentions?: readonly SentMention[];
	readonly chat?: { readonly messages: number };
};

/**
 * What people in a session said to each other (chat mode) since the agent last heard, given to the agent with the
 * next input a person sends it: the digest's text the model reads right after the sender block, and how many chat
 * messages it passes on. Written by the sessions plugin; the harness only places it.
 */
export type ChatDigest = { readonly text: string; readonly messages: number };

/** A content-addressed media blob reference (`sha256-<64 lowercase hex>`). */
const MediaBlobRefSchema = str<MediaBlobRef>({ pattern: "^sha256-[0-9a-f]{64}$" });

/** Common fields of a deferred media block stored in Durable's `MediaBlobStore`. */
const MEDIA_BLOB_FIELDS = {
	blobRef: MediaBlobRefSchema,
	sha256: str({ pattern: "^[0-9a-f]{64}$" }),
	size: int({ min: 0 }),
};

const MediaResolution = oneOf("low", "medium", "high");

const VideoOptionsSchema = obj({
	startSec: opt(num({ min: 0 })),
	endSec: opt(num({ min: 0 })),
	fps: opt(num()),
	resolution: opt(oneOf("low", "high")),
	layers: opt(arr(oneOf("frames", "audio", "transcript"))),
	processing: opt(oneOf("auto", "static", "agentic")),
});

const DocumentOptionsSchema = obj({
	startPage: opt(int({ min: 1 })),
	endPage: opt(int({ min: 1 })),
});

const IMAGE_META = {
	mimeType: str(),
	width: opt(int({ min: 0 })),
	height: opt(int({ min: 0 })),
	resolution: opt(MediaResolution),
};

const AUDIO_META = {
	filename: opt(str()),
	mimeType: str(),
	durationSec: opt(num({ min: 0 })),
};

const VIDEO_META = {
	filename: opt(str()),
	mimeType: str(),
	durationSec: opt(num({ min: 0 })),
	options: opt(VideoOptionsSchema),
};

const DOCUMENT_META = {
	filename: str(),
	mimeType: str(),
	pageCount: opt(int({ min: 0 })),
	resolution: opt(MediaResolution),
	options: opt(DocumentOptionsSchema),
};

/** One content block in a mention's expansion: text, or inline or deferred media (never a local file source). */
export const ExpandedContent = union([
	obj({ type: lit("text"), text: str() }),
	obj({ type: lit("image"), data: str(), ...IMAGE_META }),
	obj({ type: lit("image"), ...MEDIA_BLOB_FIELDS, ...IMAGE_META }),
	obj({ type: lit("audio"), data: str(), ...AUDIO_META }),
	obj({ type: lit("audio"), ...MEDIA_BLOB_FIELDS, ...AUDIO_META }),
	obj({ type: lit("video"), data: str(), ...VIDEO_META }),
	obj({ type: lit("video"), ...MEDIA_BLOB_FIELDS, ...VIDEO_META }),
	obj({ type: lit("document"), data: str(), ...DOCUMENT_META }),
	obj({ type: lit("document"), ...MEDIA_BLOB_FIELDS, ...DOCUMENT_META }),
]);

/** One content block in a mention's expansion (see `ExpandedContent`). */
export type ExpandedContent = Static<typeof ExpandedContent>;

/**
 * A mention with its expansion (what `Expansion` answers, the harness places): what the input stores of it (its block
 * count from `content`) and its text and media blocks, as a user message holds them.
 */
export const ExpandedMention = obj({
	mention: obj({ ...PLACED_FIELDS, outcome: OUTCOME }),
	content: arr(ExpandedContent),
});

/** A mention with its expansion (see `ExpandedMention`). */
export type ExpandedMention = Static<typeof ExpandedMention>;

/**
 * A send as the harness places it (what `Expansion` answers): its said text, which a rewrite at send may have replaced
 * (a prompt template filled in), and every mention with its expansion, at its place in that text.
 */
export const ExpandedInput = obj({ text: str(), mentions: arr(ExpandedMention) });

/** A send as the harness places it (see `ExpandedInput`). */
export type ExpandedInput = Static<typeof ExpandedInput>;

/**
 * An input's own entry kind and data (`OpenHarness.submit`'s `entry`): another plugin's kind, drawn by its
 * `entryRenderer` (a page's send, a webhook's news), its data the plugin's.
 */
export type DrawnEntry = { readonly kind: string; readonly data: JsonValue };

/**
 * A drawn input's entry data as stored: the harness's own mark (`harness: "drawn"`: no other plugin's data is taken for
 * one by its shape), its author beside the plugin's data, so who sent it reads the same for every input the harness
 * places. A stored format (entries are never migrated): only optional fields may join it.
 */
type DrawnData = { readonly harness: "drawn"; readonly author: InputAuthor; readonly drawn: JsonValue };

/**
 * An input by `author` as Durable takes it: the model's user message (the sender block, then `chat`'s digest when
 * given, then `said`, then each mention's expansion blocks in order) and the entry it is placed as: the harness's input
 * entry (the author, the mentions with their block counts, none: no `mentions` field; the digest's message count, none:
 * no `chat` field), or `drawn`'s kind with its data beside the author (no mentions, no digest). The one writer of both,
 * so the sender block is always the message's first part, the digest right after it and the expansions its last
 * (`saidParts`). A subagent's report, a plugin's news or a widget's send (a drawn input) is kept through a Stop
 * (Durable's `onAbort: "keep"`): nobody could send it again, so a Stop leaves it queued for the next run. A person's
 * typed message is withdrawn, and the Stop keeps it for its sender's composer to take back (the sessions plugin's
 * `ReturnsDoc`). Another session's agent's message is withdrawn too, and dropped: its sender can send again, so a
 * person's Stop ends a loop of agents writing to each other.
 */
export function inputDraft(
	author: InputAuthor,
	said: string,
	expansions: readonly ExpandedMention[],
	drawn?: DrawnEntry,
	chat?: ChatDigest,
): {
	readonly type: "input";
	readonly content: Exclude<UserInput, string>;
	readonly entry: InputEntry;
	readonly onAbort?: "keep";
} {
	// A drawn input's data is the plugin's: no digest has a place there.
	const digest = drawn === undefined ? chat : undefined;
	const data: InputData = {
		author,
		...(expansions.length === 0
			? {}
			: { mentions: expansions.map(({ mention, content }) => ({ ...mention, blocks: content.length })) }),
		...(digest === undefined ? {} : { chat: { messages: digest.messages } }),
	};
	// Casts: the data is plain JSON (a mention's subject is JSON its type's schema checked, an author is a schema's
	// value), which Durable stores as it is; TypeScript can't see `unknown` subjects or readonly arrays as JSON.
	const entry: InputEntry =
		drawn === undefined
			? { kind: INPUT_ENTRY, data: data as unknown as InputEntry["data"] }
			: {
					kind: drawn.kind,
					data: {
						harness: "drawn",
						author,
						drawn: drawn.data,
					} satisfies DrawnData as unknown as InputEntry["data"],
				};
	const content: PersistedContent[] = [
		{ type: "text", text: senderText(author) },
		...(digest === undefined ? [] : [{ type: "text" as const, text: digest.text }]),
		{ type: "text", text: said },
		...expansions.flatMap(({ content: blocks }) => blocks),
	];
	return {
		type: "input",
		content,
		entry,
		...((author.kind === "person" && drawn === undefined) || author.kind === "agent"
			? {}
			: { onAbort: "keep" as const }),
	};
}

/**
 * Who sent the input `entry` records (a committed entry, or a queued input's `entry`); `undefined` for any other entry,
 * a `pi.user` among them.
 */
export function inputAuthor(
	entry: { readonly kind: string; readonly data?: unknown } | undefined,
): InputAuthor | undefined {
	// Cast: only the harness writes this kind, always with `InputData` (`inputDraft`).
	if (entry?.kind === INPUT_ENTRY) return (entry.data as InputData).author;
	return drawnOf(entry)?.author;
}

/**
 * Drawn input `entry` (a committed entry, or a queued input's `entry`: placed with its own kind, `inputDraft`'s
 * `drawn`): its author and the plugin's data; `undefined` for any other entry, the harness's own input among them.
 */
export function drawnInput(
	entry: { readonly kind: string; readonly data?: unknown } | undefined,
): { readonly author: InputAuthor; readonly data: JsonValue } | undefined {
	const drawn = drawnOf(entry);
	return drawn === undefined ? undefined : { author: drawn.author, data: drawn.drawn };
}

/** Drawn input `entry`'s stored data (see `DrawnData`); `undefined` for any other entry. */
function drawnOf(entry: { readonly kind: string; readonly data?: unknown } | undefined): DrawnData | undefined {
	const data = entry?.data;
	// Trust boundary: another plugin's entry holds any JSON; the harness's mark says it placed this one (`inputDraft`).
	if (entry === undefined || entry.kind === INPUT_ENTRY || typeof data !== "object" || data === null) return undefined;
	return Object.hasOwn(data, "harness") && (data as { harness: unknown }).harness === "drawn"
		? (data as DrawnData)
		: undefined;
}

/**
 * What the sender of input `entry` (a committed entry, or a queued input's `entry`) said: the parts of its user message
 * after the sender block, which `inputDraft` always puts first, and its chat digest right after it (the entry's
 * `chat`), and before its mentions' expansion blocks, which it always puts last (their `blocks` in the entry's data).
 * By position, never by reading text: words a person typed that look like a sender block stay theirs.
 */
export function saidParts<P>(
	parts: readonly P[],
	entry: { readonly kind: string; readonly data?: unknown } | undefined,
): readonly P[] {
	let expansions = 0;
	for (const mention of inputMentions(entry)) expansions += mention.blocks;
	return parts.slice(inputChat(entry) === undefined ? 1 : 2, parts.length - expansions);
}

/**
 * The chat digest input `entry` carries (a committed entry, or a queued input's `entry`): how many chat messages it
 * passed on to the agent; `undefined` for any other entry and for an input without one.
 */
export function inputChat(
	entry: { readonly kind: string; readonly data?: unknown } | undefined,
): { readonly messages: number } | undefined {
	// Cast: only the harness writes this kind, always with `InputData` (`inputDraft`).
	return entry?.kind === INPUT_ENTRY ? (entry.data as InputData).chat : undefined;
}

/**
 * The mentions input `entry` records (a committed entry, or a queued input's `entry`): none for any other entry and for
 * an input without any.
 */
export function inputMentions(
	entry: { readonly kind: string; readonly data?: unknown } | undefined,
): readonly SentMention[] {
	// Cast: only the harness writes this kind, always with `InputData` (`inputDraft`).
	return entry?.kind === INPUT_ENTRY ? ((entry.data as InputData).mentions ?? NO_MENTIONS) : NO_MENTIONS;
}

const NO_MENTIONS: readonly SentMention[] = [];

/** A thing the agents showed (`pi__things__workspace__open`): its id. */
export const ShownThing = obj({ thing: ThingId });

/** A thing the agents showed (see `ShownThing`). */
export type ShownThing = Static<typeof ShownThing>;

/**
 * A side entry the agents opened for the people viewing their session: its token's name (`SidePartToken.name`) and its
 * value (a terminal's id): the session area opens it beside the conversation, without taking the focus.
 */
export const ShownPart = obj({ part: str({ max: 200 }), value: str({ max: 200 }) });

/** A side entry the agents opened (see `ShownPart`). */
export type ShownPart = Static<typeof ShownPart>;

/**
 * What the agents show the people viewing session `session` (the things tools' `open`), on its worker: each `shown`
 * event is a thing, and each `shownPart` a side entry the agents opened (a terminal `pi__terminals__tools__open`
 * opened), for every session area showing the session when it comes to open beside it, without taking the focus,
 * whichever conversation the area shows (a subagent's too). Events, never kept: a page opening the session later gets
 * only the call's card. Its tick is named like the agent thing's Read (`admitBySessionAccess`), which every holder has.
 */
export const ShownThings = harnessPlugin.remote("shown-things", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	events: { shown: ShownThing, shownPart: ShownPart },
	ticks: { read: { gives: ["shown", "shownPart"] } },
});
