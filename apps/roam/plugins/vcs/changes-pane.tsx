// The Changes pane, a side entry of a session view (`SessionParts`): the repository a conversation works in (the one its
// piece names, picked above it; none: the view's own), as a pull request shows it. Its head says the branch and its base, with Refresh, the layout and Send (the reader's
// drafts to the agent); while there are both uncommitted changes and commits, a switch under it picks what to show:
// Uncommitted (the default: what the agent is working on) or Branch (everything since the base). Under it two parts,
// each scrolling on its own: the navigator (for Branch all changes and the newest commits, the rest on a click: a click
// shows one alone, Shift-click a span; then the range's files as a tree, `file-tree.tsx`) and the diffs (every file's
// with its comments, or one picked file's in a long range or a new folder). A wide pane puts them side by side; a narrow one folds the navigator into a bar over the diffs. The pane
// reads the repository as it opens, on Refresh and at each end of the agent's turn.

import { Button, IconButton, SegmentedControl, Text, Tooltip } from "@earendil-works/elanor-react";
import { type Context, type SessionId, uuidv7 } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
import {
	CallSplitIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	ErrorLine,
	ExpandMoreIcon,
	NotAvailable,
	RefreshIcon,
	useAction,
	useErrorText,
	useHeld,
	useMe,
	useMessages,
	useWarmCodeColors,
	ViewAgendaIcon,
	ViewColumn2Icon,
} from "@earendil-works/pi-roam/v1/web";
import { ConversationPicker, TimeAgo, useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Thread, threadsOf } from "./anchors.ts";
import { type Review, StaleReview, ThreadCard } from "./comments.tsx";
import {
	type ChangedFile,
	type ChangedFiles,
	type Comment,
	type Revision,
	type Stack,
	Vcs,
	type VcsRange,
	type WorkingCapabilities,
	type WorkingFile,
	type WorkingTree,
} from "./contract.ts";
import type { Layout } from "./diff-lines.tsx";
import {
	FileSection,
	type FileWorkingActions,
	type FileWorkingInfo,
	type SectionPlace,
	StatusLetter,
	sameRange,
	sectionId,
} from "./file-section.tsx";
import { FileTree, type TreeShared } from "./file-tree.tsx";
import { type Loaded, LoadSlots, useLoad } from "./load.ts";
import { messages } from "./messages.ts";
import { treeOf } from "./tree-model.ts";
import { useTurnEnds } from "./turns.ts";
import styles from "./vcs.module.css";

/**
 * The pane for session `session`'s view of conversation `own`: the repository of the conversation its route names
 * (else `own`), the conversation picker above it.
 */
export function ChangesPane({ session, conversation: own, route }: SidePartProps<ConversationKey | undefined>) {
	const conversation = route.value ?? own;
	const { go } = route;
	return (
		<div className={styles.changes}>
			<ConversationPicker onPick={go} session={session} value={conversation} />
			<ConversationChanges conversation={conversation} session={session} />
		</div>
	);
}

/** The review of the repository conversation `conversation` of session `session` works in. */
function ConversationChanges({
	session,
	conversation,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
}) {
	const { t } = useMessages(messages);
	const where = useConversationLocation(session, conversation);
	switch (where.kind) {
		case "loading":
			return <Text className={styles.note}>{t("loading")}</Text>;
		case "unavailable":
			return <NotAvailable />;
		case "failed":
			return <ErrorLine text={where.error} />;
		case "ready":
			if (where.chosen === null) return <Text className={styles.note}>{t("nowhere")}</Text>;
			// Keyed by the session, the conversation and the place: nothing it shows leaks into another.
			return (
				<RepositoryReview
					conversation={where.key}
					key={`${session}\n${where.key}\n${where.chosen.machine}\n${where.chosen.folder}`}
					location={where.chosen}
					session={session}
				/>
			);
	}
}

/** What the pane reads of the review: its comments. */
const COMMENTS = ["comments"] as const;

/** The review of the repository at `location` (see the file's head). */
function RepositoryReview({
	session,
	conversation,
	location,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
	readonly location: Location;
}) {
	const { t } = useMessages(messages);
	// Shiki and the common grammars load while the stack does: the first diff colors on its first paint.
	useWarmCodeColors();
	const hold = useHeld(Vcs, { session }, COMMENTS);
	const turns = useTurnEnds(session, conversation);
	const [refreshes, setRefreshes] = useState(0);
	const generation = turns + refreshes;
	const review = hold.kind === "ready" ? hold.held.plain : undefined;
	const stack = useLoad(review === undefined ? undefined : generation, (_key, ctx) =>
		review!.stack({ at: location }, ctx),
	);
	switch (hold.kind) {
		case "loading":
			return <Text className={styles.note}>{t("loading")}</Text>;
		case "unavailable":
			return <NotAvailable />;
		case "failed":
			return <ErrorLine text={hold.error} />;
		case "ready":
			break;
	}
	const refresh = () => setRefreshes((count) => count + 1);
	switch (stack.kind) {
		case "loading":
			return <Text className={styles.note}>{t("loading")}</Text>;
		case "failed":
			return (
				<div className={styles.pane}>
					<ErrorLine text={stack.error} />
					<Button hierarchy="secondary" onClick={refresh}>
						{t("refresh")}
					</Button>
				</div>
			);
		case "ready":
			break;
	}
	if (stack.value.kind === "none") return <Text className={styles.note}>{t("noRepository", location.folder)}</Text>;
	return (
		<StackView
			key={stack.value.stack.root}
			refreshing={stack.stale}
			comments={hold.held.data.comments.rows}
			generation={generation}
			location={location}
			onRefresh={refresh}
			review={hold.held.plain}
			stack={stack.value.stack}
		/>
	);
}

/** A range as the reader picked it: all changes, or revisions by id (`anchor` where Shift extends from). */
type Picked =
	| { readonly kind: "all" }
	| { readonly kind: "revisions"; readonly anchor: string; readonly other: string };

