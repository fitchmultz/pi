// The figures below the composer: how full the context is and the session's cost.
// All from committed state: streamed tokens never redraw them, and the spend is summed once per
// ledger. Cache hit details live inside the context popover (never cluttering the footer with "CH –"). The cost is the
// session's, from its worker (`SessionSpend`: every conversation's spend, subagents' too), read by the cost figure
// alone, so another conversation's response renders none of the others; its popover lists the agents, and a press on
// one shows only its cost. The context's size comes from the worker's committed active context. A narrow composer
// (a phone's) shows the context's meter without its figure, leaving room for the model picker.

import { Button, Meter, Skeleton } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionSpend, type Spend } from "@earendil-works/pi-roam/v1/sessions";
import {
	CompressIcon,
	ErrorLine,
	type Hold,
	NotAvailable,
	Popover,
	useHeld,
	useMessages,
	usePopup,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useMemo, useState, useSyncExternalStore } from "react";
import {
	byCost,
	type ContextThresholds,
	type ConversationSpend,
	type CostsShown,
	cacheHitRate,
	contextSemantic,
	contextThresholds,
	contextTokensFor,
	newestRequest,
	type Prompt,
	promptOf,
	promptsOf,
	sessionCostsOf,
	type Usage,
} from "./conversation-figures.ts";
import type { ConversationModel } from "./conversation-model.ts";
import styles from "./figures.module.css";
import type { Compacting } from "./menu-commands.tsx";
import { costFigure, messages } from "./messages.ts";
import { useSliceSubscribe } from "./transcript-context.ts";

/**
 * The figures of `model`'s conversation (`conversation` of `session`); `size`: its model's context window (`null`: no
 * model, `undefined`: loading).
 */
export function ConversationFigures({
	model,
	size,
	choice,
	session,
	conversation,
	compact,
	onCompactRefused,
}: {
	readonly model: ConversationModel;
	readonly size: number | null | undefined;
	readonly choice: ModelChoice | null | undefined;
	readonly session: SessionId;
	readonly conversation: ConversationKey;
	readonly compact?: Compacting | undefined;
	readonly onCompactRefused?: ((error: string) => void) | undefined;
}) {
	const { t } = useMessages(messages);
	const state = useSyncExternalStore(model.subscribe, () => model.state());
	const items = useSyncExternalStore(model.subscribe, () => model.items());
	const ledger = useSyncExternalStore(model.subscribe, () => model.ledger());
	const usage = useSyncExternalStore(model.subscribe, () => model.contextUsage());
	const policy = useSyncExternalStore(useSliceSubscribe(model.live, "policy"), () => model.live.get("policy"));
	const last = useMemo(() => newestRequest(items), [items]);
	const prompts = useMemo(() => (ledger === undefined ? undefined : promptsOf(ledger)), [ledger]);
	const thresholds = useMemo(() => contextThresholds(size, policy), [size, policy]);
	// What a view that isn't there or isn't current says is the transcript's: the figures wait for a current one.
	const context = state === "ready" ? contextTokensFor(usage, choice) : undefined;
	const loading = state !== "ready" || size === undefined || (size !== null && context === undefined);
	const share = shareOf(context, size);
	const semantic = contextSemantic(context, size, thresholds);
	return (
		<div className={styles.figures} data-composer-figures="">
			<Figure
				detail={(close) => (
					<>
						<ContextDetail
							compact={compact}
							context={context}
							model={model}
							onClose={close}
							onCompactRefused={onCompactRefused}
							semantic={semantic}
							size={size}
							thresholds={thresholds}
						/>
						<CacheDetail last={last} prompts={prompts} />
					</>
				)}
				kind="context"
				name={
					loading
						? t("contextName")
						: context === undefined
							? t("contextUnknownName")
							: t("contextFigureName", context, size)
				}
			>
				{/*
				 * Near the rollover line (or window's end when no policy is resolved yet): warning from 80%, negative from 95%.
				 * Hidden from assistive technology: the trigger's name says the value (else Elanor asks for an `aria-label`).
				 */}
				<Meter.Root
					aria-hidden
					className={styles.meter}
					render={<span />}
					semantic={semantic}
					value={(share ?? 0) * 100}
				>
					<Meter.Track className={styles.track} render={<span />}>
						<Meter.Indicator className={semantic === "neutral" ? styles.neutral : undefined} render={<span />} />
					</Meter.Track>
				</Meter.Root>
				<Shown loading={loading} sample="0.0K/000K">
					{context === undefined ? t("noFigure") : t("tokenCount", context)}
					{t("contextSize", size ?? null)}
				</Shown>
			</Figure>
			<CostFigure conversation={conversation} session={session} />
		</div>
	);
}

/** What the cost figure reads of `SessionSpend`. */
const SPEND_READ = ["spend"] as const;

