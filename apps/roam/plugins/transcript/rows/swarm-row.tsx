// Automatic Swarm Summary Strip for collapsed subagent spawn batches (`swarm-calls`, `live-swarm-nested`) and
// subagent report batches (`swarm-reports`): one full-width scannable strip showing total count, semantic status
// pills, deduplicated shared root error bar (visible even while collapsed), and an expandable dense responsive grid.

import { Button } from "@earendil-works/elanor-react";
import { NO_TIME } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, drawnInput, INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import { ChatEntry, type SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import { type EntryRecord, ErrorIcon, ExpandMoreIcon, SmartToyIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { callStatus, liveNested, toolCallOf } from "../cards.ts";
import { saidOf, sentAtOf, textOf } from "../content.ts";
import { useOpenConversation } from "../contract.web.ts";
import { useMessageTime } from "../message-time.ts";
import { messages } from "../messages.ts";
import type { SwarmCallItem } from "../rows.ts";
import { useOpenSteps } from "../steps-sheet.tsx";
import {
	normalizeSwarmError,
	type SwarmCounts,
	type SwarmStatus,
	type SwarmTile,
	summarizeSwarm,
} from "../swarm-summary.ts";
import { useLiveSelection, useSliceSubscribe, useTranscript } from "../transcript-context.ts";
import { EntryRow } from "./entry-row.tsx";
import styles from "./rows.module.css";
import { UserRow } from "./user-row.tsx";
import { WorkingMarkView } from "./working-mark.tsx";

type SubagentIndex = {
	readonly byConversation: ReadonlyMap<string, SubagentRow>;
	readonly byName: ReadonlyMap<string, SubagentRow>;
};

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

/** Extracts a non-empty string field from an untrusted JSON value (tool arguments or details). */
function readString(value: unknown, key: string): string | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (descriptor === undefined || typeof descriptor.value !== "string") {
		return undefined;
	}
	const trimmed = descriptor.value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Extracts a finite positive number property from an untrusted JSON value. */
function readNumber(value: unknown, key: string): number | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (descriptor === undefined || typeof descriptor.value !== "number" || !Number.isFinite(descriptor.value)) {
		return undefined;
	}
	return descriptor.value;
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

/** Formats a millisecond duration compactly (`450ms`, `14s`, `2m 5s`). */
function formatElapsedMs(ms: number): string | undefined {
	if (!Number.isFinite(ms) || ms < 0) {
		return undefined;
	}
	if (ms < 1000) {
		return `${Math.round(ms)}ms`;
	}
	const totalSeconds = Math.round(ms / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes === 0) {
		return `${seconds}s`;
	}
	return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/** Formats a compact token count (`850`, `1.2k`, `1.4M`). */
function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000) {
		return `${(tokens / 1_000_000).toFixed(1)}M tok`;
	}
	if (tokens >= 1_000) {
		return `${(tokens / 1_000).toFixed(1)}k tok`;
	}
	return `${Math.round(tokens)} tok`;
}

/** Extracts compact usage metadata (tokens and/or dollar cost) from a report entry's `usage` payload when present. */
function formatReportUsage(entry: EntryRecord): string | undefined {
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
		parts.push(formatCompactTokens(totalTokens));
	}
	if (costTotal !== undefined && costTotal > 0) {
		parts.push(costTotal < 0.01 ? `$${costTotal.toFixed(4)}` : `$${costTotal.toFixed(2)}`);
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Resolves elapsed duration for a spawn tile from details or live work start time. */
function spawnElapsedMeta(details: unknown, live: SubagentRow | undefined): string | undefined {
	const fromDetails = readNumber(details, "durationMs") ?? readNumber(details, "elapsedMs");
	if (fromDetails !== undefined) {
		return formatElapsedMs(fromDetails);
	}
	if (live !== undefined && live.run.kind === "busy" && live.run.work !== undefined) {
		return formatElapsedMs(Math.max(0, Date.now() - live.run.work.startedAt));
	}
	return undefined;
}

/** Maps a live `SubagentRow` run state to a swarm tile status + optional error message (matching `agents.ts#groupOf`). */
function subagentRunStatus(row: SubagentRow): { readonly status: SwarmStatus; readonly error?: string | undefined } {
	switch (row.run.kind) {
		case "busy":
			return { status: "running" };
		case "failed":
			return { status: "failed", error: row.run.detail ?? row.run.reason };
		case "stopped":
			return { status: "stopped" };
		case "idle":
			return { status: row.lastActivityAt === NO_TIME ? "running" : "done" };
	}
}

/** Resolves status and error from a spawn call's status and optional live subagent row. */
function resolveSpawnState(
	callStatusValue: string,
	callError: string | undefined,
	details: unknown,
	live: SubagentRow | undefined,
): { readonly status: SwarmStatus; readonly error?: string | undefined } {
	if (callStatusValue === "error" || callStatusValue === "interrupted") {
		return { status: "failed", error: callError ?? readString(details, "error") };
	}
	if (callStatusValue === "aborted") {
		return { status: "stopped" };
	}
	if (callStatusValue === "running" || callStatusValue === "pending" || callStatusValue === "parked") {
		return { status: "running" };
	}
	if (live !== undefined) {
		return subagentRunStatus(live);
	}
	return { status: "done" };
}

/** Maps a settled or live spawn tool call + optional live subagent row to a `SwarmTile`. */
function spawnTile(
	key: string,
	args: unknown,
	details: unknown,
	callStatusValue: string,
	callError: string | undefined,
	step: string,
	index: SubagentIndex,
): SwarmTile {
	const rawConversation = readString(details, "conversation");
	const rawName = readString(args, "name") ?? readString(details, "name");
	const live =
		(rawConversation === undefined ? undefined : index.byConversation.get(rawConversation)) ??
		(rawName === undefined ? undefined : index.byName.get(rawName));
	const name = live?.name ?? rawName ?? key;
	const model = live?.model?.model ?? readString(args, "model");
	const { status, error } = resolveSpawnState(callStatusValue, callError, details, live);
	const meta = spawnElapsedMeta(details, live);
	return { key, name, status, model, meta, error, conversation: live?.conversation, step };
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
	fallbackName: string,
	formatSent: (at: number) => string,
): SwarmTile {
	const said = saidOf(entry, entry.model?.[0]?.content);
	const subagentAuthor = reportSubagentAuthor(entry, said.author);
	const text = textOf(said.content);
	const conversation = subagentAuthor?.conversation;
	const live = conversation === undefined ? undefined : index.byConversation.get(conversation);
	const status = reportOutcomeStatus(subagentAuthor?.outcome);
	const meta = joinMeta(formatReportUsage(entry), formatEntrySent(entry, formatSent));
	return {
		key: String(entry.id),
		name: live?.name ?? subagentAuthor?.name ?? fallbackName,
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

/** Collapsed row for `>= 2` consecutive committed subagent spawn calls (direct or script-nested). */
export function SwarmCallsRowView({ items }: { readonly items: readonly SwarmCallItem[] }): ReactNode {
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
					spawnTile(item.call.toolCall, tool.args, tool.details, tool.status, err, item.call.toolCall, subagents),
				);
			} else {
				const status = callStatus(item.call, undefined, false);
				const tool = toolCallOf(item.call, undefined, undefined, status, session);
				const nested = tool.calls?.find((each) => each.toolCall === item.toolCall);
				if (nested !== undefined) {
					out.push(
						spawnTile(
							nested.toolCall,
							nested.args,
							nested.details,
							nested.status,
							nested.error,
							item.call.toolCall,
							subagents,
						),
					);
				}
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
				spawnTile(
					nested.toolCall,
					nested.args,
					nested.details,
					nested.status,
					nested.error,
					item.parent,
					subagents,
				),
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
	const { t } = useMessages(messages);
	const time = useMessageTime();
	const subagents = useSubagentIndex();
	const openConversation = useOpenConversation();
	const fallbackName = t("anAgent");
	const tiles = useMemo<readonly SwarmTile[]>(
		() => entries.map((entry) => reportTile(entry, subagents, fallbackName, (at) => time(at).label)),
		[entries, subagents, fallbackName, time],
	);

	const entriesByKey = useMemo(() => new Map(entries.map((entry) => [String(entry.id), entry])), [entries]);

	return (
		<SwarmStrip
			kind="reports"
			title={t("swarmReportsTitle", tiles.length)}
			tiles={tiles}
			reveal={expand}
			openConversation={openConversation}
			renderPreview={(tile) => {
				const entry = entriesByKey.get(tile.key);
				if (entry === undefined) {
					return null;
				}
				return <SwarmReportDetail entry={entry} expand={expand} />;
			}}
		/>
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

/** Maps a `SwarmStatus` to its localized status message key for accessible per-tile status labels. */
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
	openConversation,
	renderPreview,
}: {
	readonly kind: "calls" | "reports" | "live";
	readonly title: string;
	readonly tiles: readonly SwarmTile[];
	readonly reveal?: object | undefined;
	readonly onSelect?: ((tile: SwarmTile) => void) | undefined;
	readonly openConversation?: ((conversation: ConversationKey) => void) | undefined;
	readonly renderPreview?: ((tile: SwarmTile) => ReactNode) | undefined;
}): ReactNode {
	const { t } = useMessages(messages);
	const [open, setOpen] = useState(reveal !== undefined);
	const [selectedKey, setSelectedKey] = useState<string | undefined>(() => revealedEntryKey(reveal));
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
	const selectedConversation = selected?.conversation;
	const sharedReasonKey = sharedError?.reason.toLowerCase();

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
							return (
								<button
									key={tile.key}
									type="button"
									className={styles.swarmTile}
									data-swarm-tile={tile.name}
									data-swarm-status={tile.status}
									data-swarm-selected={isSelected ? "" : undefined}
									onClick={() => {
										if (onSelect !== undefined) {
											onSelect(tile);
										} else {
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
										<span className={styles.swarmTileStatus} data-swarm-tile-status={tile.status}>
											{t(TILE_STATUS_KEY[tile.status])}
										</span>
										{tile.meta !== undefined ? (
											<span className={styles.swarmTileTime}>{tile.meta}</span>
										) : null}
									</span>
									<TileSubtitle tile={tile} sharedReasonKey={sharedReasonKey} />
								</button>
							);
						})}
					</div>
					{selected !== undefined && renderPreview !== undefined ? (
						<div className={styles.swarmPreview} data-swarm-preview={selected.name}>
							{selectedConversation !== undefined && openConversation !== undefined ? (
								<div className={styles.eventHeader}>
									<span className={styles.swarmTitle}>{selected.name}</span>
									<Button
										density="compact"
										hierarchy="tertiary"
										onClick={() => openConversation(selectedConversation)}
									>
										{t("openSubagent", selected.name)}
									</Button>
								</div>
							) : null}
							{renderPreview(selected)}
						</div>
					) : null}
				</>
			) : null}
		</section>
	);
}