const ALL: Picked = { kind: "all" };

/** What the pane shows: the uncommitted changes alone, or the branch (all changes since the base, or picked commits). */
type Scope = "uncommitted" | "branch";

const SCOPES: readonly Scope[] = ["uncommitted", "branch"];

/**
 * What the diffs side shows: every listed file's diff, scrolled to `jump` (a file picked in the list: `count` tells
 * one pick of it from the next), or one file's alone (a pick in a long list, or inside a new folder); each for the
 * files read at `place`. A refresh keeps the path, not the old file metadata.
 */
type Shown =
	| {
			readonly kind: "all";
			readonly place: SectionPlace;
			readonly jump: { readonly path: string; readonly count: number };
	  }
	| { readonly kind: "one"; readonly place: SectionPlace; readonly file: ChangedFile }
	| { readonly kind: "staged"; readonly place: SectionPlace; readonly file: ChangedFile };

/** More files than this in a range: no list of every diff, a pick in the file list shows one. */
const MANY_FILES = 100;

/** More changed lines than this in a file: its diff in the list of every diff waits for a click. */
const MANY_LINES = 2000;

/**
 * A repository's review: its head over two parts, the navigator (the revisions and the file tree) and the diffs, each
 * scrolling on its own; side by side in a wide pane, else the navigator folds into a bar over the diffs.
 */