/**
 * The session's cost, its popover the session's in detail and its agents' (`CostDetail`): a skeleton until the worker
 * counted every conversation, "–" where it may not be read or failed (its popover says which).
 */
function CostFigure({ session, conversation }: { session: SessionId; conversation: ConversationKey }) {
	const { t } = useMessages(messages);
	const hold = useHeld(SessionSpend, { session }, SPEND_READ);
	const spend = hold.kind === "ready" ? hold.held.data.spend : null;
	const shown = useMemo(() => (spend === null ? undefined : sessionCostsOf(spend)), [spend]);
	const missing = hold.kind === "unavailable" || hold.kind === "failed";
	return (
		<Figure
			detail={<CostDetail conversation={conversation} hold={hold} shown={shown} spend={spend} />}
			kind="cost"
			name={shown === undefined ? t("costName") : t("costFigureName", shown.costs.total)}
		>
			{missing ? (
				<span data-figure-value="">{t("noFigure")}</span>
			) : (
				<Shown loading={shown === undefined} sample="$0.00">
					{costFigure(t, shown?.costs.total ?? 0)}
				</Shown>
			)}
		</Figure>
	);
}

/**
 * The share of window `size` that `context` tokens fill, at most all of it; `undefined` without a window or a known
 * context.
 */
function shareOf(context: number | undefined, size: number | null | undefined): number | undefined {
	return size === null || size === undefined || context === undefined ? undefined : Math.min(context / size, 1);
}

/** A figure's text, or a skeleton about as wide as the figure usually is while it loads. */
function Shown({ loading, sample, children }: { loading: boolean; sample: string; children: ReactNode }) {
	return loading ? (
		<Skeleton data-figure-loading="" loading>
			{sample}
		</Skeleton>
	) : (
		<span data-figure-value="">{children}</span>
	);
}

/**
 * One figure: a quiet control named `name` for assistive technology (what it is and says) that opens a popover above
 * it with `detail`. The popover closes on Back and Forward (`usePopup`), as the page's menus do.
 */
