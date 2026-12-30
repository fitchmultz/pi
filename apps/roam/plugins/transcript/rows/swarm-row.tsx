// Automatic Swarm Summary Strip for collapsed subagent spawn batches (`swarm-calls`, `live-swarm-nested`) and
// subagent report batches (`swarm-reports`): one full-width scannable strip showing total count, semantic status
// pills, deduplicated shared root error bar (visible even while collapsed), and an expandable dense responsive grid.

import { drawnInput, INPUT_ENTRY, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { ChatEntry, type SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import { type EntryRecord, ErrorIcon, ExpandMoreIcon, SmartToyIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { callStatus, liveNested, settledNested, toolCallOf } from "../cards.ts";
import { saidOf, sentAtOf, textOf } from "../content.ts";
import { useOpenConversation } from "../contract.web.ts";
import { useMessageTime } from "../message-time.ts";
import { messages } from "../messages.ts";
import { type InternalUpdateAuthor, isInternalUpdateAuthor, type SwarmCallItem } from "../rows.ts";
import { useOpenSteps } from "../steps-sheet.tsx";
import {
	formatElapsedMs,
	normalizeSwarmError,
	readNumber,
	type SubagentIndex,
	type SwarmCounts,
	type SwarmStatus,
	type SwarmTile,
	spawnTile,
	summarizeSwarm,
} from "../swarm-summary.ts";
import { useLiveSelection, useSliceSubscribe, useTranscript } from "../transcript-context.ts";
import { EntryRow } from "./entry-row.tsx";
import styles from "./rows.module.css";
import { UserRow } from "./user-row.tsx";
import { WorkingMarkView } from "./working-mark.tsx";

const SUBAGENTS_READ = ["subagents"] as const;

/** Reads the session's live subagents indexed by conversation and name (server-side A read; never wakes a worker). */
function useSubagentIndex(): SubagentIndex {
	const { session } = useTranscript();
	const hold = useSessionAgent(session, SUBAGENTS_READ);
	const rows = hold.kind === "ready" ? hold.held.data.subagents.rows : undefined;
	return useMemo(() => {
		const byConversation = new Map<string, SubagentRow>();
		const byName = new Map<string, SubagentRow>();
		for (const row of rows ?? []) {
			byConversation.set(row.conversation, row);
			byName.set(row.name, row);
		}
		return { byConversation, byName };
	}, [rows]);
}

/** Extracts an object property from an untrusted JSON value. */
function readObject(value: unknown, key: string): object | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	const raw: unknown = descriptor?.value;
	if (typeof raw !== "object" || raw === null) {
		return undefined;
	}
	return raw;
}

/** Extracts total tokens from a usage object (`totalTokens` or sum of input/output/cache counts). */
function readUsageTokens(usage: object): number | undefined {
	const total = readNumber(usage, "totalTokens");
	if (total !== undefined) {
		return total;
	}
	const input = readNumber(usage, "input");
	const output = readNumber(usage, "output");
	if (input === undefined && output === undefined) {
		return undefined;
	}
	const cacheRead = readNumber(usage, "cacheRead") ?? 0;
	const cacheWrite = readNumber(usage, "cacheWrite") ?? 0;
	return (input ?? 0) + (output ?? 0) + cacheRead + cacheWrite;
}

/** Joins two optional metadata segments with a middle dot. */
function joinMeta(first: string | undefined, second: string | undefined): string | undefined {
	if (first === undefined) {
		return second;
	}
	if (second === undefined) {
		return first;
	}
	return `${first} · ${second}`;
}

/** Extracts compact usage metadata (tokens and/or dollar cost) from a report entry's `usage` payload when present. */
function formatReportUsage(entry: EntryRecord, t: ReturnType<typeof messages.in>): string | undefined {
	const payload = drawnInput(entry)?.data ?? entry.data;
	const usage = readObject(payload, "usage");
	if (usage === undefined) {
		return undefined;
	}
	const totalTokens = readUsageTokens(usage);
	const costObj = readObject(usage, "cost");
	const costTotal = readNumber(usage, "cost") ?? (costObj === undefined ? undefined : readNumber(costObj, "total"));
	const parts: string[] = [];
	if (totalTokens !== undefined && totalTokens > 0) {
		parts.push(`${t("tokenCount", totalTokens)} tok`);
	}
	if (costTotal !== undefined && costTotal > 0) {
		parts.push(t("money", costTotal));
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Maps a subagent report outcome to its `SwarmStatus`. */
function reportOutcomeStatus(outcome: string | undefined): SwarmStatus {
	if (outcome === "failed") {
		return "failed";
	}
	if (outcome === "stopped") {
		return "stopped";
	}
	return "done";
}

/** Formats an optional entry timestamp safely, returning `undefined` for missing or non-finite values. */
function formatEntrySent(entry: EntryRecord, formatSent: (at: number) => string): string | undefined {
	const sentAt = sentAtOf(entry);
	if (sentAt === undefined || !Number.isFinite(sentAt)) {
		return undefined;
	}
	return formatSent(sentAt);
}

/** Extracts the subagent author metadata from a standard or plugin-drawn input entry. */
function reportSubagentAuthor(entry: EntryRecord, fallbackAuthor: ReturnType<typeof saidOf>["author"]) {
	const author = drawnInput(entry)?.author ?? fallbackAuthor;
	return author?.kind === "subagent" ? author : undefined;
}

/** Maps a subagent report entry (standard or plugin-drawn input) into a `SwarmTile`. */
function reportTile(
	entry: EntryRecord,
	index: SubagentIndex,
	t: ReturnType<typeof messages.in>,
	formatSent: (at: number) => string,
): SwarmTile {
	const said = saidOf(entry, entry.model?.[0]?.content);
	const subagentAuthor = reportSubagentAuthor(entry, said.author);
	const text = textOf(said.content);
	const conversation = subagentAuthor?.conversation;
	const live = conversation === undefined ? undefined : index.byConversation.get(conversation);
	const status = reportOutcomeStatus(subagentAuthor?.outcome);
	const meta = joinMeta(formatReportUsage(entry, t), formatEntrySent(entry, formatSent));
	return {
		key: String(entry.id),
		name: live?.name ?? subagentAuthor?.name ?? t("anAgent"),
		status,
		model: live?.model?.model,
		meta,
		error: status === "failed" ? text : undefined,
		conversation,
		reportText: text,
	};
}

/** Renders a grouped report entry using its original renderer (`EntryRow` for plugin-drawn entries, else `UserRow`). */
function SwarmReportDetail({
	entry,
	expand,
}: {
	readonly entry: EntryRecord;
	readonly expand?: object | undefined;
}): ReactNode {
	if (entry.kind === INPUT_ENTRY || entry.kind === "pi.user" || entry.kind === ChatEntry.kind) {
		return <UserRow entry={entry} expand={expand} />;
	}
	return <EntryRow entry={entry} expand={expand} />;
}

/** Builds a settled nested spawn tile directly from the carried `ListedCall` in O(1) without rescanning parent calls. */
function settledNestedSpawnTile(
	item: Extract<SwarmCallItem, { readonly kind: "nested" }>,
	session: ReturnType<typeof useTranscript>["session"],
	index: SubagentIndex,
): SwarmTile {
	const nested = settledNested(item.listed, item.call.toolCall, { session });
	return spawnTile({
		key: nested.toolCall,
		args: nested.args,
		details: nested.details,
		subject: nested.subject,
		durationMs: nested.durationMs,
		callStatusValue: nested.status,
		callError: nested.error,
		step: item.call.toolCall,
		index,
	});
}

/** Collapsed row for settled script-nested spawns only (no live slot store subscriptions). */
function SettledNestedSwarmCallsRowView({
	items,
}: {
	readonly items: readonly Extract<SwarmCallItem, { readonly kind: "nested" }>[];
}): ReactNode {
	const { session, conversation } = useTranscript();
	const { t } = useMessages(messages);
	const subagents = useSubagentIndex();
	const openConversation = useOpenConversation();
	const openSteps = useOpenSteps();
	const tiles = useMemo<readonly SwarmTile[]>(
		() => items.map((item) => settledNestedSpawnTile(item, session, subagents)),
		[items, session, subagents],
	);
	return (
		<SwarmStrip
			kind="calls"
			title={t("swarmTitle", tiles.length)}
			tiles={tiles}
			onSelect={(tile) => {
				if (tile.conversation !== undefined && openConversation !== undefined) {
					openConversation(tile.conversation);
				} else if (tile.step !== undefined && openSteps !== undefined) {
					openSteps({ conversation, run: tile.step, step: tile.step });
				}
			}}
		/>
	);
}

/** Collapsed row for swarm batches containing at least one direct tool call (subscribes to live call slots). */
function DirectSwarmCallsRowView({ items }: { readonly items: readonly SwarmCallItem[] }): ReactNode {
	const { model, session, conversation } = useTranscript();
	const { t } = useMessages(messages);
	const subagents = useSubagentIndex();
	const openConversation = useOpenConversation();
	const openSteps = useOpenSteps();
	const slots = useSyncExternalStore(useSliceSubscribe(model.live, "slots"), () => model.live.get("slots"));
	const nestedMap = useSyncExternalStore(useSliceSubscribe(model.live, "nested"), () => model.live.get("nested"));
	const busy = useSyncExternalStore(useSliceSubscribe(model.live, "busy"), () => model.live.get("busy"));
	const tiles = useMemo<readonly SwarmTile[]>(() => {
		const out: SwarmTile[] = [];
		for (const item of items) {
			if (item.kind === "call") {
				const slot = slots.get(item.call.toolCall);
				const nestedSlots = nestedMap.get(item.call.toolCall);
				const status = callStatus(item.call, slot, busy);
				const tool = toolCallOf(item.call, slot, nestedSlots, status, session);
				const err = tool.status === "error" && tool.output.trim().length > 0 ? tool.output : undefined;
				out.push(
					spawnTile({
						key: item.call.toolCall,
						args: tool.args,
						details: tool.details,
						durationMs: tool.durationMs,
						callStatusValue: tool.status,
						callError: err,
						step: item.call.toolCall,
						index: subagents,
					}),
				);
			} else {
				out.push(settledNestedSpawnTile(item, session, subagents));
			}
		}
		return out;
	}, [items, slots, nestedMap, busy, session, subagents]);

	return (
		<SwarmStrip
			kind="calls"
			title={t("swarmTitle", tiles.length)}
			tiles={tiles}
			onSelect={(tile) => {
				if (tile.conversation !== undefined && openConversation !== undefined) {
					openConversation(tile.conversation);
				} else if (tile.step !== undefined && openSteps !== undefined) {
					openSteps({ conversation, run: tile.step, step: tile.step });
				}
			}}
		/>
	);
}

/** Collapsed row for `>= 2` consecutive committed subagent spawn calls (direct or script-nested). */
export function SwarmCallsRowView({ items }: { readonly items: readonly SwarmCallItem[] }): ReactNode {
	const nestedOnly = items.every(
		(item): item is Extract<SwarmCallItem, { readonly kind: "nested" }> => item.kind === "nested",
	);
	if (nestedOnly) {
		return <SettledNestedSwarmCallsRowView items={items} />;
	}
	return <DirectSwarmCallsRowView items={items} />;
}

/** Collapsed row for `>= 2` consecutive live script subagent spawns sharing one script `parent`. */
export function LiveSwarmNestedRowView({
	items,
}: {
	readonly items: readonly { readonly parent: string; readonly toolCall: string }[];
}): ReactNode {
	const { session, conversation } = useTranscript();
	const { t } = useMessages(messages);
	const subagents = useSubagentIndex();
	const openConversation = useOpenConversation();
	const openSteps = useOpenSteps();
	const parent = items[0]?.parent ?? "";
	const slots = useLiveSelection(`nested:${parent}`, (all) => all);
	const tiles = useMemo<readonly SwarmTile[]>(() => {
		const byId = new Map((slots ?? []).map((slot) => [slot.callId, slot]));
		const out: SwarmTile[] = [];
		for (const item of items) {
			const slot = byId.get(item.toolCall);
			if (slot === undefined) {
				continue;
			}
			const nested = liveNested(slot, { session });
			out.push(
				spawnTile({
					key: nested.toolCall,
					args: nested.args,
					details: nested.details,
					subject: nested.subject,
					durationMs: nested.durationMs,
					callStatusValue: nested.status,
					callError: nested.error,
					step: item.parent,
					index: subagents,
				}),
			);
		}
		return out;
	}, [items, slots, session, subagents]);

	if (tiles.length === 0) {
		return null;
	}
	return (
		<SwarmStrip
			kind="live"
			title={t("swarmTitle", tiles.length)}
			tiles={tiles}
			onSelect={(tile) => {
				if (tile.conversation !== undefined && openConversation !== undefined) {
					openConversation(tile.conversation);
				} else if (tile.step !== undefined && openSteps !== undefined) {
					openSteps({ conversation, run: tile.step, step: tile.step });
				}
			}}
		/>
	);
}

/** Extracts the target entry id from a reveal visit object, if present. */
function revealedEntryKey(expand: object | undefined): string | undefined {
	if (expand === undefined) {
		return undefined;
	}
	const descriptor = Object.getOwnPropertyDescriptor(expand, "entry");
	if (descriptor === undefined || typeof descriptor.value !== "number") {
		return undefined;
	}
	return String(descriptor.value);
}

/** Collapsed row for `>= 2` consecutive subagent reports. */
export function SwarmReportsRowView({
	entries,
	expand,
}: {
	readonly entries: readonly EntryRecord[];
	readonly expand?: object | undefined;
}): ReactNode {
	return <InternalUpdatesRowView kind="swarm-reports" entries={entries} expand={expand} />;
}

/**
 * Collapsed-by-default Activity strip for internal non-person updates: single subagent reports, agent/Intercom
 * messages, plugin notices, or mixed consecutive runs of internal updates. Expands inline to each entry's native row.
 */
export function UpdatesRowView({
	entries,
	expand,
}: {
	readonly entries: readonly EntryRecord[];
	readonly expand?: object | undefined;
}): ReactNode {
	return <InternalUpdatesRowView kind="updates" entries={entries} expand={expand} />;
}

/** Display name of an internal update's author (`subagent`, `agent`, or `plugin`), preferring live subagent names. */
function updateAuthorLabel(
	author: InternalUpdateAuthor,
	index: SubagentIndex,
	t: ReturnType<typeof messages.in>,
): string {
	switch (author.kind) {
		case "subagent": {
			const name = index.byConversation.get(author.conversation)?.name ?? author.name;
			return name === "" ? t("anAgent") : name;
		}
		case "agent":
			return author.name === "" ? t("anAgent") : author.name;
		case "plugin":
			return author.name;
	}
}

type UpdateBadge = { readonly key: string; readonly tone?: SwarmStatus | undefined; readonly label: string };

/** Builds header badges for a single internal update (subagent outcome or agent tag, plus optional queued note). */
function singleUpdateBadges(
	author: InternalUpdateAuthor,
	t: ReturnType<typeof messages.in>,
	note?: string,
): readonly UpdateBadge[] {
	const badges: UpdateBadge[] = [];
	if (author.kind === "subagent") {
		const status = reportOutcomeStatus(author.outcome);
		badges.push({ key: "status", tone: status, label: t(TILE_STATUS_KEY[status]) });
	} else if (author.kind === "agent") {
		badges.push({ key: "agent", label: t("anAgent") });
	}
	if (note !== undefined) {
		badges.push({ key: "note", label: note });
	}
	return badges;
}

/** Summarizes subagent outcomes inside a multi-entry Activity strip so failures stay visible while collapsed. */
function updatesSubagentCounts(entries: readonly EntryRecord[]): SwarmCounts {
	let done = 0;
	let failed = 0;
	let stopped = 0;
	for (const entry of entries) {
		const author = inputAuthor(entry);
		if (author?.kind !== "subagent") {
			continue;
		}
		const status = reportOutcomeStatus(author.outcome);
		if (status === "failed") {
			failed++;
		} else if (status === "stopped") {
			stopped++;
		} else {
			done++;
		}
	}
	return { running: 0, done, failed, stopped };
}

function entryExpandFor(
	entry: EntryRecord,
	entryCount: number,
	expand: object | undefined,
	targetKey: string | undefined,
): object | undefined {
	if (expand === undefined) {
		return undefined;
	}
	if (targetKey === undefined) {
		return entryCount === 1 ? expand : undefined;
	}
	return String(entry.id) === targetKey ? expand : undefined;
}

function resolveStripHeader(
	isReports: boolean,
	entries: readonly EntryRecord[],
	reportSummary: ReturnType<typeof summarizeSwarm> | undefined,
	subagents: SubagentIndex,
	t: ReturnType<typeof messages.in>,
): {
	readonly title: string;
	readonly badges?: readonly UpdateBadge[] | undefined;
	readonly counts?: SwarmCounts | undefined;
} {
	if (isReports) {
		return { title: t("swarmReportsTitle", entries.length), counts: reportSummary?.counts };
	}
	const singleAuthor = entries.length === 1 ? inputAuthor(entries[0]) : undefined;
	const single = isInternalUpdateAuthor(singleAuthor) ? singleAuthor : undefined;
	if (single !== undefined) {
		return {
			title: t("activityItem", updateAuthorLabel(single, subagents, t)),
			badges: singleUpdateBadges(single, t),
		};
	}
	return { title: t("activityUpdates", entries.length), counts: updatesSubagentCounts(entries) };
}

function StripHeaderIndicators({
	badges,
	counts,
}: {
	readonly badges?: readonly UpdateBadge[] | undefined;
	readonly counts?: SwarmCounts | undefined;
}): ReactNode {
	if (badges !== undefined && badges.length > 0) {
		return (
			<span className={styles.swarmCounts} data-updates-badges="">
				{badges.map((badge) => (
					<span key={badge.key} className={styles.swarmBadge} data-swarm-tone={badge.tone}>
						{badge.label}
					</span>
				))}
			</span>
		);
	}
	if (counts !== undefined && (counts.done > 0 || counts.failed > 0 || counts.stopped > 0)) {
		return <SwarmCountBadges counts={counts} />;
	}
	return null;
}

function SwarmReportsBody({
	tiles,
	entriesByKey,
	selected,
	sharedReasonKey,
	targetKey,
	expand,
	scrollOnSelect,
	onSelect,
}: {
	readonly tiles: readonly SwarmTile[];
	readonly entriesByKey: ReadonlyMap<string, EntryRecord>;
	readonly selected: SwarmTile | undefined;
	readonly sharedReasonKey: string | undefined;
	readonly targetKey: string | undefined;
	readonly expand: object | undefined;
	readonly scrollOnSelect: { current: boolean };
	readonly onSelect: (tileKey: string) => void;
}): ReactNode {
	const { t } = useMessages(messages);
	const previewRef = useRef<HTMLDivElement | null>(null);
	useEffect(() => {
		if (!scrollOnSelect.current || selected === undefined) {
			return;
		}
		scrollOnSelect.current = false;
		const preview = previewRef.current;
		if (preview === null) {
			return;
		}
		const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		preview.scrollIntoView({ block: "nearest", behavior: reducedMotion ? "auto" : "smooth" });
	}, [selected, scrollOnSelect]);
	const selectedEntry = selected === undefined ? undefined : entriesByKey.get(selected.key);
	return (
		<>
			<div className={styles.swarmGrid} data-swarm-grid="">
				{tiles.map((tile) => {
					const isSelected = selected?.key === tile.key;
					return (
						<button
							key={tile.key}
							type="button"
							className={styles.swarmTile}
							aria-expanded={isSelected}
							data-swarm-tile={tile.name}
							data-swarm-status={tile.status}
							data-swarm-selected={isSelected ? "" : undefined}
							onClick={() => onSelect(tile.key)}
						>
							<span className={styles.swarmTileTop}>
								<span className={styles.swarmDot} data-swarm-status={tile.status} aria-hidden="true" />
								<span className={styles.swarmTileName}>{tile.name}</span>
								{tile.status === "done" ? (
									<span className={styles.hidden} data-swarm-tile-status-sr="done">
										{t(TILE_STATUS_KEY[tile.status])}
									</span>
								) : (
									<span className={styles.swarmTileStatus} data-swarm-tile-status={tile.status}>
										{t(TILE_STATUS_KEY[tile.status])}
									</span>
								)}
								{tile.meta !== undefined ? <span className={styles.swarmTileTime}>{tile.meta}</span> : null}
							</span>
							<TileSubtitle tile={tile} sharedReasonKey={sharedReasonKey} />
						</button>
					);
				})}
			</div>
			{selected !== undefined && selectedEntry !== undefined ? (
				<div ref={previewRef} className={styles.swarmPreview} data-swarm-preview={selected.name}>
					<SwarmReportDetail
						entry={selectedEntry}
						expand={targetKey === undefined || selected.key === targetKey ? expand : undefined}
					/>
				</div>
			) : null}
		</>
	);
}

function UpdatesListBody({
	entries,
	expand,
	targetKey,
}: {
	readonly entries: readonly EntryRecord[];
	readonly expand: object | undefined;
	readonly targetKey: string | undefined;
}): ReactNode {
	return (
		<div className={styles.updatesList} data-updates-list="">
			{entries.map((entry) => (
				<div key={entry.id} className={styles.updatesItem} data-updates-entry={entry.id}>
					<SwarmReportDetail entry={entry} expand={entryExpandFor(entry, entries.length, expand, targetKey)} />
				</div>
			))}
		</div>
	);
}

function useInternalUpdatesState(
	kind: "updates" | "swarm-reports",
	entries: readonly EntryRecord[],
	expand: object | undefined,
): {
	readonly open: boolean;
	readonly toggleOpen: () => void;
	readonly selectedKey: string | undefined;
	readonly setSelectedKey: (next: string | undefined | ((prev: string | undefined) => string | undefined)) => void;
	readonly targetKey: string | undefined;
} {
	const targetKey = revealedEntryKey(expand);
	const [open, setOpen] = useState(expand !== undefined);
	const [selectedKey, setSelectedKey] = useState<string | undefined>(() => targetKey);
	const [previousKind, setPreviousKind] = useState(kind);
	if (previousKind !== kind) {
		setPreviousKind(kind);
		// Preserve the reader's open first report when a 1-entry updates strip grows into a 2+ swarm-reports strip.
		const firstEntry = entries.at(0);
		if (kind === "swarm-reports" && open && selectedKey === undefined && firstEntry !== undefined) {
			setSelectedKey(String(firstEntry.id));
		}
	}
	useEffect(() => {
		if (expand === undefined) {
			return;
		}
		setOpen(true);
		if (targetKey !== undefined) {
			setSelectedKey(targetKey);
		}
	}, [expand, targetKey]);
	return { open, toggleOpen: () => setOpen((was) => !was), selectedKey, setSelectedKey, targetKey };
}

/**
 * Unified row component for `updates` and `swarm-reports` under their shared `u:<firstEntryId>` key so growing from 1
 * expanded subagent report to 2+ swarm reports preserves open state, toggle focus, and the active report preview.
 */
export function InternalUpdatesRowView({
	kind,
	entries,
	expand,
}: {
	readonly kind: "updates" | "swarm-reports";
	readonly entries: readonly EntryRecord[];
	readonly expand?: object | undefined;
}): ReactNode {
	const { t } = useMessages(messages);
	const time = useMessageTime();
	const subagents = useSubagentIndex();
	const isReports = kind === "swarm-reports";
	const { open, toggleOpen, selectedKey, setSelectedKey, targetKey } = useInternalUpdatesState(kind, entries, expand);
	const scrollPreviewOnSelect = useRef(false);

	const tiles = useMemo<readonly SwarmTile[]>(
		() => (isReports ? entries.map((entry) => reportTile(entry, subagents, t, (at) => time(at).label)) : []),
		[isReports, entries, subagents, t, time],
	);
	const entriesByKey = useMemo(() => new Map(entries.map((entry) => [String(entry.id), entry])), [entries]);
	const reportSummary = useMemo(() => (isReports ? summarizeSwarm(tiles) : undefined), [isReports, tiles]);
	const selected = isReports ? tiles.find((tile) => tile.key === selectedKey) : undefined;
	const header = useMemo(
		() => resolveStripHeader(isReports, entries, reportSummary, subagents, t),
		[isReports, entries, reportSummary, subagents, t],
	);
	const sharedError = reportSummary?.sharedError;

	return (
		<section
			className={styles.swarm}
			data-transcript-swarm={isReports ? "reports" : undefined}
			data-transcript-updates={isReports ? undefined : ""}
		>
			<button
				type="button"
				className={styles.swarmHead}
				aria-expanded={open}
				data-swarm-toggle={isReports ? "" : undefined}
				data-updates-toggle={isReports ? undefined : ""}
				onClick={toggleOpen}
			>
				<span className={styles.swarmIcon} aria-hidden="true">
					<SmartToyIcon />
				</span>
				<span className={styles.swarmTitle}>{header.title}</span>
				<StripHeaderIndicators badges={header.badges} counts={header.counts} />
				<span className={styles.swarmChevron} aria-hidden="true">
					<ExpandMoreIcon />
				</span>
			</button>

			{sharedError !== undefined ? (
				<output className={styles.swarmSharedError} data-swarm-shared-error="">
					<span className={styles.swarmSharedErrorIcon} aria-hidden="true">
						<ErrorIcon />
					</span>
					<span className={styles.swarmSharedErrorText}>
						{t("swarmSharedError", sharedError.count, sharedError.reason)}
					</span>
				</output>
			) : null}

			{open && isReports ? (
				<SwarmReportsBody
					tiles={tiles}
					entriesByKey={entriesByKey}
					selected={selected}
					sharedReasonKey={sharedError?.reason.toLowerCase()}
					targetKey={targetKey}
					expand={expand}
					scrollOnSelect={scrollPreviewOnSelect}
					onSelect={(tileKey) => {
						scrollPreviewOnSelect.current = selectedKey !== tileKey;
						setSelectedKey((prev) => (prev === tileKey ? undefined : tileKey));
					}}
				/>
			) : null}
			{open && !isReports ? <UpdatesListBody entries={entries} expand={expand} targetKey={targetKey} /> : null}
		</section>
	);
}

/**
 * Compact collapsed-by-default Activity strip for a queued internal update (`subagent`, `agent`, or `plugin`) so large
 * completion cards and Intercom messages stay quiet while queued and expand on click.
 */
export function QueuedUpdateStrip({
	author,
	note,
	children,
}: {
	readonly author: InternalUpdateAuthor;
	readonly note?: string | undefined;
	readonly children: ReactNode;
}): ReactNode {
	const { t } = useMessages(messages);
	const subagents = useSubagentIndex();
	const [open, setOpen] = useState(false);
	const title = t("activityItem", updateAuthorLabel(author, subagents, t));
	const badges = singleUpdateBadges(author, t, note);
	return (
		<section className={styles.swarm} data-transcript-updates="queued" data-pending="">
			<button
				type="button"
				className={styles.swarmHead}
				aria-expanded={open}
				data-updates-toggle=""
				onClick={() => setOpen((was) => !was)}
			>
				<span className={styles.swarmIcon} aria-hidden="true">
					<SmartToyIcon />
				</span>
				<span className={styles.swarmTitle}>{title}</span>
				{badges.length > 0 ? (
					<span className={styles.swarmCounts} data-updates-badges="">
						{badges.map((badge) => (
							<span
								key={badge.key}
								className={styles.swarmBadge}
								data-swarm-tone={badge.tone}
								data-transcript-note={badge.key === "note" ? "" : undefined}
							>
								{badge.label}
							</span>
						))}
					</span>
				) : null}
				<span className={styles.swarmChevron} aria-hidden="true">
					<ExpandMoreIcon />
				</span>
			</button>
			{open ? (
				<div className={styles.updatesList} data-updates-list="">
					{children}
				</div>
			) : null}
		</section>
	);
}

/** Renders the secondary line inside a swarm tile (unique error or model label). */
function TileSubtitle({
	tile,
	sharedReasonKey,
}: {
	readonly tile: SwarmTile;
	readonly sharedReasonKey: string | undefined;
}): ReactNode {
	const normalizedErr = tile.error === undefined ? undefined : normalizeSwarmError(tile.error);
	if (normalizedErr !== undefined && normalizedErr !== "" && normalizedErr.toLowerCase() !== sharedReasonKey) {
		return (
			<span className={styles.swarmTileSub} data-swarm-error="">
				{normalizedErr}
			</span>
		);
	}
	if (tile.model !== undefined) {
		return <span className={styles.swarmTileSub}>{tile.model}</span>;
	}
	return null;
}

/** Maps a `SwarmStatus` to its localized status message key (completed tiles keep it screen-reader only). */
const TILE_STATUS_KEY: Readonly<Record<SwarmStatus, "runningNow" | "statusDone" | "statusError" | "stopped">> = {
	running: "runningNow",
	done: "statusDone",
	failed: "statusError",
	stopped: "stopped",
};

/** Renders non-zero semantic count badges in the swarm summary header. */
function SwarmCountBadges({ counts }: { readonly counts: SwarmCounts }): ReactNode {
	const { t } = useMessages(messages);
	const badges: { readonly tone: SwarmStatus; readonly label: string }[] = [];
	if (counts.running > 0) {
		badges.push({ tone: "running", label: t("swarmRunning", counts.running) });
	}
	if (counts.done > 0) {
		badges.push({ tone: "done", label: t("swarmDone", counts.done) });
	}
	if (counts.stopped > 0) {
		badges.push({ tone: "stopped", label: t("swarmStopped", counts.stopped) });
	}
	if (counts.failed > 0) {
		badges.push({ tone: "failed", label: t("swarmFailed", counts.failed) });
	}
	return (
		<span className={styles.swarmCounts} data-swarm-counts="">
			{badges.map((badge) => (
				<span key={badge.tone} className={styles.swarmBadge} data-swarm-tone={badge.tone}>
					{badge.label}
				</span>
			))}
		</span>
	);
}

/** Shared summary strip + deduplicated error bar + expandable dense tile grid (and optional inline report preview). */
function SwarmStrip({
	kind,
	title,
	tiles,
	reveal,
	onSelect,
	renderPreview,
}: {
	readonly kind: "calls" | "reports" | "live";
	readonly title: string;
	readonly tiles: readonly SwarmTile[];
	readonly reveal?: object | undefined;
	readonly onSelect?: ((tile: SwarmTile) => void) | undefined;
	readonly renderPreview?: ((tile: SwarmTile) => ReactNode) | undefined;
}): ReactNode {
	const { t } = useMessages(messages);
	const [open, setOpen] = useState(reveal !== undefined);
	const [selectedKey, setSelectedKey] = useState<string | undefined>(() => revealedEntryKey(reveal));
	const previewRef = useRef<HTMLDivElement | null>(null);
	const scrollPreviewOnSelect = useRef(false);
	const hasLiveClock = open && tiles.some((tile) => tile.startedAt !== undefined);
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!hasLiveClock) {
			return;
		}
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [hasLiveClock]);
	useEffect(() => {
		if (reveal === undefined) {
			return;
		}
		setOpen(true);
		const target = revealedEntryKey(reveal);
		if (target !== undefined) {
			setSelectedKey(target);
		}
	}, [reveal]);
	const { counts, sharedError } = useMemo(() => summarizeSwarm(tiles), [tiles]);
	const selected = selectedKey === undefined ? undefined : tiles.find((tile) => tile.key === selectedKey);
	const sharedReasonKey = sharedError?.reason.toLowerCase();
	useEffect(() => {
		if (!scrollPreviewOnSelect.current || selected === undefined) {
			return;
		}
		scrollPreviewOnSelect.current = false;
		const preview = previewRef.current;
		if (preview === null) {
			return;
		}
		const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		preview.scrollIntoView({ block: "nearest", behavior: reducedMotion ? "auto" : "smooth" });
	}, [selected]);

	return (
		<section className={styles.swarm} data-transcript-swarm={kind}>
			<button
				type="button"
				className={styles.swarmHead}
				aria-expanded={open}
				data-swarm-toggle=""
				onClick={() => setOpen((was) => !was)}
			>
				<span className={styles.swarmIcon} aria-hidden="true">
					{counts.running > 0 ? <WorkingMarkView working /> : <SmartToyIcon />}
				</span>
				<span className={styles.swarmTitle}>{title}</span>
				<SwarmCountBadges counts={counts} />
				<span className={styles.swarmChevron} aria-hidden="true">
					<ExpandMoreIcon />
				</span>
			</button>

			{sharedError !== undefined ? (
				<output className={styles.swarmSharedError} data-swarm-shared-error="">
					<span className={styles.swarmSharedErrorIcon} aria-hidden="true">
						<ErrorIcon />
					</span>
					<span className={styles.swarmSharedErrorText}>
						{t("swarmSharedError", sharedError.count, sharedError.reason)}
					</span>
				</output>
			) : null}

			{open ? (
				<>
					<div className={styles.swarmGrid} data-swarm-grid="">
						{tiles.map((tile) => {
							const isSelected = selected?.key === tile.key;
							const tileMeta =
								tile.startedAt !== undefined ? formatElapsedMs(Math.max(0, now - tile.startedAt)) : tile.meta;
							return (
								<button
									key={tile.key}
									type="button"
									className={styles.swarmTile}
									aria-expanded={kind === "reports" ? isSelected : undefined}
									data-swarm-tile={tile.name}
									data-swarm-status={tile.status}
									data-swarm-selected={isSelected ? "" : undefined}
									onClick={() => {
										if (onSelect !== undefined) {
											onSelect(tile);
										} else {
											scrollPreviewOnSelect.current = selectedKey !== tile.key;
											setSelectedKey((prev) => (prev === tile.key ? undefined : tile.key));
										}
									}}
								>
									<span className={styles.swarmTileTop}>
										{tile.status === "running" ? (
											<WorkingMarkView working />
										) : (
											<span className={styles.swarmDot} data-swarm-status={tile.status} aria-hidden="true" />
										)}
										<span className={styles.swarmTileName}>{tile.name}</span>
										{tile.status === "done" ? (
											<span className={styles.hidden} data-swarm-tile-status-sr="done">
												{t(TILE_STATUS_KEY[tile.status])}
											</span>
										) : (
											<span className={styles.swarmTileStatus} data-swarm-tile-status={tile.status}>
												{t(TILE_STATUS_KEY[tile.status])}
											</span>
										)}
										{tileMeta !== undefined ? <span className={styles.swarmTileTime}>{tileMeta}</span> : null}
									</span>
									<TileSubtitle tile={tile} sharedReasonKey={sharedReasonKey} />
								</button>
							);
						})}
					</div>
					{selected !== undefined && renderPreview !== undefined ? (
						<div ref={previewRef} className={styles.swarmPreview} data-swarm-preview={selected.name}>
							{renderPreview(selected)}
						</div>
					) : null}
				</>
			) : null}
		</section>
	);
}