function StackView({
	refreshing,
	stack,
	location,
	review,
	comments,
	generation,
	onRefresh,
}: {
	readonly stack: Stack;
	readonly refreshing: boolean;
	readonly location: Location;
	readonly review: Review;
	readonly comments: readonly Comment[];
	readonly generation: number;
	readonly onRefresh: () => void;
}) {
	const { t } = useMessages(messages);
	const [picked, setPicked] = useState<Picked>(ALL);
	// The reader's pick of a scope; none: uncommitted while there is something uncommitted.
	const [chosen, setChosen] = useState<Scope>();
	const [layout, setLayout] = useState<Layout>("unified");
	const [viewed, setViewed] = useState<ReadonlySet<string>>(EMPTY);
	const [opened, setOpened] = useState<ReadonlyMap<string, boolean>>(NO_CHOICES);
	const [folders, setFolders] = useState<ReadonlyMap<string, boolean>>(NO_CHOICES);
	const [shown, setShown] = useState<Shown>();
	// The navigator on a narrow pane: open or closed by the reader, else open while the diffs side lists no diffs.
	const [navigating, setNavigating] = useState<boolean>();
	const [slots] = useState(() => new LoadSlots(PATCHES_AT_ONCE));
	const working = stack.revisions[0]?.kind === "working" ? stack.revisions[0] : undefined;
	const both = working !== undefined && stack.revisions.length > 1;
	const uncommitted = working !== undefined && (chosen !== "branch" || !both);
	const scope: Scope = uncommitted ? "uncommitted" : "branch";
	const { from, to } =
		(uncommitted ? { from: working.revision, to: working.revision } : rangeOf(stack.revisions, picked)) ?? {};
	const range = useMemo(() => (from === undefined || to === undefined ? undefined : { from, to }), [from, to]);
	// The comments of this repository, as threads by file.
	const byFile = useMemo(() => threadsByFile(comments, stack), [comments, stack]);
	const place = useMemo(
		(): SectionPlace | undefined =>
			range === undefined
				? undefined
				: { at: location, machine: location.machine, root: stack.root, range, generation, slots },
		[location, stack.root, range, generation, slots],
	);
	const workingPlace = useMemo(
		() => (uncommitted ? { at: location, generation } : undefined),
		[uncommitted, location, generation],
	);
	// Keep the list and the place it came from together: the old list is for display only.
	const errorText = useErrorText();
	const files = useLoad(place, (source, ctx) => readFiles(review, source, shown, errorText, ctx), !refreshing);
	const workingRead = useLoad(workingPlace, ({ at }, ctx) => review.working({ at }, ctx), !refreshing);
	const workingTree = uncommitted && workingRead.kind === "ready" ? workingRead.value : undefined;
	const workingAction = useAction(review);
	const [commitMessage, setCommitMessage] = useState("");
	const workingByFile = useMemo(() => workingInfoByFile(workingTree), [workingTree]);
	const onStagePaths = useCallback(
		(paths: readonly string[]) => {
			if (paths.length === 0) return;
			void workingAction.run(async (ctx) => {
				await review.stage({ at: location, paths: [...paths] }, ctx);
				onRefresh();
			});
		},
		[workingAction, review, location, onRefresh],
	);
	const onStageAll = useCallback(() => {
		void workingAction.run(async (ctx) => {
			await review.stage({ at: location, all: true }, ctx);
			onRefresh();
		});
	}, [workingAction, review, location, onRefresh]);
	const onUnstagePaths = useCallback(
		(paths: readonly string[]) => {
			if (paths.length === 0) return;
			void workingAction.run(async (ctx) => {
				await review.unstage({ at: location, paths: [...paths] }, ctx);
				onRefresh();
			});
		},
		[workingAction, review, location, onRefresh],
	);
	const onUnstageAll = useCallback(() => {
		void workingAction.run(async (ctx) => {
			await review.unstage({ at: location, all: true }, ctx);
			onRefresh();
		});
	}, [workingAction, review, location, onRefresh]);
	const onDiscardPaths = useCallback(
		(paths: readonly string[]) => {
			if (paths.length === 0) return;
			void workingAction.run(async (ctx) => {
				await review.discard({ at: location, paths: [...paths] }, ctx);
				onRefresh();
			});
		},
		[workingAction, review, location, onRefresh],
	);
	const onStageFile = useCallback(
		(path: string, previous?: string) => {
			const paths = previous !== undefined && previous !== path ? [path, previous] : [path];
			onStagePaths(paths);
		},
		[onStagePaths],
	);
	const onUnstageFile = useCallback(
		(path: string, previous?: string) => {
			const paths = previous !== undefined && previous !== path ? [path, previous] : [path];
			onUnstagePaths(paths);
		},
		[onUnstagePaths],
	);
	const onDiscardFile = useCallback(
		(path: string, previous?: string) => {
			const paths = previous !== undefined && previous !== path ? [path, previous] : [path];
			onDiscardPaths(paths);
		},
		[onDiscardPaths],
	);
	const onCommit = useCallback(
		(message: string) => {
			const trimmed = message.trim();
			if (trimmed === "") return;
			void workingAction.run(async (ctx) => {
				await review.commit({ at: location, message: trimmed }, ctx);
				setCommitMessage("");
				onRefresh();
			});
		},
		[workingAction, review, location, onRefresh],
	);
	const fileWorking = useMemo(
		():
			| {
					readonly byFile: ReadonlyMap<string, FileWorkingInfo>;
					readonly capabilities: WorkingCapabilities;
					readonly pending: boolean;
					readonly onStage: (path: string) => void;
					readonly onUnstage: (path: string) => void;
					readonly onDiscard: (path: string) => void;
			  }
			| undefined =>
			workingTree === undefined
				? undefined
				: {
						byFile: workingByFile,
						capabilities: workingTree.capabilities,
						pending: workingAction.pending,
						onStage: onStageFile,
						onUnstage: onUnstageFile,
						onDiscard: onDiscardFile,
					},
		[workingTree, workingByFile, workingAction.pending, onStageFile, onUnstageFile, onDiscardFile],
	);
	const listing = files.kind === "ready" ? files.value : undefined;
	const changed = listing?.changed;
	const workingStale =
		uncommitted && (workingRead.kind === "loading" || (workingRead.kind === "ready" && workingRead.stale));
	const stale = refreshing || (files.kind === "ready" && files.stale) || workingStale;
	const many = changed !== undefined && changed.files.length > MANY_FILES;
	if (shown !== undefined && !stale && shown.place !== place) {
		if (shown.kind === "staged") {
			const stillStaged =
				uncommitted && place !== undefined
					? workingTree?.staged.find((entry) => entry.path === shown.file.path)
					: undefined;
			setShown(
				stillStaged !== undefined && place !== undefined
					? {
							kind: "staged",
							place,
							file: {
								path: stillStaged.path,
								...(stillStaged.status === "renamed" && stillStaged.previous !== undefined
									? { previous: stillStaged.previous }
									: {}),
								status: stillStaged.status,
								additions: 0,
								deletions: 0,
								binary: false,
							},
						}
					: undefined,
			);
			if (stillStaged === undefined) setNavigating(undefined);
		} else {
			setShown(listing?.retained);
			if (!listing?.retained) setNavigating(undefined);
		}
	}
	const onViewed = useCallback(
		(path: string, on: boolean) =>
			setViewed((now) => {
				const next = new Set(now);
				if (on) next.add(path);
				else next.delete(path);
				return next;
			}),
		[],
	);
	const onOpen = useCallback((path: string, open: boolean) => setOpened((now) => new Map(now).set(path, open)), []);
	const onFolder = useCallback((path: string, open: boolean) => setFolders((now) => new Map(now).set(path, open)), []);
	const onPick = useCallback(
		(file: ChangedFile, listed: boolean) => {
			if (place === undefined || stale) return;
			setNavigating(false);
			setOpened((now) => new Map(now).set(file.path, true));
			setShown((now) =>
				listed && !many
					? {
							kind: "all",
							place,
							jump: { path: file.path, count: (now?.kind === "all" ? now.jump.count : 0) + 1 },
						}
					: { kind: "one", place, file },
			);
		},
		[place, stale, many],
	);
	const onPreviewStaged = useCallback(
		(file: WorkingFile) => {
			if (place === undefined || stale) return;
			setNavigating(false);
			setShown({
				kind: "staged",
				place,
				file: {
					path: file.path,
					...(file.status === "renamed" && file.previous !== undefined ? { previous: file.previous } : {}),
					status: file.status,
					additions: 0,
					deletions: 0,
					binary: false,
				},
			});
		},
		[place, stale],
	);
	const onScope = (next: Scope) => {
		setChosen(next);
		setNavigating(undefined);
	};
	const pick = useCallback(
		(revision: string, extend: boolean) =>
			setPicked((now) =>
				extend && now.kind === "revisions"
					? { kind: "revisions", anchor: now.anchor, other: revision }
					: { kind: "revisions", anchor: revision, other: revision },
			),
		[],
	);
	const nodes = useMemo(() => (changed === undefined ? [] : treeOf(changed, undefined)), [changed]);
	const navigatorOpen = navigating ?? (changed !== undefined && (many || changed.files.length === 0));

	const tree = useMemo(
		(): TreeShared | undefined =>
			listing === undefined
				? undefined
				: {
						place: listing.place,
						branch: listing.branch,
						stale,
						review,
						byFile,
						viewed,
						picked: shown?.kind === "one" ? shown.file.path : shown?.kind === "all" ? shown.jump.path : undefined,
						folders,
						onFolder,
						onPick,
					},
		[listing, stale, review, byFile, viewed, shown, folders, onFolder, onPick],
	);
	return (
		<div className={styles.pane} data-vcs-pane="">
			<Head
				layout={layout}
				onLayout={setLayout}
				onRefresh={onRefresh}
				review={review}
				comments={comments}
				stack={stack}
			/>
			{both ? <ScopeSwitch onScope={onScope} scope={scope} /> : null}
			<div className={styles.split}>
				<nav aria-label={t("files")} className={styles.navigator} data-open={navigatorOpen || undefined}>
					<button
						aria-expanded={navigatorOpen}
						className={styles.navigatorBar}
						data-vcs-navigator=""
						onClick={() => setNavigating(!navigatorOpen)}
						type="button"
					>
						<span aria-hidden="true" className={styles.treeChevron}>
							{navigatorOpen ? <ExpandMoreIcon /> : <ChevronRightIcon />}
						</span>
						{changed === undefined ? <Text>{t("files")}</Text> : <Summary changed={changed} />}
						{shown?.kind === "one" ? <span className={styles.navigatorFile}>{shown.file.path}</span> : null}
					</button>
					<div className={styles.navigatorBody}>
						{scope === "branch" ? (
							<Revisions
								onAll={() => setPicked(ALL)}
								onPick={pick}
								picked={picked}
								range={range}
								stack={stack}
							/>
						) : null}
						{scope === "uncommitted" && workingRead.kind === "failed" ? (
							<div className={styles.workingControls} data-vcs-working-error="">
								<ErrorLine text={errorText(workingRead.error)} />
								<Button
									className={styles.fileAction}
									data-vcs-working-retry=""
									density="compact"
									disabled={stale}
									hierarchy="tertiary"
									onClick={onRefresh}
								>
									{t("refresh")}
								</Button>
							</div>
						) : null}
						{scope === "uncommitted" && workingTree !== undefined ? (
							<WorkingTreeControls
								commitMessage={commitMessage}
								error={workingAction.error}
								onCommit={onCommit}
								onCommitMessage={setCommitMessage}
								onDiscardFile={onDiscardFile}
								onPreviewStaged={onPreviewStaged}
								onStageAll={onStageAll}
								onStageFile={onStageFile}
								onUnstageAll={onUnstageAll}
								onUnstageFile={onUnstageFile}
								pending={workingAction.pending}
								previewedStaged={shown?.kind === "staged" ? shown.file.path : undefined}
								stale={stale}
								workingTree={workingTree}
							/>
						) : null}
						{changed !== undefined ? (
							<div className={styles.navigatorSummary}>
								<Summary changed={changed} />
							</div>
						) : null}
						{changed !== undefined && tree !== undefined ? (
							<div data-stale={stale ? "" : undefined} aria-disabled={stale || undefined} data-vcs-file-list="">
								<FileTree depth={0} listed nodes={nodes} shared={tree} />
								{changed.cut ? <Text className={styles.note}>{t("filesCut")}</Text> : null}
							</div>
						) : null}
					</div>
				</nav>
				<div
					className={styles.diffs}
					data-vcs-diffs=""
					inert={listing !== undefined && range !== undefined && !sameRange(listing.place.range, range)}
				>
					{range === undefined ? <Text className={styles.note}>{t("noChanges")}</Text> : null}
					{range !== undefined && files.kind === "loading" ? (
						<Text className={styles.note}>{t("loading")}</Text>
					) : null}
					{files.kind === "failed" ? <ErrorLine text={files.error} /> : null}
					{listing !== undefined ? (
						<Diffs
							byFile={byFile}
							changed={listing.changed}
							layout={layout}
							many={many}
							onAll={() => setShown(undefined)}
							onOpen={onOpen}
							onViewed={onViewed}
							opened={opened}
							place={listing.place}
							review={review}
							shown={shown}
							stale={stale}
							viewed={viewed}
							working={fileWorking}
						/>
					) : null}
				</div>
			</div>
		</div>
	);
}