function Figure({
	kind,
	name,
	detail,
	children,
}: {
	kind: "context" | "cost";
	name: string;
	detail: ReactNode | ((close: () => void) => ReactNode);
	children: ReactNode;
}) {
	const popup = usePopup();
	const close = () => popup.onOpenChange(false);
	return (
		<Popover.Root popup={popup}>
			<Popover.Trigger aria-label={name} className={styles.figure} data-figure={kind}>
				{children}
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner align="end" side="top" sideOffset={8}>
					<Popover.Popup data-figure-detail={kind}>
						{typeof detail === "function" ? detail(close) : detail}
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}

/** A part of a figure in detail: its key (its colour, `figures.module.css`), its name, its amount and that as shown. */
type Part = { readonly key: PartKey; readonly label: string; readonly value: number; readonly shown: string };

/** The parts' keys: the context used; the prompt from the cache, written to it and not cached; the output. */
type PartKey = "used" | "read" | "written" | "input" | "output";

/** A threshold marker drawn along the progress bar (rollover or background compaction line). */
type BarMarker = { readonly key: "rollover" | "background"; readonly ratio: number };

/**
 * The context in detail: the part used, the room left of the model's window (`size`), exact rollover and background
 * compaction thresholds when resolved (`thresholds`), and a `Compact now` action when Configure is granted.
 */
function ContextDetail({
	context,
	size,
	thresholds,
	semantic,
	compact,
	onClose,
	onCompactRefused,
	model,
}: {
	readonly context: number | undefined;
	readonly size: number | null | undefined;
	readonly thresholds: ContextThresholds | undefined;
	readonly semantic: "neutral" | "warning" | "negative";
	readonly compact: Compacting | undefined;
	readonly onClose: () => void;
	readonly onCompactRefused: ((error: string) => void) | undefined;
	readonly model: ConversationModel;
}) {
	const { t } = useMessages(messages);
	const known = size !== null && size !== undefined && size > 0;
	const share = shareOf(context, size);
	const used = context === undefined ? t("noFigure") : t("tokenCount", context);
	const markers: BarMarker[] = [];
	if (known && thresholds !== undefined) {
		if (thresholds.backgroundAt !== undefined) {
			markers.push({ key: "background", ratio: Math.min(thresholds.backgroundAt / size, 1) });
		}
		markers.push({ key: "rollover", ratio: Math.min(thresholds.rolloverAt / size, 1) });
	}
	return (
		<Section
			after={
				compact === undefined ? null : (
					<CompactNowAction compact={compact} model={model} onClose={onClose} onRefused={onCompactRefused} />
				)
			}
			barSemantic={semantic}
			figure={share === undefined ? used : t("contextShare", share)}
			foot={
				<>
					<Foot label={t("contextFree")}>
						{known && context !== undefined ? t("tokenCount", Math.max(size - context, 0)) : t("noFigure")}
						{known ? <span className={styles.of}> {t("contextOf", size)}</span> : null}
					</Foot>
					{thresholds === undefined ? null : (
						<div data-context-rollover="">
							<dt>{t("contextRollover")}</dt>
							<dd>{t("tokenCount", thresholds.rolloverAt)}</dd>
						</div>
					)}
					{thresholds?.backgroundAt === undefined ? null : (
						<div data-context-background="">
							<dt>{t("contextBackground")}</dt>
							<dd>{t("tokenCount", thresholds.backgroundAt)}</dd>
						</div>
					)}
				</>
			}
			markers={markers}
			parts={[{ key: "used", label: t("contextUsed"), value: context ?? 0, shown: used }]}
			title={<Popover.Title>{t("contextName")}</Popover.Title>}
			whole={known ? size : (context ?? 0)}
		/>
	);
}

/**
 * `Compact now` action inside the context popover: triggers manual compaction via `SessionComposerView`'s existing
 * `compact` action, tracks live compaction state from `model.live`, and routes refusals to the composer notice.
 */
function CompactNowAction({
	compact,
	model,
	onClose,
	onRefused,
}: {
	readonly compact: Compacting;
	readonly model: ConversationModel;
	readonly onClose: () => void;
	readonly onRefused: ((error: string) => void) | undefined;
}) {
	const { t } = useMessages(messages);
	const compactions = useSyncExternalStore(useSliceSubscribe(model.live, "compactions"), () =>
		model.live.get("compactions"),
	);
	const [pending, setPending] = useState(false);
	const isCompacting = pending || (compactions?.length ?? 0) > 0;
	const run = async () => {
		if (isCompacting) return;
		setPending(true);
		try {
			const result = await compact({});
			if (result.kind === "failed") {
				// Close the popover so the composer's refusal notice is immediately visible rather than hidden behind it.
				onClose();
				onRefused?.(result.error);
			}
		} finally {
			setPending(false);
		}
	};
	return (
		<div className={styles.actions}>
			<Button
				className={styles.compactButton}
				data-context-compact=""
				disabled={isCompacting}
				hierarchy="secondary"
				iconStart={<CompressIcon />}
				onClick={() => void run()}
				pending={isCompacting}
				type="button"
			>
				{isCompacting ? t("compacting") : t("compactNow")}
			</Button>
		</div>
	);
}

/**
 * The cache hit breakdown inside the context popover: newest request's prompt by cache origin (`last`), and the
 * conversation's overall rate (`prompts`).
 */
function CacheDetail({ last, prompts }: { readonly last: Usage | undefined; readonly prompts: Prompt | undefined }) {
	const { t } = useMessages(messages);
	const rate = last === undefined ? undefined : cacheHitRate(last);
	const overall = prompts === undefined ? undefined : cacheHitRate(prompts);
	const part = (key: PartKey, label: string, value: number): Part => ({
		key,
		label,
		value,
		shown: t("tokenCount", value),
	});
	return (
		<Section
			figure={rate === undefined ? t("noFigure") : t("share", rate)}
			foot={
				<Foot label={t("cacheConversation")}>{overall === undefined ? t("noFigure") : t("share", overall)}</Foot>
			}
			parts={[
				part("read", t("cacheRead"), last?.cacheRead ?? 0),
				part("written", t("cacheWritten"), last?.cacheWrite ?? 0),
				part("input", t("cacheMissed"), last?.input ?? 0),
			]}
			title={<h3 className={styles.heading}>{t("cacheHit")}</h3>}
			whole={last === undefined ? 0 : promptOf(last)}
		/>
	);
}

/**
 * The cost in detail: the session's by kind with its newest answer's (`shown`, `undefined` while not counted: "–"),
 * why it isn't there (`hold` refused or failed), then the agents (`spend`'s conversations, `conversation` the one shown
 * here) below "Session": a press on an agent shows its own, on "Session" the session's again.
 */
function CostDetail({
	hold,
	spend,
	shown,
	conversation,
}: {
	hold: Hold<typeof SessionSpend, typeof SPEND_READ>;
	spend: Spend | null;
	shown: CostsShown | undefined;
	conversation: ConversationKey;
}) {
	const { t } = useMessages(messages);
	const [picked, setPicked] = useState<ConversationKey | undefined>(undefined);
	const agents = useMemo(() => (spend === null ? [] : byCost(spend)), [spend]);
	const nameOf = (each: ConversationSpend) => (each.conversation === spend?.main ? t("costMain") : each.name);
	const agent = agents.find((each) => each.conversation === picked);
	const { costs, last } = agent === undefined ? (shown ?? NO_SHOWN) : { costs: agent.costs, last: costOf(agent.last) };
	const money = (value: number | undefined) =>
		shown === undefined || value === undefined ? t("noFigure") : t("money", value);
	const part = (key: PartKey, label: string, value: number): Part => ({ key, label, value, shown: money(value) });
	return (
		<>
			<Section
				figure={money(costs.total)}
				foot={<Foot label={t("costLast")}>{money(last)}</Foot>}
				parts={[
					part("input", t("costInput"), costs.input),
					part("output", t("costOutput"), costs.output),
					part("read", t("costCacheRead"), costs.cacheRead),
					part("written", t("costCacheWrite"), costs.cacheWrite),
				]}
				title={
					<Popover.Title className={styles.oneLine}>
						{agent === undefined ? t("costTitle") : t("costAgentTitle", nameOf(agent))}
					</Popover.Title>
				}
				whole={costs.total}
			/>
			{hold.kind === "unavailable" ? <NotAvailable /> : null}
			{hold.kind === "failed" ? <ErrorLine text={hold.error} /> : null}
			{agents.length > 1 ? (
				<section className={styles.agents}>
					<h3 className={styles.heading}>{t("costAgents")}</h3>
					<ul>
						<AgentRow
							cost={money(shown?.costs.total)}
							name={t("costSession")}
							onPress={() => setPicked(undefined)}
							pressed={agent === undefined}
						/>
						{agents.map((each) => (
							<AgentRow
								cost={t("money", each.costs.total)}
								here={each.conversation === conversation}
								key={each.conversation}
								name={nameOf(each)}
								onPress={() => setPicked(each.conversation)}
								pressed={each === agent}
								value={each.conversation}
							/>
						))}
					</ul>
				</section>
			) : null}
		</>
	);
}

/** What an agent's newest answer cost (`undefined`: none, or unknown). */
function costOf(last: ConversationSpend["last"]): number | undefined {
	return last === null || last === "unknown" ? undefined : last.cost;
}

/** No cost counted yet: zeros, which the detail shows as "–". */
const NO_SHOWN: CostsShown = { costs: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, last: undefined };

/**
 * One row of the cost detail's agents: a button pressed while its cost shows (`value`, its conversation: none for
 * "Session"), `here` marking the conversation this view shows.
 */
function AgentRow({
	name,
	cost,
	pressed,
	onPress,
	here = false,
	value,
}: {
	name: string;
	cost: string;
	pressed: boolean;
	onPress: () => void;
	here?: boolean;
	value?: ConversationKey;
}) {
	const { t } = useMessages(messages);
	return (
		<li>
			<button aria-pressed={pressed} data-cost-agent={value ?? ""} onClick={onPress} type="button">
				<span className={styles.agentName}>{name}</span>
				{here ? <span className={styles.here}>{t("costHere")}</span> : null}
				<span className={styles.agentCost}>{cost}</span>
			</button>
		</li>
	);
}

/**
 * A figure in detail: its `title` (a heading) and headline `figure`, a bar of its parts (of `whole`), optional
 * threshold markers along the bar, a row per part, `foot`, and optional trailing `after` actions.
 */
function Section({
	title,
	figure,
	parts,
	whole,
	foot,
	markers,
	barSemantic,
	after,
}: {
	readonly title: ReactNode;
	readonly figure: string;
	readonly parts: readonly Part[];
	readonly whole: number;
	readonly foot: ReactNode;
	readonly markers?: readonly BarMarker[];
	readonly barSemantic?: "neutral" | "warning" | "negative";
	readonly after?: ReactNode;
}) {
	return (
		<section className={styles.section} data-bar-semantic={barSemantic}>
			<header className={styles.head}>
				{title}
				<span className={styles.headline} data-figure-headline="">
					{figure}
				</span>
			</header>
			<div aria-hidden className={styles.barWrap}>
				<span className={styles.bar}>
					{whole > 0
						? parts.map((part) =>
								part.value > 0 ? (
									<span data-part={part.key} key={part.key} style={{ flexGrow: part.value / whole }} />
								) : null,
							)
						: null}
				</span>
				{markers?.map((marker) => (
					<span
						className={styles.barMarker}
						data-context-marker={marker.key}
						key={marker.key}
						style={{ insetInlineStart: `${marker.ratio * 100}%` }}
					/>
				))}
			</div>
			<dl className={styles.rows}>
				{parts.map((part) => (
					<div data-part={part.key} key={part.key}>
						<dt>{part.label}</dt>
						<dd>{part.shown}</dd>
					</div>
				))}
				{foot}
			</dl>
			{after}
		</section>
	);
}

/** A row about the whole, after the parts' rows, without a colour. */
function Foot({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div>
			<dt>{label}</dt>
			<dd>{children}</dd>
		</div>
	);
}
