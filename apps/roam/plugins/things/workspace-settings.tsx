// A workspace's Settings face (target §18 `Settings`, §20 "Workspace Settings"): unified 8-topic Settings hub with a
// top scope switch (`Everywhere` / `This project` / `This session`), live search across all topics, subtle
// `"From <plugin>"` attribution on items, and narrower-scope overridden markers with 1-click Reset.
// A reader inert here (only on the path to where they are present) sees nothing.

import { Button } from "@earendil-works/elanor-react";
import {
	compareNames,
	foldName,
	type KindName,
	type KindView,
	type ManagedRow,
	type MessagesOf,
	type OpensWith,
	type PathRow,
	Pi,
	type PluginOrigin,
	type SettingsTopic,
	type ThingId,
	ThingKindsView,
	type Translator,
	type WorkspaceId,
	wordsOf,
} from "@earendil-works/pi-roam/v1";
import { ContextToolsKind } from "@earendil-works/pi-roam/v1/context";
import { AgentTools } from "@earendil-works/pi-roam/v1/harness";
import { ModelToolsKind } from "@earendil-works/pi-roam/v1/model-tools";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ActionRow,
	AddIcon,
	AddThing,
	ArchiveIcon,
	ChevronRightIcon,
	DeleteIcon,
	groupRows,
	LockIcon,
	MoveDialog,
	overrideStateOf,
	type PiSetting,
	PiSettings,
	plugin,
	RowHeading,
	RowList,
	RowNote,
	RowSheet,
	SearchField,
	type SettingsManage,
	SwitchRow,
	slotOf,
	useAction,
	useHeld,
	useHost,
	useKindGrouping,
	useKindIcon,
	useLinks,
	useLocate,
	useManagedThings,
	useMe,
	useMessages,
	useMessageText,
	useNames,
	useNarrowViewport,
	usePageSlot,
	useRegistry,
	useScreenId,
	useWorkspace,
	ValueRow,
	VisibilityOffIcon,
} from "@earendil-works/pi-roam/v1/web";
import {
	type KindGroup,
	pluginOfName,
	type RowData,
	SettingsInitialQuery,
	ThingPages,
	useOpenThing,
	usePluginInfo,
	type WorkspaceFaceShown,
	WorkspacePages,
	workspaceFaceOf,
} from "@earendil-works/pi-roam/v1/web/kit";
import { type ComponentProps, memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { AccountRows } from "./account-rows.tsx";
import type { WorkspaceSettingsPane } from "./contract.web.ts";
import { ErrorLine } from "./error-line.tsx";
import { type LockedSeeds, useLockedSeeds } from "./file-policy-lines.tsx";
import { OpensWithRow, useOpensWithChoices } from "./opens-with-choice.tsx";
import { ORIGIN_WORD, page } from "./page-messages.ts";
import { AllGroupsRow, AllLinksRow, AllPeopleRow } from "./pi-overviews.tsx";
import { thingsPlugin } from "./plugin.ts";
import { useSheetActions } from "./row-actions.ts";
import { ConfirmSheet } from "./row-sheet.tsx";
import { ChoiceRow, FoldRow, type RowAct } from "./rows.tsx";
import { SETTINGS_TOPICS, TOPIC_MESSAGE, topicOfPiSetting, topicOfRow } from "./settings-topics.ts";
import { SETTINGS, SettingsUp } from "./settings-up.tsx";
import { ShareRows } from "./share-rows.tsx";
import { ThingRowMenu, ThingRowSheet } from "./thing-row-sheet.tsx";
import styles from "./thing-settings.module.css";
import { PlaceName } from "./thing-title.tsx";
import { PageHeader } from "./titled-page.tsx";
import { INFO } from "./workspace-info.ts";

/** Workspace `workspace`'s Settings face, its Manage rows those `manage` names (see the file's head). */
export function WorkspaceSettings({
	workspace,
	titled,
	manage,
}: {
	readonly workspace: WorkspaceId;
	readonly titled?: "host";
	readonly manage: readonly SettingsManage[];
}) {
	// Another workspace is another face.
	return <Face host="face" key={workspace} manage={manage} titled={titled} workspace={workspace} />;
}

type PaneProps = ComponentProps<typeof WorkspaceSettingsPane>;

/** The same face in a host's pane: no way up, the kinds `omitKinds` names left out. */
export function WorkspaceSettingsPaneView({ workspace, manage, omitKinds }: PaneProps) {
	return <Face host="pane" key={workspace} manage={manage} omitKinds={omitKinds} workspace={workspace} />;
}

/** Keep search, optional exact plugin filter, active scope, and active topic with the history entry on Back. */
type SettingsSearchState = {
	readonly query: string;
	readonly plugin: string | undefined;
	readonly scope: WorkspaceId | undefined;
	readonly topic: SettingsTopic | "all";
};
const SettingsQuery = plugin(thingsPlugin.name).pageSlot<SettingsSearchState>("settings-query", {
	initial: { query: "", plugin: undefined, scope: undefined, topic: "all" },
});

/** The face (see the file's head); in a host's pane (`host: "pane"`) without its way up. */
function Face({
	workspace: initialWorkspace,
	titled,
	manage,
	host,
	omitKinds,
}: {
	readonly workspace: WorkspaceId;
	readonly titled?: "host";
	readonly manage: readonly SettingsManage[];
	readonly host: "face" | "pane";
	readonly omitKinds?: PaneProps["omitKinds"];
}) {
	const { t } = useMessages(page);
	const names = useNames();
	// Ancestor context of the opened workspace stays available so the top scope switch moves between scopes in place.
	const contextLocated = useLocate({ kind: "workspace", workspace: initialWorkspace });
	const presentSteps = useMemo(
		() => (contextLocated.kind === "ready" ? contextLocated.path.filter((step) => step.present) : []),
		[contextLocated],
	);
	const [screen] = useState(useScreenId());
	const [search, setSearch] = usePageSlot(SettingsQuery, screen);
	const query = search.query;
	const pluginFilter = search.plugin;
	const activeTopic = search.topic;
	const setActiveTopic = (topic: SettingsTopic | "all") => {
		setSearch({ ...search, topic });
	};
	const selectedScope = search.scope ?? initialWorkspace;
	const setSelectedScope = (scope: WorkspaceId) => {
		setSearch({ ...search, scope });
	};
	const workspace = presentSteps.some((step) => step.workspace === selectedScope) ? selectedScope : initialWorkspace;
	const held = useWorkspace(workspace, INFO);
	const ready = held.kind === "ready" ? held.held : undefined;
	const info = ready?.data.info;
	const managed = useManagedThings(workspace);
	const origins = useMemo(() => {
		if (contextLocated.kind !== "ready") return undefined;
		return new Map(contextLocated.path.map((step) => [step.workspace, names.place(step.kind, step.name)]));
	}, [contextLocated, names]);
	const kindsView = useHeld(ThingKindsView, {}, KINDS);
	// Hide needs the locks, but their hold needs no row: send it with the lists, not a round trip later.
	const locked = useLockedSeeds();
	const kinds = kindsView.kind === "ready" ? kindsView.held.data.kinds : undefined;
	const pages = useRegistry(WorkspacePages);
	const me = useMe();
	const links = useLinks();
	const [adding, setAdding] = useState(false);
	const hostRef = useHost();
	useEffect(() => {
		const pending = slotOf(hostRef, SettingsInitialQuery, workspace);
		const initial = pending.read();
		if (initial.kind === "none") return;
		pending.set({ kind: "none" });
		switch (initial.kind) {
			case "query":
				setSearch({ query: initial.query, plugin: undefined, scope: undefined, topic: "all" });
				break;
			case "plugin":
				setSearch({ query: initial.label, plugin: initial.plugin, scope: undefined, topic: "all" });
				break;
		}
	}, [hostRef, workspace, setSearch]);
	const handleQueryChange = (next: string) => {
		setSearch({ ...search, query: next, plugin: undefined });
	};
	const resetAction = useAction(ready?.can.move);
	const showHiddenAction = useAction(ready);
	// The lists below are memo parts given values made once per change of what they are made of (the rows, the kinds,
	// the face), never of the place's `info`: a rename renders the head alone.
	const managedRows = managed.kind === "ready" ? managed.rows : undefined;
	const rows = useMemo(
		() => (omitKinds === undefined ? managedRows : managedRows?.filter((row) => !omitKinds.has(row.kind))),
		[managedRows, omitKinds],
	);
	const kind = info?.kind;
	const face = useMemo(
		() => (pages === undefined || kind === undefined ? undefined : workspaceFaceOf(pages.get(kind)?.value)),
		[pages, kind],
	);
	// What the face and the host both offer.
	const offered = useMemo(() => face?.manage.filter((item) => manage.includes(item)) ?? [], [face, manage]);
	const shown = useMemo(
		() => (rows === undefined || kinds === undefined ? undefined : inEffect(rows, kinds)),
		[rows, kinds],
	);
	const hidden = useMemo(() => rows?.filter((row) => row.from !== null && row.hidden) ?? [], [rows]);
	// On initial mount before the workspace or its ancestor path is known, or when the workspace isn't present, render
	// nothing. Once the scope switch is mounted, keep header/scope/topic/search controls mounted while a newly selected
	// ancestor scope's workspace hold warms up so focus on the pressed scope button is never dropped.
	if (info !== undefined && !info.present) return null;
	const scopeReady = info?.present === true && face !== undefined;
	if (!scopeReady && presentSteps.length === 0) return null;
	const activeStep = presentSteps.find((step) => step.workspace === workspace);
	const pi = info !== undefined ? info.parent === null : activeStep?.kind === Pi.name;
	const session = (info?.kind ?? activeStep?.kind) === SessionWorkspace.name;
	// The parent, named from the face's path (Pi down to here), not a hold of its own.
	const currentIndex =
		contextLocated.kind === "ready" ? contextLocated.path.findIndex((step) => step.workspace === workspace) : -1;
	const parent =
		currentIndex > 0 && contextLocated.kind === "ready" ? contextLocated.path[currentIndex - 1] : undefined;
	const parentName = parent === undefined ? undefined : names.place(parent.kind, parent.name);
	const owner = me?.kind === "person" && me.owner;
	const place =
		info !== undefined
			? names.place(info.kind, info.name)
			: activeStep !== undefined
				? names.place(activeStep.kind, activeStep.name)
				: "";
	const move = ready?.can.move;
	const newHere =
		!scopeReady || shown === undefined || ready?.can.make === undefined ? null : (
			<ActionRow
				data={{ "data-things-new-here": "" }}
				Icon={AddIcon}
				label={t("newHere")}
				onChoose={() => setAdding(true)}
			/>
		);
	const inherit =
		scopeReady && offered.includes("inheritThings") ? (
			<InheritThings parent={parentName} workspace={workspace} />
		) : null;
	const error = (
		<>
			<ErrorLine
				text={
					held.kind === "failed"
						? held.error
						: managed.kind === "failed"
							? managed.error
							: kindsView.kind === "failed"
								? kindsView.error
								: undefined
				}
			/>
			<ErrorLine text={resetAction.error} />
			<ErrorLine text={showHiddenAction.error} />
		</>
	);
	const add = adding ? (
		<AddThing
			onAdded={(added) => {
				setAdding(false);
				if (added.kind === "thing") links.open({ kind: "thing", workspace, thing: added.thing }, SETTINGS);
				else links.open(added);
			}}
			onClose={() => setAdding(false)}
			workspace={workspace}
		/>
	) : null;
	const onReset =
		!pi && move !== undefined
			? (row: ManagedRow) => void resetAction.run((ctx) => move.removeThing({ thing: row.thing }, ctx))
			: undefined;
	const hideCapability = ready?.can.hide;
	const onShowHidden =
		hideCapability !== undefined
			? (row: ManagedRow) =>
					void showHiddenAction.run((ctx) => hideCapability.hideThing({ thing: row.thing, shown: true }, ctx))
			: undefined;
	const hasInherit = scopeReady && offered.includes("inheritThings") && !pi && hideCapability !== undefined;
	const hasGeneralControls = scopeReady && (pi || hasInherit || offered.some((item) => item !== "inheritThings"));
	const generalControls = hasGeneralControls ? (
		<>
			{inherit}
			<Manage offered={offered} workspace={workspace} />
		</>
	) : null;
	return (
		<div className={styles.face} data-things-workspace-settings={workspace}>
			{host === "pane" ? null : <SettingsUp target={{ kind: "workspace", workspace }} to={parent} />}
			{titled === "host" ? null : <Head parent={parentName} workspace={workspace} />}
			{presentSteps.length > 0 ? (
				<ScopeSwitch active={workspace} onChoose={setSelectedScope} steps={presentSteps} />
			) : null}
			<TopicNav active={activeTopic} onChoose={setActiveTopic} />
			<div data-things-list="">
				<SearchField
					autoFocus={false}
					clearLabel={t("clearSettingsSearch")}
					placeholder={t("searchSettings")}
					onChange={handleQueryChange}
					value={query}
				/>
				{error}
				{!scopeReady ? (
					held.kind === "failed" ? null : (
						<RowNote data={{ "data-things-settings-loading": "" }}>{t("loadingSettings")}</RowNote>
					)
				) : (
					<>
						<HubGroups
							activeTopic={activeTopic}
							desktopMenus={pi || host === "pane"}
							generalControls={generalControls}
							hiddenRows={hidden}
							idle={shown?.idle ?? EMPTY_THING_IDS}
							kinds={kinds ?? EMPTY_KINDS}
							locked={locked}
							onReset={onReset}
							onShowHidden={onShowHidden}
							origins={origins}
							overridden={shown?.overridden ?? EMPTY_THING_IDS}
							owner={Boolean(pi && owner)}
							personName={me?.kind === "person" ? me.name : undefined}
							pi={pi}
							place={place}
							pluginFilter={pluginFilter}
							query={query}
							resetPending={resetAction.pending}
							rows={shown?.rows ?? NO_ROWS}
							rowsLoading={
								(managed.kind !== "ready" && managed.kind !== "failed") ||
								(kindsView.kind !== "ready" && kindsView.kind !== "failed")
							}
							session={session}
							showHiddenPending={showHiddenAction.pending}
							workspace={workspace}
						/>
						{newHere === null ||
						activeTopic !== "all" ||
						query.trim() !== "" ||
						pluginFilter !== undefined ? null : (
							<RowList>{newHere}</RowList>
						)}
					</>
				)}
			</div>
			{!scopeReady ||
			hidden.length === 0 ||
			activeTopic !== "all" ||
			query.trim() !== "" ||
			pluginFilter !== undefined ? null : (
				<HiddenHere
					kinds={kinds ?? EMPTY_KINDS}
					origins={origins}
					rows={hidden}
					session={session}
					workspace={workspace}
				/>
			)}
			{scopeReady && face.share ? <ShareRows workspace={workspace} /> : null}
			{add}
		</div>
	);
}

/** Top scope switch (`Everywhere` / `This project` / `This session`) staying inside one unified Settings hub. */
function ScopeSwitch({
	steps,
	active,
	onChoose,
}: {
	readonly steps: readonly PathRow[];
	readonly active: WorkspaceId;
	readonly onChoose: (workspace: WorkspaceId) => void;
}) {
	const { t } = useMessages(page);
	const names = useNames();
	const lastProjectIndex = steps.findLastIndex((step) => step.kind !== Pi.name && step.kind !== SessionWorkspace.name);
	const labelOf = (step: PathRow, index: number): string => {
		if (index === 0 && step.kind === Pi.name) return t("scopeEverywhere");
		if (step.kind === SessionWorkspace.name) return t("scopeThisSession");
		if (index === lastProjectIndex) return t("scopeThisProject");
		return names.place(step.kind, step.name);
	};
	return (
		<fieldset aria-label={t("scopeLabel")} className={styles.scopeSwitch} data-things-scope-switch="">
			{steps.map((step, index) => {
				const selected = step.workspace === active;
				return (
					<button
						aria-pressed={selected}
						className={styles.scopeTab}
						data-things-scope={step.workspace}
						key={step.workspace}
						onClick={() => onChoose(step.workspace)}
						title={names.place(step.kind, step.name)}
						type="button"
					>
						{labelOf(step, index)}
					</button>
				);
			})}
		</fieldset>
	);
}

/** Horizontal topic filter strip for the eight fixed Settings hub topics. */
function TopicNav({
	active,
	onChoose,
}: {
	readonly active: SettingsTopic | "all";
	readonly onChoose: (topic: SettingsTopic | "all") => void;
}) {
	const { t } = useMessages(page);
	return (
		<fieldset aria-label={t("settingsTitle")} className={styles.topicBar} data-things-topic-nav="">
			<button
				aria-pressed={active === "all"}
				className={styles.topicPill}
				data-things-topic-tab="all"
				onClick={() => onChoose("all")}
				type="button"
			>
				{t("topicAll")}
			</button>
			{SETTINGS_TOPICS.map((topic) => (
				<button
					aria-pressed={active === topic}
					className={styles.topicPill}
					data-things-topic-tab={topic}
					key={topic}
					onClick={() => onChoose(topic)}
					type="button"
				>
					{t(TOPIC_MESSAGE[topic])}
				</button>
			))}
		</fieldset>
	);
}

/**
 * The rows that show: everything not hidden here, but of an `override` kind only the one in effect, as the one rule
 * says (`overrideStateOf`), and the one living here where it isn't that one (the reader manages it without being let
 * in on it): listed so a Move or Hide holder can still manage it, marked not in effect (`idle`).
 */
function inEffect(
	rows: readonly ManagedRow[],
	kinds: Readonly<Record<string, KindView>>,
): {
	readonly rows: readonly ManagedRow[];
	readonly idle: ReadonlySet<ThingId>;
	readonly overridden: ReadonlySet<ThingId>;
} {
	const shown = rows.filter((row) => row.from === null || !row.hidden);
	const kept = new Set<ThingId>();
	const idle = new Set<ThingId>();
	const overridden = new Set<ThingId>();
	const overrides = new Set(shown.flatMap((row) => (kinds[row.kind]?.override === true ? [row.kind] : [])));
	for (const kind of overrides) {
		const { inEffect, mine, after } = overrideStateOf(rows, kind, NO_MAKES, NO_ACTIONS);
		if (inEffect !== undefined) kept.add(inEffect.thing);
		if (mine !== undefined && mine === inEffect && after !== undefined) overridden.add(mine.thing);
		if (mine !== undefined && mine !== inEffect) {
			kept.add(mine.thing);
			idle.add(mine.thing);
		}
	}
	return {
		rows: shown.filter((row) => kinds[row.kind]?.override !== true || kept.has(row.thing)),
		idle: idle.size === 0 ? NONE_IDLE : idle,
		overridden: overridden.size === 0 ? NONE_IDLE : overridden,
	};
}

/** What the rows' rule needs of the reader's offers and actions: none is read for which one is in effect. */
const NO_MAKES: readonly KindName[] = [];
const NO_ACTIONS = { move: false, hide: false };

/** No row listed but not in effect. */
const NONE_IDLE: ReadonlySet<ThingId> = new Set();

/** The head: the workspace kind's icon, its name renamed in place, what it is and where (`parent`: its name, once known). */
function Head({ workspace, parent }: { readonly workspace: WorkspaceId; readonly parent: string | undefined }) {
	const { t } = useMessages(page);
	const text = useMessageText();
	const held = useWorkspace(workspace, INFO);
	const info = held.kind === "ready" ? held.held.data.info : undefined;
	const Icon = useKindIcon()(info?.kind ?? ("" as KindName));
	const pages = useRegistry(WorkspacePages);
	const title = info === undefined ? undefined : pages?.get(info.kind)?.value.title;
	if (info === undefined) return null;
	const kind = title === undefined ? "" : text(title);
	return (
		<PageHeader
			Icon={Icon}
			title={info.parent === null ? t("settingsTitle") : <PlaceName workspace={workspace} />}
			subtitle={info.parent === null ? undefined : parent === undefined ? kind : t("kindIn", kind, parent)}
		/>
	);
}

/** `HereRows`: just the local things, grouped as in Settings. */
export function HereRowsView({
	workspace,
	rows,
	tap = "settings",
}: {
	readonly workspace: WorkspaceId;
	readonly rows: readonly ManagedRow[];
	readonly tap?: "settings" | "open";
}) {
	const held = useWorkspace(workspace, INFO);
	const info = held.kind === "ready" ? held.held.data.info : undefined;
	const names = useNames();
	const locked = useLockedSeeds();
	if (info?.present !== true) return null;
	return (
		<KindGroups
			locked={locked}
			order="kind"
			place={names.place(info.kind, info.name)}
			rows={rows}
			tap={tap}
			workspace={workspace}
		/>
	);
}

type PluginSource = { readonly title: string; readonly origin: PluginOrigin };

type PageWords = Translator<(typeof page)["namespace"], MessagesOf<typeof page>>;

/** Formats `"From <plugin>"` (and origin for non-built-in plugins) unless redundant with the row or group title. */
function formatPluginSource(
	source: PluginSource | undefined,
	name: string,
	t: PageWords,
	group?: KindGroup,
): string | undefined {
	if (source === undefined) return undefined;
	const foldedSource = foldName(source.title);
	const sameAsRowOrGroup =
		(name !== "" && foldName(name) === foldedSource) ||
		(group !== undefined && foldName(group.title) === foldedSource);
	if (source.origin === "earendil") {
		if (sameAsRowOrGroup) return undefined;
		return t("fromPlugin", source.title);
	}
	const origin = t(ORIGIN_WORD[source.origin]);
	return sameAsRowOrGroup ? origin : t("fromPluginOrigin", source.title, origin);
}

type HubConfig = {
	readonly activeTopic: SettingsTopic | "all";
	readonly pluginFilter: string | undefined;
	readonly query: string;
	readonly loading: boolean;
	readonly rowsLoading: boolean;
	readonly owner: boolean;
	readonly personName: string | undefined;
	readonly pi: boolean;
	readonly session: boolean;
	readonly generalControls: ReactNode;
	readonly hiddenRows: readonly ManagedRow[];
	readonly kinds: Readonly<Record<string, KindView>>;
	readonly piSettings: readonly PiSetting[];
	readonly source: (row: ManagedRow) => PluginSource | undefined;
	readonly piSettingSource: (entry: PiSetting) => PluginSource | undefined;
	readonly topic: (row: ManagedRow) => SettingsTopic;
	readonly onReset?: (row: ManagedRow) => void;
	readonly resetPending: boolean;
	readonly onShowHidden?: (row: ManagedRow) => void;
	readonly showHiddenPending: boolean;
};

/** Groups settings rows, owner controls, and `PiSettings` rows into the eight fixed topics. */
const HubGroups = memo(function HubGroups({
	kinds,
	activeTopic,
	pluginFilter,
	query,
	owner,
	personName,
	pi,
	session,
	generalControls,
	hiddenRows,
	rowsLoading,
	onReset,
	resetPending,
	onShowHidden,
	showHiddenPending,
	...props
}: {
	readonly kinds: Readonly<Record<string, KindView>>;
	readonly activeTopic: SettingsTopic | "all";
	readonly pluginFilter: string | undefined;
	readonly query: string;
	readonly owner: boolean;
	readonly personName: string | undefined;
	readonly pi: boolean;
	readonly session: boolean;
	readonly generalControls: ReactNode;
	readonly hiddenRows: readonly ManagedRow[];
	readonly rowsLoading: boolean;
	readonly desktopMenus: boolean;
	readonly rows: readonly ManagedRow[];
	readonly idle: ReadonlySet<ThingId>;
	readonly overridden: ReadonlySet<ThingId>;
	readonly workspace: WorkspaceId;
	readonly locked: LockedSeeds;
	readonly place: string;
	readonly origins?: ReadonlyMap<WorkspaceId, string>;
	readonly onReset?: (row: ManagedRow) => void;
	readonly resetPending: boolean;
	readonly onShowHidden?: (row: ManagedRow) => void;
	readonly showHiddenPending: boolean;
}) {
	const pages = useRegistry(ThingPages);
	const piSettings = useRegistry(PiSettings) ?? NO_PI_SETTINGS;
	const pluginNames = useMemo(
		() => [
			...new Set([
				...props.rows.flatMap(({ kind }) => kinds[kind]?.plugin ?? []),
				...hiddenRows.flatMap(({ kind }) => kinds[kind]?.plugin ?? []),
				...piSettings.map(({ part }) => pluginOfName(part as KindName)),
			]),
		],
		[props.rows, hiddenRows, kinds, piSettings],
	);
	const plugins = usePluginInfo(pluginNames);
	const hub: HubConfig = {
		activeTopic,
		pluginFilter,
		query,
		loading: plugins === undefined || rowsLoading,
		rowsLoading,
		owner,
		personName,
		pi,
		session,
		generalControls,
		hiddenRows,
		kinds,
		piSettings,
		source: (row) => {
			const name = kinds[row.kind]?.plugin;
			const shown = name === undefined ? undefined : plugins?.get(name);
			return shown === undefined ? undefined : { title: shown.title, origin: shown.info.origin };
		},
		piSettingSource: (entry) => {
			const shown = plugins?.get(pluginOfName(entry.part as KindName));
			return shown === undefined ? undefined : { title: shown.title, origin: shown.info.origin };
		},
		topic: (row) => topicOfRow(row, kinds[row.kind], pages?.get(row.kind)?.value),
		onReset,
		resetPending,
		onShowHidden,
		showHiddenPending,
	};
	return <KindGroups {...props} hub={hub} order="name" />;
});

const NO_PI_SETTINGS: readonly PiSetting[] = [];
const EMPTY_KINDS: Readonly<Record<string, KindView>> = {};
const EMPTY_THING_IDS: ReadonlySet<ThingId> = new Set();

/**
 * `rows` in groups (`groupRows`), each a kind or, for kinds implementing an interface with a heading, that interface.
 * Inside the Settings hub (`hub`), groups are organized into the eight fixed topics with subtle `"From <plugin>"`
 * attribution and narrower-scope overridden markers + 1-click Reset.
 */
const KindGroups = memo(function KindGroups({
	desktopMenus = false,
	hub,
	workspace,
	rows,
	locked,
	order,
	place,
	origins,
	idle = NONE_IDLE,
	overridden = NONE_IDLE,
	tap = "settings",
}: {
	readonly desktopMenus?: boolean;
	readonly hub?: HubConfig;
	readonly workspace: WorkspaceId;
	readonly rows: readonly ManagedRow[];
	readonly locked: LockedSeeds;
	readonly order: "name" | "kind";
	readonly place: string;
	readonly origins?: ReadonlyMap<WorkspaceId, string>;
	/** Override things listed though not in effect (the one here the reader only manages): marked so. */
	readonly idle?: ReadonlySet<ThingId>;
	/** Local override things that actually supersede an inherited ancestor setting. */
	readonly overridden?: ReadonlySet<ThingId>;
	readonly tap?: "settings" | "open";
}) {
	const { t } = useMessages(page);
	const names = useNames();
	const icon = useKindIcon();
	const openThing = useOpenThing();
	const messageText = useMessageText();
	const links = useLinks();
	const narrow = useNarrowViewport();
	const anchoredMenu = desktopMenus && !narrow;
	const grouping = useKindGrouping();
	// The thing whose row's sheet is open, by its id: its row read live, the sheet gone with it (moved, deleted).
	const [chosen, setChosen] = useState<ThingId | undefined>(undefined);
	// The groups folded open, by key.
	const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(NONE_UNFOLDED);
	// An anchored menu must know that an action like Override here is available before it shows its trigger.
	const rowsToCheck = useMemo(
		() => (anchoredMenu ? rows : tap === "open" ? NO_ROWS : rows.filter((row) => !row.letIn)),
		[anchoredMenu, rows, tap],
	);
	const actionsOf = useSheetActions(workspace, rowsToCheck, tap === "open" ? "view" : "settings", locked);
	const open = (row: ManagedRow) =>
		tap === "open"
			? openThing(workspace, row.thing, row)
			: links.open({ kind: "thing", workspace, thing: row.thing }, SETTINGS);
	const more = (row: ManagedRow, name: string): RowAct | undefined =>
		(!anchoredMenu && (tap === "open" || row.letIn)) || Object.values(actionsOf(row)).includes(true)
			? {
					label: t("rowActions", name),
					onChoose: () => setChosen(row.thing),
					data: { "data-things-row-more": row.thing },
					renderMenu: anchoredMenu
						? (trigger) => (
								<ThingRowMenu
									destination="settings"
									from={row.from === null ? place : (origins?.get(row.from) ?? "")}
									locked={locked}
									row={row}
									trigger={trigger}
									workspace={workspace}
								/>
							)
						: undefined,
				}
			: undefined;
	const toggle = (key: string) =>
		setUnfolded((was) => {
			const next = new Set(was);
			if (!next.delete(key)) next.add(key);
			return next;
		});
	if (grouping === undefined) return null;
	const selected = chosen === undefined ? undefined : rows.find((row) => row.thing === chosen);
	const isLocalOverride = (row: ManagedRow): boolean => hub !== undefined && !hub.pi && overridden.has(row.thing);
	const label: RowLabel = (name, row) => {
		if (idle.has(row.thing))
			return (
				<>
					{name}{" "}
					<span className={styles.origin} data-things-not-in-effect="">
						({t("notInEffect")})
					</span>
				</>
			);
		if (isLocalOverride(row))
			return (
				<>
					{name}{" "}
					<span className={styles.overridden} data-things-overridden="">
						({t("overriddenHere")})
					</span>
				</>
			);
		if (row.from === null) return name;
		const source = origins?.get(row.from);
		return (
			<>
				{name}{" "}
				<span className={styles.origin} data-things-from={row.from}>
					({source === undefined ? t("fromAbove") : t("fromNamed", source)})
				</span>
			</>
		);
	};
	const baseDescription = (row: ManagedRow): string | undefined => {
		if (hub === undefined) return undefined;
		if (row.kind === ContextToolsKind.name) return t("contextToolsLine");
		if (row.kind === ModelToolsKind.name) return t("modelToolsLine");
		return undefined;
	};
	const formatSource = (source: PluginSource | undefined, name: string, group?: KindGroup): string | undefined =>
		formatPluginSource(source, name, t, group);
	const pluginLine = (row: ManagedRow, name: string, group?: KindGroup): string | undefined =>
		formatSource(hub?.source(row), name, group);
	const description = (row: ManagedRow, name: string, group?: KindGroup): string | undefined => {
		const parts = [baseDescription(row), pluginLine(row, name, group)].filter(
			(part): part is string => part !== undefined,
		);
		return parts.length === 0 ? undefined : parts.join(" · ");
	};
	// A search reaches each matching row directly, even inside a closed group. Clearing it restores the folds.
	// In the hub, partition rows by their declared/classified topic FIRST, then fold by interface within each topic
	// so two kinds sharing an interface with different declared topics never get collapsed into the wrong topic.
	const words = wordsOf(hub?.query ?? "");
	const filtering = words.length > 0 || hub?.pluginFilter !== undefined;
	const toOrdered = (groups: readonly { readonly group: KindGroup; readonly rows: readonly ManagedRow[] }[]) => {
		const mapped = groups.map(({ group, rows: groupThings }) => {
			const only = groupThings.length === 1 ? groupThings[0] : undefined;
			const name = only === undefined ? group.title : names.thing(only.kind, only.name);
			return { group, rows: groupThings, name };
		});
		if (order === "name") mapped.sort((a, b) => a.name.localeCompare(b.name));
		return mapped;
	};
	const matchesRow = (row: ManagedRow, extraTerms?: readonly string[]): boolean => {
		if (hub === undefined || !filtering) return true;
		if (hub.pluginFilter !== undefined) {
			return hub.kinds[row.kind]?.plugin === hub.pluginFilter;
		}
		const group = grouping.groupOf(row.kind);
		const source = hub.source(row);
		const terms = [
			names.thing(row.kind, row.name),
			names.kind(row.kind),
			group.title,
			t(TOPIC_MESSAGE[hub.topic(row)]),
			source?.title,
			source === undefined ? undefined : t(ORIGIN_WORD[source.origin]),
			baseDescription(row),
			group.key === AgentTools.name ? t("agentToolsLine") : undefined,
			...(extraTerms ?? []),
		];
		// A term may be inside an unbroken run of text, e.g. 图像 in 生成图像.
		const text = foldName(terms.join(" "));
		return words.every((word) => text.includes(word));
	};
	const flatOrdered = hub === undefined ? toOrdered(groupRows(rows, kindOfRow, grouping)) : undefined;
	const sections =
		hub === undefined
			? undefined
			: new Map(
					SETTINGS_TOPICS.map((topic) => {
						const topicRows = rows.filter((row) => hub.topic(row) === topic && matchesRow(row));
						const groupedTopic = filtering
							? topicRows.map((row) => ({
									group: grouping.groupOf(row.kind),
									rows: [row] as readonly ManagedRow[],
								}))
							: groupRows(topicRows, kindOfRow, grouping);
						return [topic, toOrdered(groupedTopic)] as const;
					}),
				);
	const allOrdered = flatOrdered ?? [...(sections?.values() ?? [])].flat();
	const shared = sharedNames(allOrdered.map(({ name }) => name));
	const kindAside = (row: ManagedRow, name: string, group?: KindGroup): string | undefined => {
		const kind = names.kind(row.kind);
		const showKind = group === undefined ? shared.has(name.toLocaleLowerCase()) : group.kind === "interface";
		return showKind && kind !== name ? kind : undefined;
	};
	const resetControl = (row: ManagedRow, name: string): ReactNode => {
		if (hub?.onReset === undefined || !isLocalOverride(row) || row.fixed || row.kept !== null || !row.places)
			return undefined;
		return (
			<Button
				aria-label={t("resetNamed", name)}
				className={styles.quiet}
				data-things-reset={row.thing}
				density="compact"
				disabled={hub.resetPending}
				hierarchy="tertiary"
				onClick={() => hub.onReset?.(row)}
			>
				{t("reset")}
			</Button>
		);
	};
	const renderGroup = ({ group, rows: things, name }: (typeof allOrdered)[number], topic?: SettingsTopic) => {
		const foldKey = topic === undefined ? group.key : `${topic}:${group.key}`;
		return (
			<GroupRows
				aside={kindAside}
				description={description}
				group={group}
				groupLine={hub !== undefined && group.key === AgentTools.name ? t("agentToolsLine") : undefined}
				key={!filtering ? foldKey : things[0]!.thing}
				label={label}
				more={more}
				name={name}
				onOpen={open}
				onToggle={() => toggle(foldKey)}
				open={unfolded.has(foldKey)}
				resetControl={resetControl}
				rows={things}
			/>
		);
	};
	if (hub === undefined || sections === undefined) {
		return (
			<>
				{(flatOrdered ?? []).map((entry) => renderGroup(entry))}
				{selected === undefined ? null : (
					<ThingRowSheet
						destination={tap === "open" ? "view" : "settings"}
						from={selected.from === null ? place : (origins?.get(selected.from) ?? "")}
						locked={locked}
						onClose={() => setChosen(undefined)}
						row={selected}
						workspace={workspace}
					/>
				)}
			</>
		);
	}
	const matchesTerms = (terms: readonly string[]): boolean => {
		if (!filtering) return true;
		const text = foldName(terms.join(" "));
		return words.every((word) => text.includes(word));
	};
	const showPiAdmin = hub.pi && hub.owner;
	const piSettingsByTopic = showPiAdmin
		? Map.groupBy(
				hub.piSettings.filter((entry) => {
					if (hub.pluginFilter !== undefined) {
						return pluginOfName(entry.part as KindName) === hub.pluginFilter;
					}
					const topic = topicOfPiSetting(entry);
					const source = hub.piSettingSource(entry);
					const terms = [
						t(TOPIC_MESSAGE[topic]),
						entry.label === undefined ? undefined : messageText(entry.label),
						...(entry.keywords?.map((keyword) => messageText(keyword)) ?? []),
						source?.title,
						source === undefined ? undefined : t(ORIGIN_WORD[source.origin]),
						entry.part,
						entry.part.replaceAll(/[._-]/g, " "),
					].filter((term): term is string => term !== undefined);
					return matchesTerms(terms);
				}),
				(entry) => topicOfPiSetting(entry),
			)
		: undefined;
	const showHiddenInline = filtering || hub.activeTopic !== "all";
	const hiddenByTopic = showHiddenInline
		? Map.groupBy(
				hub.hiddenRows.filter((row) =>
					matchesRow(row, [t(hub.session ? "disabledHereSession" : "disabledHere"), t("showHere")]),
				),
				(row) => hub.topic(row),
			)
		: undefined;
	const generalControlsMatches =
		hub.generalControls !== null &&
		(hub.pluginFilter !== undefined
			? hub.pluginFilter === "pi.things"
			: matchesTerms([
					t(TOPIC_MESSAGE.general),
					t("manage"),
					t("opensWith"),
					t("moveOpen"),
					t("archive"),
					t("deleteOpen"),
					t("showsThings"),
					t("topFixed"),
				]));
	const accountRowsMatches =
		hub.pi &&
		hub.personName !== undefined &&
		(hub.pluginFilter !== undefined
			? hub.pluginFilter === "pi.things"
			: matchesTerms([
					t(TOPIC_MESSAGE.accountsAndSecrets),
					t("you"),
					t("profile"),
					t("preferences"),
					hub.personName,
				]));
	const ownerDirectoryMatches =
		showPiAdmin &&
		(hub.pluginFilter !== undefined
			? hub.pluginFilter === "pi.things"
			: matchesTerms([t(TOPIC_MESSAGE.accountsAndSecrets), t("allPeople"), t("allGroups"), t("allLinks")]));
	const topicsToShow = hub.activeTopic === "all" ? SETTINGS_TOPICS : ([hub.activeTopic] as const);
	const anyMatch = topicsToShow.some((topic) => {
		const entries = sections.get(topic);
		const extraRows = piSettingsByTopic?.get(topic);
		const hiddenMatches = hiddenByTopic?.get(topic);
		const generalBasics = generalControlsMatches && topic === "general";
		const accountRows = accountRowsMatches && topic === "accountsAndSecrets";
		const ownerDirectory = ownerDirectoryMatches && topic === "accountsAndSecrets";
		return (
			(entries !== undefined && entries.length > 0) ||
			(extraRows !== undefined && extraRows.length > 0) ||
			(hiddenMatches !== undefined && hiddenMatches.length > 0) ||
			generalBasics ||
			accountRows ||
			ownerDirectory
		);
	});
	return (
		<>
			{filtering && !anyMatch ? (
				hub.loading ? (
					<RowNote data={{ "data-things-settings-loading": "" }}>{t("loadingSettings")}</RowNote>
				) : (
					<RowNote>{t("noSettingsFound")}</RowNote>
				)
			) : null}
			{topicsToShow.map((topic) => {
				const entries = sections.get(topic);
				const extraRows = piSettingsByTopic?.get(topic);
				const hiddenMatches = hiddenByTopic?.get(topic);
				const generalBasics = generalControlsMatches && topic === "general";
				const accountRows = accountRowsMatches && topic === "accountsAndSecrets";
				const ownerDirectory = ownerDirectoryMatches && topic === "accountsAndSecrets";
				const hasItems =
					(entries !== undefined && entries.length > 0) ||
					(extraRows !== undefined && extraRows.length > 0) ||
					(hiddenMatches !== undefined && hiddenMatches.length > 0) ||
					generalBasics ||
					accountRows ||
					ownerDirectory;
				if (!hasItems) {
					if (hub.activeTopic === topic && !filtering) {
						return (
							<section data-things-topic={topic} key={topic}>
								<RowHeading>{t(TOPIC_MESSAGE[topic])}</RowHeading>
								{hub.rowsLoading ? (
									<RowNote data={{ "data-things-settings-loading": "" }}>{t("loadingSettings")}</RowNote>
								) : (
									<RowNote data={{ "data-things-topic-empty": topic }}>{t("topicEmpty")}</RowNote>
								)}
							</section>
						);
					}
					return null;
				}
				return (
					<section data-things-topic={topic} key={topic}>
						<RowHeading>{t(TOPIC_MESSAGE[topic])}</RowHeading>
						{accountRows ? <AccountRows /> : null}
						{entries === undefined || entries.length === 0 ? null : (
							<RowList>{entries.map((entry) => renderGroup(entry, topic))}</RowList>
						)}
						{hiddenMatches === undefined || hiddenMatches.length === 0 ? null : (
							<RowList data={{ "data-things-hidden-matches": topic }}>
								{[...hiddenMatches].sort(compareNames).map((row) => {
									const name = names.thing(row.kind, row.name);
									const from = row.from === null ? undefined : origins?.get(row.from);
									const source = from === undefined ? t("fromAbove") : t("fromNamed", from);
									const disabledWord = t(hub.session ? "disabledHereSession" : "disabledHere");
									const hiddenDescription = [source, disabledWord, pluginLine(row, name)]
										.filter((part): part is string => part !== undefined)
										.join(" · ");
									return (
										<ValueRow
											control={
												hub.onShowHidden === undefined || !row.places ? undefined : (
													<Button
														aria-label={t("showHereNamed", name, source)}
														className={styles.quiet}
														data-things-show={row.thing}
														density="compact"
														disabled={hub.showHiddenPending}
														hierarchy="tertiary"
														onClick={() => hub.onShowHidden?.(row)}
													>
														{t("showHere")}
													</Button>
												)
											}
											data={{ "data-things-hidden-match": row.thing }}
											description={hiddenDescription}
											Icon={icon(row.kind)}
											key={row.thing}
											label={name}
										/>
									);
								})}
							</RowList>
						)}
						{extraRows === undefined || extraRows.length === 0 ? null : (
							<div data-things-pi-settings="">
								{extraRows.map((entry) => {
									const Row = entry.component;
									const rowLabel = entry.label === undefined ? "" : messageText(entry.label);
									const sourceText = formatSource(hub.piSettingSource(entry), rowLabel);
									return (
										<div data-things-pi-setting={entry.part} key={entry.part}>
											<RowList>
												<Row />
											</RowList>
											{sourceText === undefined ? null : (
												<RowNote data={{ "data-things-pi-setting-source": entry.part }}>
													{sourceText}
												</RowNote>
											)}
										</div>
									);
								})}
							</div>
						)}
						{ownerDirectory ? (
							<RowList data={{ "data-things-this-pi": "" }}>
								<AllPeopleRow />
								<AllGroupsRow pi={workspace} />
								<AllLinksRow pi={workspace} />
							</RowList>
						) : null}
						{generalBasics ? hub.generalControls : null}
					</section>
				);
			})}
			{selected === undefined ? null : (
				<ThingRowSheet
					destination={tap === "open" ? "view" : "settings"}
					from={selected.from === null ? place : (origins?.get(selected.from) ?? "")}
					locked={locked}
					onClose={() => setChosen(undefined)}
					row={selected}
					workspace={workspace}
				/>
			)}
		</>
	);
});

/** The names, lower-cased, that more than one of `names` has (ignoring case). */
function sharedNames(names: readonly string[]): ReadonlySet<string> {
	const seen = new Set<string>();
	const shared = new Set<string>();
	for (const name of names) {
		const key = name.toLocaleLowerCase();
		if (seen.has(key)) shared.add(key);
		else seen.add(key);
	}
	return shared;
}

/** No rows. */
const NO_ROWS: readonly ManagedRow[] = [];

/** No group folded open. */
const NONE_UNFOLDED: ReadonlySet<string> = new Set();

/** A name with its origin when inherited. */
type RowLabel = (name: string, row: ManagedRow) => ReactNode;

/** A thing's row's ⋯, if it has one. */
type RowMore = (row: ManagedRow, name: string) => RowAct | undefined;

/** A group's rows: its one thing's row, else a fold row opening its items below it in place. */
function GroupRows({
	group,
	groupLine,
	description,
	name,
	rows,
	label,
	more,
	aside,
	resetControl,
	onOpen,
	open,
	onToggle,
}: {
	readonly group: KindGroup;
	readonly aside: (row: ManagedRow, name: string, group?: KindGroup) => string | undefined;
	readonly description: (row: ManagedRow, name: string, group?: KindGroup) => string | undefined;
	readonly resetControl: (row: ManagedRow, name: string) => ReactNode;
	readonly groupLine: string | undefined;
	readonly label: RowLabel;
	readonly rows: readonly ManagedRow[];
	readonly more: RowMore;
	readonly onOpen: (row: ManagedRow) => void;
	readonly open: boolean;
	readonly onToggle: () => void;
	readonly name: string;
}) {
	const names = useNames();
	const [only] = rows;
	if (rows.length === 1 && only !== undefined)
		return (
			<ThingRow
				aside={aside(only, name)}
				description={description(only, name) ?? groupLine}
				data={{ "data-things-row": only.thing }}
				label={label}
				more={more}
				name={name}
				onOpen={onOpen}
				resetControl={resetControl(only, name)}
				row={only}
			/>
		);
	return (
		<>
			<FoldRow
				count={rows.length}
				description={groupLine}
				data={
					group.kind === "interface"
						? { "data-things-interface-group": group.key }
						: { "data-things-kind-group": group.key }
				}
				Icon={group.icon}
				label={name}
				onToggle={onToggle}
				open={open}
			/>
			{open
				? [...rows].sort(compareNames).map((row) => {
						const rowName = names.thing(row.kind, row.name);
						return (
							<ThingRow
								aside={aside(row, rowName, group)}
								description={description(row, rowName, group)}
								data={{ "data-things-kind-item": row.thing }}
								depth={1}
								key={row.thing}
								label={label}
								more={more}
								name={rowName}
								onOpen={onOpen}
								resetControl={resetControl(row, rowName)}
								row={row}
							/>
						);
					})
				: null}
		</>
	);
}

/** A thing's row: its kind's icon, its name (with origin/overridden status), subtle plugin source, Reset, and ›/⋯. */
function ThingRow({
	row,
	name,
	label,
	more,
	onOpen,
	aside,
	resetControl,
	description,
	depth,
	data,
}: {
	readonly row: ManagedRow;
	readonly name: string;
	readonly label: RowLabel;
	readonly more: RowMore;
	readonly onOpen: (row: ManagedRow) => void;
	readonly aside?: string;
	readonly resetControl?: ReactNode;
	readonly description?: string;
	readonly depth?: number;
	readonly data: RowData;
}) {
	const icon = useKindIcon();
	const rowMore = more(row, name);
	return (
		<ChoiceRow
			aside={resetControl}
			data={data}
			depth={depth}
			description={description}
			end={
				<>
					{aside}
					{rowMore === undefined ? <ChevronRightIcon /> : null}
				</>
			}
			Icon={icon(row.kind)}
			more={rowMore}
			name={label(name, row)}
			onChoose={() => onOpen(row)}
		/>
	);
}

/** A management row's kind. */
function kindOfRow(row: ManagedRow): KindName {
	return row.kind;
}

/**
 * Turned off for this project/session, folded: each item hidden from above, with 1-click Reset for a Hide holder.
 */
const HiddenHere = memo(function HiddenHere({
	workspace,
	kinds,
	origins,
	rows,
	session,
}: {
	readonly workspace: WorkspaceId;
	readonly kinds: Readonly<Record<string, KindView>>;
	readonly rows: readonly ManagedRow[];
	readonly origins: ReadonlyMap<WorkspaceId, string> | undefined;
	readonly session: boolean;
}) {
	const { t } = useMessages(page);
	const names = useNames();
	const icon = useKindIcon();
	const held = useWorkspace(workspace, INFO);
	const ready = held.kind === "ready" ? held.held : undefined;
	const info = ready?.data.info;
	const place = info === undefined ? "" : names.place(info.kind, info.name);
	const hide = ready?.can.hide;
	const action = useAction(ready);
	const [open, setOpen] = useState(false);
	const pluginNames = useMemo(
		() => [...new Set(rows.flatMap(({ kind }) => kinds[kind]?.plugin ?? []))],
		[rows, kinds],
	);
	const plugins = usePluginInfo(pluginNames);
	return (
		<>
			<RowList data={{ "data-things-hidden-here": String(rows.length) }}>
				<ValueRow
					data={{ "data-things-hidden-open": "" }}
					Icon={VisibilityOffIcon}
					label={t(session ? "disabledHereSession" : "disabledHere")}
					value={String(rows.length)}
					onChoose={() => setOpen(true)}
				/>
			</RowList>
			{open ? (
				<RowSheet
					data={{ "data-things-hidden-sheet": "" }}
					Icon={VisibilityOffIcon}
					line={t("hiddenHereLine", place)}
					note={hide === undefined ? undefined : t("showNote")}
					onClose={() => setOpen(false)}
					title={t(session ? "hiddenHereSession" : "hiddenHere", rows.length)}
				>
					{() => (
						<>
							<RowList>
								{[...rows].sort(compareNames).map((row) => {
									const name = names.thing(row.kind, row.name);
									const from = row.from === null ? undefined : origins?.get(row.from);
									const source = from === undefined ? t("fromAbove") : t("fromNamed", from);
									const pluginName = kinds[row.kind]?.plugin;
									const shownPlugin = pluginName === undefined ? undefined : plugins?.get(pluginName);
									const pluginAttribution = formatPluginSource(
										shownPlugin === undefined
											? undefined
											: { title: shownPlugin.title, origin: shownPlugin.info.origin },
										name,
										t,
									);
									const rowDescription = [source, pluginAttribution]
										.filter((part): part is string => part !== undefined)
										.join(" · ");
									return (
										<ValueRow
											control={
												hide === undefined || !row.places ? undefined : (
													<Button
														aria-label={t("showHereNamed", name, source)}
														className={styles.quiet}
														data-things-show={row.thing}
														density="compact"
														disabled={action.pending}
														hierarchy="tertiary"
														onClick={() =>
															action.run((ctx) => hide.hideThing({ thing: row.thing, shown: true }, ctx))
														}
													>
														{t("showHere")}
													</Button>
												)
											}
											Icon={icon(row.kind)}
											key={row.thing}
											label={name}
											description={rowDescription}
										/>
									);
								})}
							</RowList>
							<ErrorLine text={action.error} />
						</>
					)}
				</RowSheet>
			) : null}
		</>
	);
});

/**
 * Inherit settings (Hide, below Pi): whether the settings of the projects above reach here (`parent`: the project above's
 * name, once known); nothing without Hide or at Pi.
 */
function InheritThings({
	workspace,
	parent,
}: {
	readonly workspace: WorkspaceId;
	readonly parent: string | undefined;
}) {
	const { t } = useMessages(page);
	const held = useWorkspace(workspace, INFO);
	const info = held.kind === "ready" ? held.held.data.info : undefined;
	const hide = held.kind === "ready" ? held.held.can.hide : undefined;
	const action = useAction(held.kind === "ready" ? held.held : undefined);
	if (hide === undefined || info?.present !== true || info.parent === null) return null;
	return (
		<>
			<RowList data={{ "data-things-inherit": "" }}>
				<SwitchRow
					checked={info.showsThings}
					data={{ "data-things-shows-things": "" }}
					description={info.showsThings || parent === undefined ? undefined : t("showsThingsLine", parent)}
					disabled={action.pending}
					label={t("showsThings")}
					onChange={(shown) => action.run((ctx) => hide.setShowsThings({ shown }, ctx))}
				/>
			</RowList>
			<ErrorLine text={action.error} />
		</>
	);
}

/**
 * Manage, each row where the face and the host offer it (`offered`): Default view (Rename), Move…, Archive and Delete…
 * (Move on the parent); its heading only over a row; at Pi the one line saying it has none.
 */
function Manage({
	workspace,
	offered,
}: {
	readonly workspace: WorkspaceId;
	readonly offered: WorkspaceFaceShown["manage"];
}) {
	const { t } = useMessages(page);
	const held = useWorkspace(workspace, INFO);
	const ready = held.kind === "ready" ? held.held : undefined;
	const info = ready?.data.info;
	const parentHeld = useWorkspace(info?.parent ?? undefined, NO_READ);
	const rename = ready?.can.rename;
	const move = parentHeld.kind === "ready" ? parentHeld.held.can.move : undefined;
	const action = useAction(ready);
	// Archive is the parent's call (its Move tick): its own action on that object, so a call out keeps the parent held.
	const archiving = useAction(move);
	const links = useLinks();
	const [open, setOpen] = useState<"move" | "delete" | undefined>(undefined);
	const target = { kind: "workspace", workspace } as const;
	const opensWith: OpensWith = info?.opensWith ?? null;
	const choices = useOpensWithChoices(target, opensWith);
	if (info?.present !== true) return null;
	const movable = move !== undefined && info.parent !== null;
	const opens = offered.includes("opensWith") && choices.length > 0;
	// A move changes who gets the workspace: only who may share it moves it (`moveWorkspace`'s check).
	const moves = movable && ready?.can.share !== undefined && offered.includes("move");
	const archives = movable && offered.includes("archive");
	const deletes = movable && offered.includes("delete");
	return (
		<>
			{opens || moves || archives || deletes ? (
				<>
					<RowHeading>{t("manage")}</RowHeading>
					<RowList data={{ "data-things-manage": "" }}>
						{opens ? (
							<OpensWithRow
								choices={choices}
								onChoose={
									rename === undefined
										? undefined
										: (next) => action.overlap((ctx) => rename.setOpensWith({ opensWith: next }, ctx))
								}
								opensWith={opensWith}
								target={target}
							/>
						) : null}
						{moves ? (
							<ActionRow
								data={{ "data-things-move-open": "" }}
								label={t("moveOpen")}
								onChoose={() => setOpen("move")}
								plain
							/>
						) : null}
						{archives && move !== undefined ? (
							<ActionRow
								danger
								data={{ "data-things-archive": "archive" }}
								disabled={archiving.pending}
								Icon={ArchiveIcon}
								label={t("archive")}
								onChoose={() =>
									archiving.run((ctx) => move.archiveWorkspace({ workspace, archived: true }, ctx))
								}
							/>
						) : null}
						{deletes ? (
							<ActionRow
								danger
								data={{ "data-things-delete-place": "" }}
								Icon={DeleteIcon}
								label={t("deleteOpen")}
								onChoose={() => setOpen("delete")}
							/>
						) : null}
					</RowList>
				</>
			) : null}
			{info.parent === null ? (
				<RowNote data={{ "data-things-top-fixed": "" }} Icon={LockIcon}>
					{t("topFixed")}
				</RowNote>
			) : null}
			<ErrorLine text={action.error} />
			<ErrorLine text={archiving.error} />
			{open === "move" && info.parent !== null ? (
				<MoveDialog
					kind={info.kind}
					moving="workspace"
					onClose={() => setOpen(undefined)}
					parent={info.parent}
					workspace={workspace}
				/>
			) : null}
			{open === "delete" && move !== undefined && info.parent !== null ? (
				<ConfirmSheet
					act={t("delete")}
					data={{ "data-things-delete-place-confirm": "" }}
					onClose={() => setOpen(undefined)}
					onConfirm={async (ctx) => {
						const parent = info.parent;
						await move.removeWorkspace({ workspace }, ctx);
						// The place is gone: its Settings show the place above it, unless the question ended under it (Back).
						if (parent !== null && ctx.abortSignal?.aborted !== true)
							links.open({ kind: "workspace", workspace: parent });
					}}
					text={t("deletePlaceText")}
					title={t("deleteTitle", info.name)}
				/>
			) : null}
		</>
	);
}

/** What the face reads of the kinds' data. */
const KINDS = ["kinds"] as const;

/** A hold reading no member. */
const NO_READ = [] as const;