/**
 * On a refresh of the same range, find the picked file by path. Follow only its branch of
 * the lazy tree (even if now closed); an open folder uses the same answer in the file list.
 */
async function readFiles(
	review: Review,
	place: SectionPlace,
	shown: Shown | undefined,
	errorText: ReturnType<typeof useErrorText>,
	ctx: Context,
) {
	const { at, range } = place;
	const changed = await review.files({ at, range }, ctx);
	const branch = new Map<string, Loaded<ChangedFiles>>();
	let retained: Shown | undefined;
	if (shown && shown.kind !== "staged" && sameRange(shown.place.range, range)) {
		const path = shown.kind === "one" ? shown.file.path : shown.jump.path;
		let within = changed;
		for (;;) {
			// machine-paths: the repository's own slash-separated paths.
			const folder = within.folders.find((folder) => path.startsWith(`${folder.path}/`));
			if (!folder) break;
			try {
				within = await review.files({ at, range, folder: folder.path }, ctx);
				branch.set(folder.path, { kind: "ready", value: within, stale: false });
			} catch (error) {
				ctx.abortSignal?.throwIfAborted();
				// A folder failure belongs in its row, not in place of the whole range.
				branch.set(folder.path, { kind: "failed", error: errorText(error) });
				return { place, changed, branch, retained: undefined };
			}
		}
		const file = within.files.find((file) => file.path === path);
		if (file)
			retained =
				shown.kind === "all" && changed.files.length <= MANY_FILES && within === changed
					? { ...shown, place }
					: { kind: "one", file, place };
	}
	return { place, changed, branch, retained };
}

const EMPTY: ReadonlySet<string> = new Set();

const NO_CHOICES: ReadonlyMap<string, boolean> = new Map();

/**
 * How many patches a pane asks for at once. Many at once (a refresh of every file read) would send the page more than
 * it reads while it draws them, and the server cuts a connection that far behind.
 */
const PATCHES_AT_ONCE = 4;

const NO_THREADS: readonly Thread[] = [];

/** What the reader does to scroll: any of it ends a jump's hold on its file. */
const READER_SCROLLS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/** A range's summary: how many files changed (a new folder's counted whole), lines added and removed. */
function Summary({ changed }: { readonly changed: ChangedFiles }) {
	const { t } = useMessages(messages);
	let count = 0;
	let additions = 0;
	let deletions = 0;
	for (const file of changed.files) {
		count++;
		additions += file.additions;
		deletions += file.deletions;
	}
	for (const folder of changed.folders) count += folder.files;
	return (
		<span className={styles.summary}>
			<Text>{t("filesChanged", count)}</Text>
			<span className={styles.counts}>
				<span className={styles.added}>{`+${additions}`}</span>
				<span className={styles.removed}>{`−${deletions}`}</span>
			</span>
		</span>
	);
}

/**
 * The diffs side: one file's diff (picked in a long list or inside a new folder), else every listed file's in path
 * order, each open unless the reader closed it or it changed too many lines, scrolled to the file picked last; with
 * too many files for that, a line asking for a pick. The comments on files not in the range close it.
 */
function Diffs({
	changed,
	shown,
	many,
	place,
	review,
	layout,
	byFile,
	viewed,
	onViewed,
	opened,
	onOpen,
	onAll,
	stale,
	working,
}: {
	readonly changed: ChangedFiles;
	readonly shown: Shown | undefined;
	readonly many: boolean;
	readonly place: SectionPlace;
	readonly review: Review;
	readonly layout: Layout;
	readonly byFile: ReadonlyMap<string, readonly Thread[]>;
	readonly viewed: ReadonlySet<string>;
	readonly onViewed: (path: string, viewed: boolean) => void;
	readonly opened: ReadonlyMap<string, boolean>;
	readonly onOpen: (path: string, open: boolean) => void;
	readonly onAll: () => void;
	readonly stale: boolean;
	readonly working?:
		| {
				readonly byFile: ReadonlyMap<string, FileWorkingInfo>;
				readonly capabilities: WorkingCapabilities;
				readonly pending: boolean;
				readonly onStage: (path: string, previous?: string) => void;
				readonly onUnstage: (path: string, previous?: string) => void;
				readonly onDiscard: (path: string, previous?: string) => void;
		  }
		| undefined;
}) {
	const { t } = useMessages(messages);
	const jump = shown?.kind === "all" ? shown.jump : undefined;
	const list = useRef<HTMLDivElement>(null);
	// A jump keeps its file at the top while the diffs around it load and grow (the browser's scroll anchoring keeps
	// none of them in place here), until the reader scrolls themselves.
	useEffect(() => {
		const content = list.current;
		const scroller = content?.parentElement;
		const target = jump === undefined ? null : document.getElementById(sectionId(jump.path));
		if (content === null || scroller == null || target === null) return;
		const place = () => target.scrollIntoView({ block: "start" });
		const observer = new ResizeObserver(place);
		const release = () => observer.disconnect();
		place();
		observer.observe(content);
		for (const type of READER_SCROLLS) scroller.addEventListener(type, release, { passive: true });
		return () => {
			observer.disconnect();
			for (const type of READER_SCROLLS) scroller.removeEventListener(type, release);
		};
	}, [jump]);
	const elsewhere = useMemo(() => {
		const paths = new Set(changed.files.map((file) => file.path));
		// A thread in a new folder is in this range: its file shows once picked in the list.
		// machine-paths: a repository's own `/`-separated path (git's form on every system), never a machine's.
		const folders = changed.folders.map((folder) => `${folder.path}/`);
		return [...byFile]
			.filter(([path]) => !paths.has(path) && !folders.some((folder) => path.startsWith(folder)))
			.flatMap(([, threads]) => threads);
	}, [byFile, changed]);
	// Keep a picked section in the same keyed list when a refresh crosses the file limit.
	const stagedPreview = shown?.kind === "staged";
	const one = shown?.kind === "one" || stagedPreview;
	const files = one ? [shown.file] : many ? [] : changed.files;
	const section = (file: ChangedFile) => {
		const info = working?.byFile.get(file.path);
		const fileWorking: FileWorkingActions | undefined =
			working !== undefined && info !== undefined
				? {
						info,
						capabilities: working.capabilities,
						pending: working.pending,
						onStage: working.onStage,
						onUnstage: working.onUnstage,
						onDiscard: working.onDiscard,
					}
				: undefined;
		return (
			<FileSection
				file={file}
				key={stagedPreview ? `staged:${file.path}` : file.path}
				layout={layout}
				onOpen={onOpen}
				onViewed={onViewed}
				opened={
					stagedPreview ? true : (opened.get(file.path) ?? (one || file.additions + file.deletions <= MANY_LINES))
				}
				stale={stale}
				staged={stagedPreview}
				place={place}
				review={review}
				threads={byFile.get(file.path) ?? NO_THREADS}
				viewed={stagedPreview ? false : viewed.has(file.path)}
				working={fileWorking}
			/>
		);
	};
	return (
		<div className={styles.files} data-stale={stale || undefined} ref={list}>
			{stagedPreview || (one && !many && changed.files.length > 0) ? (
				<Button
					className={styles.allFiles}
					data-vcs-all-files=""
					disabled={stale}
					density="compact"
					hierarchy="tertiary"
					iconStart={<ChevronLeftIcon />}
					onClick={onAll}
				>
					{t("allFiles")}
				</Button>
			) : null}
			{!one && many ? <Text className={styles.note}>{t("manyFiles")}</Text> : null}
			{!stagedPreview && changed.files.length === 0 && changed.folders.length === 0 ? (
				<Text className={styles.note}>{t("noChanges")}</Text>
			) : null}
			{files.map(section)}
			{!one && !many && changed.folders.length > 0 ? (
				<Text className={styles.note}>{t("foldersInList")}</Text>
			) : null}
			{elsewhere.length > 0 ? (
				<section className={styles.elsewhere} data-vcs-elsewhere="">
					<Text className={styles.sectionTitle}>{t("elsewhere")}</Text>
					<StaleReview value={stale}>
						{elsewhere.map((thread) => (
							<ThreadCard apart="elsewhere" key={thread.start.comment} review={review} thread={thread} />
						))}
					</StaleReview>
				</section>
			) : null}
		</div>
	);
}

/** The pane's head: branch and base, Send, the layout, Refresh. */
function Head({
	stack,
	review,
	comments,
	layout,
	onLayout,
	onRefresh,
}: {
	readonly stack: Stack;
	readonly review: Review;
	readonly comments: readonly Comment[];
	readonly layout: Layout;
	readonly onLayout: (layout: Layout) => void;
	readonly onRefresh: () => void;
}) {
	const { t } = useMessages(messages);
	const me = useMe();
	const action = useAction(review);
	const drafts = comments.filter(
		(comment) =>
			comment.state === "draft" &&
			comment.author.kind === "person" &&
			me?.kind === "person" &&
			comment.author.person === me.person,
	).length;
	const branch = stack.branch === "" ? t("detached") : stack.branch;
	return (
		<header className={styles.head}>
			<div className={styles.headLine}>
				<span aria-hidden="true" className={styles.headIcon}>
					<CallSplitIcon />
				</span>
				<Text className={styles.branch} data-vcs-branch="">
					<span title={branch}>{branch}</span>
					{stack.base === null ? null : <span title={stack.base.name}>{t("branchBase", stack.base.name)}</span>}
				</Text>
				<div className={styles.headTools}>
					<SegmentedControl.Root<Layout>
						aria-label={t("layout")}
						density="compact"
						value={[layout]}
						onValueChange={([next]) => {
							if (next !== undefined) onLayout(next);
						}}
					>
						{(["unified", "split"] as const).map((each) => (
							<Tooltip.Root key={each}>
								<Tooltip.Trigger
									render={
										<SegmentedControl.Item
											aria-label={t(each)}
											className={styles.layoutItem}
											data-vcs-layout={each}
											value={each}
										/>
									}
								>
									{each === "unified" ? <ViewAgendaIcon /> : <ViewColumn2Icon />}
								</Tooltip.Trigger>
								<Tooltip.Portal>
									<Tooltip.Positioner>
										<Tooltip.Popup>{t(each)}</Tooltip.Popup>
									</Tooltip.Positioner>
								</Tooltip.Portal>
							</Tooltip.Root>
						))}
					</SegmentedControl.Root>
					<Tooltip.Root>
						<Tooltip.Trigger
							render={
								<IconButton
									aria-label={t("refresh")}
									className={styles.refresh}
									data-vcs-refresh=""
									hierarchy="tertiary"
									onClick={onRefresh}
								/>
							}
						>
							<RefreshIcon />
						</Tooltip.Trigger>
						<Tooltip.Portal>
							<Tooltip.Positioner>
								<Tooltip.Popup>{t("refresh")}</Tooltip.Popup>
							</Tooltip.Positioner>
						</Tooltip.Portal>
					</Tooltip.Root>
				</div>
			</div>
			{stack.base === null ? <Text className={styles.note}>{t("noBase")}</Text> : null}
			{drafts > 0 ? (
				<div className={styles.sendLine}>
					<Text className={styles.note}>{t("sendHint")}</Text>
					<Button
						className={styles.send}
						data-vcs-send={drafts}
						density="compact"
						disabled={action.pending}
						onClick={() => void action.run((ctx) => review.send({ requestId: uuidv7() }, ctx))}
					>
						{t("send", drafts)}
					</Button>
				</div>
			) : null}
			<ErrorLine text={action.error} />
		</header>
	);
}

/** The switch between the uncommitted changes and the branch. */
function ScopeSwitch({ scope, onScope }: { readonly scope: Scope; readonly onScope: (scope: Scope) => void }) {
	const { t } = useMessages(messages);
	return (
		<SegmentedControl.Root<Scope>
			aria-label={t("scope")}
			className={styles.scope}
			density="compact"
			value={[scope]}
			onValueChange={([next]) => {
				if (next !== undefined) onScope(next);
			}}
		>
			{SCOPES.map((each) => (
				<SegmentedControl.Item data-vcs-scope={each} key={each} value={each}>
					{each === "uncommitted" ? t("uncommitted") : t("branchScope")}
				</SegmentedControl.Item>
			))}
		</SegmentedControl.Root>
	);
}

/** How many commits the list shows before the reader asks for all of them. */
const FOLDED_COMMITS = 5;

/**
 * The commits to pick a range from: all changes (with what is uncommitted), then each commit, newest first, the first
 * `FOLDED_COMMITS` until the reader asks for all.
 */
function Revisions({
	stack,
	picked,
	range,
	onAll,
	onPick,
}: {
	readonly stack: Stack;
	readonly picked: Picked;
	readonly range: VcsRange | undefined;
	readonly onAll: () => void;
	readonly onPick: (revision: string, extend: boolean) => void;
}) {
	const { t } = useMessages(messages);
	const { revisions } = stack;
	const inRange = useMemo(() => {
		if (range === undefined) return new Set<string>();
		const from = revisions.findIndex((revision) => revision.revision === range.from);
		const to = revisions.findIndex((revision) => revision.revision === range.to);
		return new Set(revisions.slice(to, from + 1).map((revision) => revision.revision));
	}, [revisions, range]);
	const [unfolded, setUnfolded] = useState(false);
	const commits = revisions.filter((revision) => revision.kind === "commit");
	const listed = unfolded ? commits : commits.slice(0, FOLDED_COMMITS);
	return (
		<nav className={styles.revisions} aria-label={t("commits", commits.length)}>
			<button
				aria-pressed={picked.kind === "all"}
				className={styles.revision}
				data-picked={picked.kind === "all" || undefined}
				data-vcs-all=""
				onClick={onAll}
				type="button"
			>
				<span className={styles.revisionTitle}>{t("allChanges")}</span>
				<span className={styles.revisionMeta}>{t("commits", commits.length)}</span>
			</button>
			{listed.map((revision) => (
				<RevisionRow
					key={revision.revision}
					onPick={onPick}
					picked={picked.kind === "revisions" && inRange.has(revision.revision)}
					revision={revision}
				/>
			))}
			{listed.length < commits.length ? (
				<Button
					className={styles.allCommits}
					data-vcs-all-commits=""
					density="compact"
					hierarchy="tertiary"
					onClick={() => setUnfolded(true)}
				>
					{t("allCommits", commits.length)}
				</Button>
			) : null}
			{stack.cut && listed.length === commits.length ? <Text className={styles.note}>{t("stackCut")}</Text> : null}
			{commits.length > 1 ? <Text className={styles.hint}>{t("pickHint")}</Text> : null}
		</nav>
	);
}

/** One commit to pick: its short id, title, author and age. */
const RevisionRow = memo(function RevisionRow({
	revision,
	picked,
	onPick,
}: {
	readonly revision: Revision;
	readonly picked: boolean;
	readonly onPick: (revision: string, extend: boolean) => void;
}) {
	return (
		<button
			aria-pressed={picked}
			className={styles.revision}
			data-picked={picked || undefined}
			data-vcs-revision={revision.revision}
			onClick={(event) => onPick(revision.revision, event.shiftKey)}
			type="button"
		>
			<code className={styles.sha}>{revision.short}</code>
			<span className={styles.revisionTitle}>{revision.title}</span>
			<span className={styles.revisionMeta}>
				{revision.author} · <TimeAgo at={revision.at} />
			</span>
		</button>
	);
});

/** The range `picked` names in `revisions` (all of them for `all`, or a pick no longer there); none without any. */
function rangeOf(revisions: readonly Revision[], picked: Picked): VcsRange | undefined {
	const newest = revisions[0];
	const oldest = revisions.at(-1);
	if (newest === undefined || oldest === undefined) return undefined;
	if (picked.kind === "revisions") {
		const a = revisions.findIndex((revision) => revision.revision === picked.anchor);
		const b = revisions.findIndex((revision) => revision.revision === picked.other);
		// Newest first: the larger index is the older end.
		if (a !== -1 && b !== -1)
			return { from: revisions[Math.max(a, b)]!.revision, to: revisions[Math.min(a, b)]!.revision };
	}
	return { from: oldest.revision, to: newest.revision };
}

/** Maps each working-tree path to whether it has staged, unstaged, and/or untracked changes. */
function workingInfoByFile(workingTree: WorkingTree | undefined): ReadonlyMap<string, FileWorkingInfo> {
	const map = new Map<string, FileWorkingInfo>();
	if (workingTree === undefined) return map;
	for (const file of workingTree.staged) {
		map.set(file.path, {
			staged: true,
			unstaged: false,
			untracked: false,
			conflicted: false,
			submodule: false,
			submoduleDirtyOnly: false,
		});
	}
	for (const file of workingTree.unstaged) {
		const prev = map.get(file.path);
		map.set(file.path, {
			staged: prev?.staged ?? false,
			unstaged: true,
			untracked: file.untracked,
			conflicted: file.conflicted === true,
			submodule: file.submodule === true,
			submoduleDirtyOnly: file.submoduleDirtyOnly === true,
		});
	}
	return map;
}

/** Separated staged/unstaged lists, bulk stage/unstage buttons, and commit bar for uncommitted changes. */
function WorkingTreeControls({
	workingTree,
	commitMessage,
	onCommitMessage,
	onCommit,
	onPreviewStaged,
	onStageAll,
	onStageFile,
	onUnstageAll,
	onUnstageFile,
	onDiscardFile,
	pending,
	previewedStaged,
	stale,
	error,
}: {
	readonly workingTree: WorkingTree;
	readonly commitMessage: string;
	readonly onCommitMessage: (value: string) => void;
	readonly onCommit: (message: string) => void;
	readonly onPreviewStaged: (file: WorkingFile) => void;
	readonly onStageAll: () => void;
	readonly onStageFile: (path: string, previous?: string) => void;
	readonly onUnstageAll: () => void;
	readonly onUnstageFile: (path: string, previous?: string) => void;
	readonly onDiscardFile: (path: string, previous?: string) => void;
	readonly pending: boolean;
	readonly previewedStaged: string | undefined;
	readonly stale: boolean;
	readonly error: string | undefined;
}) {
	const { t } = useMessages(messages);
	const [confirmingDiscard, setConfirmingDiscard] = useState<string>();
	const { staged, unstaged, capabilities, cut: truncated, mergeReady } = workingTree;
	const hasStaged = staged.length > 0;
	const hasUnstaged = unstaged.length > 0;
	const hasConflicts = workingTree.hasConflicts ?? unstaged.some((file) => file.conflicted === true);
	const canStageAll =
		capabilities.stage &&
		(workingTree.hasStageable ?? unstaged.some((file) => !file.conflicted && !file.submoduleDirtyOnly));
	const canUnstageAll = hasStaged && capabilities.unstage;
	const showCommitBar = (hasStaged || mergeReady === true) && capabilities.commit;
	const canCommit = showCommitBar && !hasConflicts;
	if (
		confirmingDiscard !== undefined &&
		!unstaged.some(
			(file) => file.path === confirmingDiscard && !file.untracked && !file.conflicted && !file.submodule,
		)
	) {
		setConfirmingDiscard(undefined);
	}
	if (!hasStaged && !hasUnstaged && !canStageAll && !showCommitBar && error === undefined) return null;
	const commitBar = showCommitBar ? (
		<form
			className={styles.commitBar}
			data-vcs-commit-bar=""
			onSubmit={(event) => {
				event.preventDefault();
				if (canCommit) onCommit(commitMessage);
			}}
		>
			<textarea
				aria-label={t("commitMessage")}
				className={styles.commitInput}
				data-vcs-commit-message=""
				disabled={stale || pending}
				onChange={(event) => onCommitMessage(event.target.value)}
				onKeyDown={(event) => {
					if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
					if (event.shiftKey && !event.metaKey && !event.ctrlKey) return;
					event.preventDefault();
					if (!stale && !pending && canCommit && commitMessage.trim() !== "") onCommit(commitMessage);
				}}
				placeholder={t("commitPlaceholder")}
				rows={1}
				value={commitMessage}
			/>
			<Button
				data-vcs-commit=""
				density="compact"
				disabled={stale || pending || !canCommit || commitMessage.trim() === ""}
				type="submit"
			>
				{t("commit")}
			</Button>
		</form>
	) : null;
	return (
		<div className={styles.workingControls} data-vcs-working-controls="">
			{hasStaged ? (
				<section className={styles.stagedSection} data-vcs-staged-section="">
					<div className={styles.workingHead}>
						<Text className={styles.workingTitle}>
							{truncated ? `${t("stagedHeading", staged.length)}+` : t("stagedHeading", staged.length)}
						</Text>
						{canUnstageAll ? (
							<Button
								className={styles.fileAction}
								data-vcs-unstage-all=""
								density="compact"
								disabled={stale || pending}
								hierarchy="tertiary"
								onClick={onUnstageAll}
							>
								{t("unstageAll")}
							</Button>
						) : null}
					</div>
					<ul className={styles.stagedList} data-vcs-staged-list="">
						{staged.map((file) => (
							<li className={styles.stagedRow} data-vcs-staged-file={file.path} key={file.path}>
								<button
									aria-current={previewedStaged === file.path || undefined}
									className={styles.stagedPathButton}
									data-vcs-staged-preview={file.path}
									disabled={stale}
									onClick={() => onPreviewStaged(file)}
									title={file.path}
									type="button"
								>
									<StatusLetter status={file.status} />
									<span className={styles.stagedPath}>{file.path}</span>
								</button>
								{capabilities.unstage ? (
									<Button
										className={styles.fileAction}
										data-vcs-unstage-item={file.path}
										density="compact"
										disabled={stale || pending}
										hierarchy="tertiary"
										onClick={() =>
											onUnstageFile(file.path, file.status === "renamed" ? file.previous : undefined)
										}
									>
										{t("unstage")}
									</Button>
								) : null}
							</li>
						))}
					</ul>
					{truncated ? (
						<Text className={styles.note} data-vcs-working-truncated="">
							{t("filesCut")}
						</Text>
					) : null}
					{commitBar}
				</section>
			) : commitBar !== null ? (
				<section className={styles.stagedSection} data-vcs-merge-commit="">
					{commitBar}
				</section>
			) : null}
			{hasUnstaged || canStageAll ? (
				<section className={styles.stagedSection} data-vcs-unstaged-section="">
					<div className={styles.workingHead}>
						<Text className={styles.workingTitle}>
							{truncated ? `${t("unstagedHeading", unstaged.length)}+` : t("unstagedHeading", unstaged.length)}
						</Text>
						{canStageAll ? (
							<Button
								className={styles.fileAction}
								data-vcs-stage-all=""
								density="compact"
								disabled={stale || pending}
								hierarchy="tertiary"
								onClick={onStageAll}
							>
								{t("stageAll")}
							</Button>
						) : null}
					</div>
					{hasUnstaged ? (
						<ul className={styles.stagedList} data-vcs-unstaged-list="">
							{unstaged.map((file) => {
								const canDiscard =
									!file.untracked && !file.conflicted && !file.submodule && capabilities.discard;
								const confirming = confirmingDiscard === file.path;
								return (
									<li className={styles.stagedRow} data-vcs-unstaged-file={file.path} key={file.path}>
										<StatusLetter status={file.status} />
										<span className={styles.stagedPath} title={file.path}>
											{file.path}
										</span>
										{file.conflicted ? (
											<span className={styles.conflictBadge} data-vcs-conflict-badge="">
												{t("conflictBadge")}
											</span>
										) : null}
										{capabilities.stage && !file.submoduleDirtyOnly ? (
											<Button
												className={styles.fileAction}
												data-vcs-stage-item={file.path}
												density="compact"
												disabled={stale || pending}
												hierarchy="tertiary"
												onClick={() =>
													onStageFile(file.path, file.status === "renamed" ? file.previous : undefined)
												}
											>
												{t("stage")}
											</Button>
										) : null}
										{canDiscard ? (
											confirming ? (
												<span className={styles.discardConfirm} data-vcs-discard-item-prompt={file.path}>
													<Button
														className={styles.discardConfirmButton}
														data-vcs-discard-item-confirm={file.path}
														density="compact"
														disabled={stale || pending}
														hierarchy="secondary"
														onClick={() => {
															setConfirmingDiscard(undefined);
															onDiscardFile(
																file.path,
																file.status === "renamed" ? file.previous : undefined,
															);
														}}
													>
														{t("discardConfirmButton")}
													</Button>
													<Button
														className={styles.cancel}
														data-vcs-discard-item-cancel={file.path}
														density="compact"
														disabled={stale || pending}
														hierarchy="tertiary"
														onClick={() => setConfirmingDiscard(undefined)}
													>
														{t("cancel")}
													</Button>
												</span>
											) : (
												<Button
													className={styles.fileAction}
													data-vcs-discard-item={file.path}
													density="compact"
													disabled={stale || pending}
													hierarchy="tertiary"
													onClick={() => setConfirmingDiscard(file.path)}
												>
													{t("discard")}
												</Button>
											)
										) : null}
									</li>
								);
							})}
						</ul>
					) : null}
				</section>
			) : null}
			<ErrorLine text={error} />
		</div>
	);
}

/** The threads of `stack`'s repository, by file. */
function threadsByFile(comments: readonly Comment[], stack: Stack): ReadonlyMap<string, readonly Thread[]> {
	const byFile = new Map<string, Thread[]>();
	const here = comments.filter((comment) => comment.anchor.root === stack.root);
	for (const thread of threadsOf(here)) {
		const list = byFile.get(thread.start.anchor.path) ?? [];
		list.push(thread);
		byFile.set(thread.start.anchor.path, list);
	}
	return byFile;
}
