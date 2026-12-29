// The skills kind's page parts: its make form (`SkillsMake`) and its Settings part (`SkillsSettings`).
// The skills listed under the switches are held as the person: the machine rule decides. One column, desktop and phone
// alike. Each active skill also exposes a per-skill prompt visibility override (`Default` / `Auto` / `Mention only`).

import { SegmentedControl, Stack } from "@earendil-works/elanor-react";
import type { Context, InputOf, ThingId } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	type MakeProps,
	RowHeading,
	RowList,
	RowNote,
	TextRow,
	type ThingSettingsProps,
	useAction,
	useHeld,
	useMessages,
	useOverriddenStart,
} from "@earendil-works/pi-roam/v1/web";
import { ManageSetting } from "@earendil-works/pi-roam/v1/web/harness";
import { usePluginWords } from "@earendil-works/pi-roam/v1/web/kit";
import { memo, useId, useLayoutEffect, useMemo, useRef } from "react";
import {
	type SkillExposure,
	type SkillExposureMap,
	type SkillsId,
	SkillsKind,
	type SkillsSwitches,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { offered } from "./offered.ts";
import { type ListAt, type ListLine, type PlaceLine, PlaceList } from "./place-location.tsx";
import { EMPTY_EXPOSURE, isSkillModelVisible } from "./skill-exposure.ts";
import { isMentionable } from "./skill-mention.ts";
import styles from "./skills-form.module.css";
import {
	BundledSkills,
	type FoundSkills,
	InstalledPluginSkills,
	type PluginSkillInfo,
	type PluginTitle,
	type Skill,
	type SkillSource,
	SkillsList,
} from "./skills-list.ts";
import { SWITCHES, type SwitchesLook, SwitchesMake, SwitchRows } from "./switches-form.tsx";

/** The skills' texts and data attributes in the shared switch parts. */
const LOOK: SwitchesLook = { prefix: "skills", note: "skillsNote", labels: { user: "user", project: "project" } };

/** What a hold of `SkillsKind` reads for Settings: the filesystem switches and per-skill exposure overrides. */
export const SKILLS_READ = [...SWITCHES, "exposure"] as const;

/** Exposure-only read used when inheriting overrides in `SkillsMake`. */
const EXPOSURE_ONLY = ["exposure"] as const;

/** Saves one skill's exposure override (`null` clears it back to default). */
type SaveExposure = (name: string, next: SkillExposure | null, context: Context) => Promise<unknown>;

/** The make form (`SwitchesMake`), also carrying over any non-empty `exposure` overrides from an overridden thing. */
export function SkillsMake(props: MakeProps<InputOf<typeof SkillsKind>>) {
	const { overrides } = props;
	return overrides === undefined ? (
		<SwitchesMake {...props} kind={SkillsKind} look={LOOK} />
	) : (
		<SkillsMakeOverriding {...props} overrides={overrides} />
	);
}

/** `SkillsMake` when overriding an existing `SkillsKind` thing: inherits its non-empty `exposure` overrides. */
function SkillsMakeOverriding(props: MakeProps<InputOf<typeof SkillsKind>> & { readonly overrides: ThingId }) {
	const { overrides, prefill } = props;
	const { start: inherited } = useOverriddenStart(
		SkillsKind,
		props.workspace,
		overrides,
		EXPOSURE_ONLY,
		({ exposure }) => exposure,
		EMPTY_EXPOSURE,
	);
	const mergedPrefill = useMemo(() => {
		if (inherited === undefined || Object.keys(inherited).length === 0) return prefill;
		return { ...prefill, exposure: prefill?.exposure ?? inherited };
	}, [inherited, prefill]);
	if (inherited === undefined) return null;
	return <SwitchesMake {...props} kind={SkillsKind} look={LOOK} prefill={mergedPrefill} />;
}

/**
 * The Settings part: the note and the switches, turned with Edit where the part isn't read-only, then the skills they
 * give at the place shown with per-skill exposure controls; nothing without Read.
 */
export function SkillsSettings({
	workspace,
	thing,
	held,
	readOnly,
}: ThingSettingsProps<typeof SkillsKind, typeof SKILLS_READ>) {
	const { t } = useMessages(messages);
	const { user, project, exposure } = held.data;
	const switches = useMemo<SkillsSwitches>(() => ({ user, project }), [user, project]);
	const set = readOnly ? undefined : held.can.edit?.set;
	const setExposure = readOnly ? undefined : held.can.edit?.setExposure;
	const setExposureRef = useRef(setExposure);
	useLayoutEffect(() => {
		setExposureRef.current = setExposure;
	});
	const canEditExposure = setExposure !== undefined;
	const onExposure = useMemo<SaveExposure | undefined>(
		() =>
			canEditExposure
				? (name, next, ctx) => setExposureRef.current?.({ changes: { [name]: next } }, ctx) ?? Promise.resolve(null)
				: undefined,
		[canEditExposure],
	);
	return (
		<Stack gap="xxSmall">
			<RowNote data={{ "data-skills-note": "" }}>{t("skillsNote")}</RowNote>
			<SwitchRows held={held} look={LOOK} set={set} values={switches} />
			<ManageSetting held={held} readOnly={readOnly} />
			<PlaceList
				kind={SkillsKind}
				Line={Skills}
				list={(at) => <Skills {...at} exposure={exposure} onExposure={onExposure} switches={switches} />}
				thing={thing}
				workspace={workspace}
			/>
		</Stack>
	);
}

/** The plugin skills and, when there's a location in effect, the filesystem skills and skipped files. */
const Skills = memo(function Skills(
	props:
		| (ListAt & {
				readonly switches: SkillsSwitches;
				readonly exposure: SkillExposureMap;
				readonly onExposure: SaveExposure | undefined;
		  })
		| ListLine,
) {
	const { t } = useMessages(messages);
	const { heading, session, thing, workspace } = props;
	const installed = useHeld(
		InstalledPluginSkills,
		session === undefined ? { workspace, thing } : undefined,
		PLUGIN_SKILLS,
	);
	const worker = useHeld(BundledSkills, session === undefined ? undefined : { session }, PLUGIN_SKILLS);
	const installedTitles = useHeld(
		InstalledPluginSkills,
		session === undefined ? undefined : { workspace, thing },
		WORKER_TITLES,
	);
	const workerTitles = installedTitles.kind === "ready" ? installedTitles.held.data.workerTitles : NO_WORKER_TITLES;
	const plugins = session === undefined ? installed : worker;
	const pluginSkills = plugins.kind === "ready" ? plugins.held.data.pluginSkills : undefined;
	const hasPlugins = pluginSkills !== undefined && pluginSkills.length > 0;
	// For a nearer thing, check its files for name conflicts without drawing them under this thing.
	const nearer = props.kind === "line" && props.line === "other" && hasPlugins ? props : undefined;
	const effective = useHeld(
		SkillsKind.contract,
		nearer === undefined ? undefined : { workspace, thing: nearer.effectiveThing as SkillsId },
		SKILLS_READ,
	);
	const at = props.kind === "at" ? props : nearer?.at;
	const switches = props.kind === "at" ? props.switches : effective.kind === "ready" ? effective.held.data : undefined;
	const exposure =
		props.kind === "at" ? props.exposure : effective.kind === "ready" ? effective.held.data.exposure : EMPTY_EXPOSURE;
	const onExposure = props.kind === "at" ? props.onExposure : undefined;
	const hold = useHeld(
		SkillsList,
		at === undefined ? undefined : { workspace: at.workspace, machine: at.machine, folder: at.folder },
		LOOKED,
	);
	const pluginFailed = plugins.kind === "failed" || plugins.kind === "unavailable";
	const empty = pluginFailed || hasPlugins ? undefined : plugins.kind === "loading" ? "reading" : "none";
	const looked =
		hold.kind === "ready"
			? hold.held.data.looked
			: ({ kind: hold.kind === "loading" ? "reading" : hold.kind === "unavailable" ? "denied" : "failed" } as const);
	const line = props.kind === "line" ? props.line : looked.kind;
	const found = looked.kind === "found" ? looked : undefined;
	const files = useMemo(
		() => (found !== undefined && switches !== undefined ? offered(found.skills, switches) : undefined),
		[found, switches],
	);
	// An expansion needs a machine, and a place-scoped look can miss home and parent project skills.
	const filesystemKnown =
		line !== "nowhere" &&
		((hold.kind === "ready" && hold.held.data.within === "machine" && files !== undefined) ||
			line === "none" ||
			(switches !== undefined && !switches.user && !switches.project));
	return (
		<>
			<Line line={line === "found" ? undefined : line === "none" ? empty : line} />
			{props.kind === "at" && files !== undefined && found !== undefined && switches !== undefined ? (
				<FilesystemSkills
					empty={empty}
					exposure={exposure}
					files={files}
					found={found}
					heading={heading}
					onExposure={onExposure}
					switches={switches}
				/>
			) : null}
			{hasPlugins ? (
				<PluginSkillGroups
					exposure={exposure}
					filesystem={files?.offered}
					filesystemKnown={filesystemKnown}
					onExposure={onExposure}
					skills={pluginSkills}
					workerTitles={session === undefined ? undefined : workerTitles}
				/>
			) : null}
			{pluginFailed ? <RowNote>{t("skillsPluginsFailed")}</RowNote> : null}
		</>
	);
});

/** Shows the files the switches offer or leave out, independent of the bundled skills. */
const FilesystemSkills = memo(function FilesystemSkills({
	empty,
	exposure,
	files,
	found,
	heading,
	onExposure,
	switches,
}: {
	readonly empty: "reading" | "none" | undefined;
	readonly exposure: SkillExposureMap;
	readonly files: ReturnType<typeof offered<Skill>>;
	readonly found: FoundSkills;
	readonly heading: ListAt["heading"];
	readonly onExposure: SaveExposure | undefined;
	readonly switches: SkillsSwitches;
}) {
	const { t } = useMessages(messages);
	const { offered: kept, taken } = files;
	// A name a mention can't take is no skill a person can name: left out, saying why.
	const skills = kept.filter(({ name }) => isMentionable(name));
	const skipped = [
		...kept
			.filter(({ name }) => !isMentionable(name))
			.map(({ path, source }) => ({ path, source, why: t("skillNameUnusable") })),
		...found.skipped
			.filter((file) => switches[file.source])
			.map(({ path, source }) => ({ path, source, why: t("noDescription") })),
		...taken.map(({ path, source, by }) => ({ path, source, why: t("nameTaken", by) })),
	];
	return (
		<>
			{skills.length === 0 ? (
				<Line line={empty} />
			) : (
				<>
					<RowHeading>
						<span data-skills-heading="">{t(HEADINGS[heading])}</span>
					</RowHeading>
					<RowList>
						{skills.map(({ name, description, path, source, disableModelInvocation }) => (
							<SkillRow
								description={description}
								key={path}
								mentionOnly={!isSkillModelVisible({ name, disableModelInvocation }, exposure)}
								name={name}
								onExposure={onExposure}
								override={Object.hasOwn(exposure, name) ? exposure[name] : undefined}
								path={path}
								source={source}
							/>
						))}
					</RowList>
				</>
			)}
			{skipped.length === 0 ? null : (
				<>
					<RowHeading>
						<span data-skills-skipped-heading="">{t("skillsSkipped")}</span>
					</RowHeading>
					<RowList>
						{skipped.map(({ path, source, why }) => (
							<SkippedRow key={path} path={path} source={source} why={why} />
						))}
					</RowList>
				</>
			)}
		</>
	);
});

/** Bundled skills in registry order, with a name kept by the filesystem or by its earliest plugin. */
const PluginSkillGroups = memo(function PluginSkillGroups({
	exposure,
	filesystem,
	filesystemKnown,
	onExposure,
	skills,
	workerTitles,
}: {
	readonly exposure: SkillExposureMap;
	readonly filesystem: readonly Skill[] | undefined;
	readonly filesystemKnown: boolean;
	readonly onExposure: SaveExposure | undefined;
	readonly skills: readonly PluginSkillInfo[];
	/** The installed comparison titles for a worker catalog; `undefined` for the installed catalog itself. */
	readonly workerTitles: readonly PluginTitle[] | undefined;
}) {
	const { t } = useMessages(messages);
	const heading = useId();
	const groups = useMemo(() => [...Map.groupBy(skills, ({ plugin }) => plugin)], [skills]);
	const discovery = new Map(workerTitles?.map(({ name, title }) => [name, title] as const));
	const words = usePluginWords();
	const files = new Map(filesystem?.map(({ name, path }) => [name, path] as const));
	const titles = new Map(
		groups.map(([plugin, [first]]) => {
			const manifest = first?.manifest;
			if (manifest === undefined) return [plugin, plugin];
			const { name, title } = manifest;
			if (title === undefined) return [plugin, name];
			// Don't apply the installed plugin's words to a different title loaded by the worker.
			const matches = workerTitles === undefined || discovery.get(name) === title;
			return [plugin, matches ? words({ name, title, description: "" }).title : title];
		}),
	);
	return (
		<section aria-labelledby={heading}>
			<Stack gap="xxSmall">
				<RowHeading>
					<span id={heading}>{t("skillsPlugins")}</span>
				</RowHeading>
				{groups.map(([plugin, rows]) => {
					const title = titles.get(plugin) ?? plugin;
					// A worker that's still running older code may list the same skill ID twice.
					const occurrences = new Map<string, number>();
					return (
						<section aria-label={title} key={plugin}>
							<RowNote>{title}</RowNote>
							<RowList>
								{rows.map(({ id, name, description, disableModelInvocation, takenBy }) => {
									const identity = `${id}:${name}`;
									const occurrence = occurrences.get(identity) ?? 0;
									occurrences.set(identity, occurrence + 1);
									const by =
										files.get(name) ?? (takenBy === undefined ? undefined : (titles.get(takenBy) ?? takenBy));
									const why = !isMentionable(name)
										? t("skillNameUnusable")
										: by === undefined
											? undefined
											: t("nameTaken", by);
									return (
										<PluginSkillRow
											description={description}
											filesystemKnown={filesystemKnown}
											key={`${identity}:${occurrence}`}
											mentionOnly={!isSkillModelVisible({ name, disableModelInvocation }, exposure)}
											name={name}
											onExposure={onExposure}
											override={Object.hasOwn(exposure, name) ? exposure[name] : undefined}
											why={why}
										/>
									);
								})}
							</RowList>
						</section>
					);
				})}
			</Stack>
		</section>
	);
});

/** A bundled skill's description, mention, and exposure control, or why it is not offered by name. */
const PluginSkillRow = memo(function PluginSkillRow({
	filesystemKnown,
	name,
	description,
	mentionOnly,
	override,
	onExposure,
	why,
}: {
	readonly filesystemKnown: boolean;
	readonly name: string;
	readonly description: string;
	readonly mentionOnly: boolean;
	readonly override: SkillExposure | undefined;
	readonly onExposure: SaveExposure | undefined;
	readonly why: string | undefined;
}) {
	const { t } = useMessages(messages);
	const active = why === undefined && filesystemKnown;
	const only = active && mentionOnly;
	const lines = [active ? `@${name}` : name, description];
	if (why !== undefined) lines.push(why);
	else if (only) lines.push(t("skillMentionOnly"));
	if (!active || (onExposure === undefined && override === undefined)) {
		return (
			<TextRow
				data={{ "data-skills-plugin-skill": name, "data-skills-mention-only": only ? "" : undefined }}
				empty=""
				text={lines.join("\n")}
				whole
			/>
		);
	}
	return (
		<EditableSkillItem
			data={{ "data-skills-plugin-skill": name, "data-skills-mention-only": only ? "" : undefined }}
			name={name}
			onExposure={onExposure}
			override={override}
			text={lines.join("\n")}
		/>
	);
});

/**
 * A skill's row, one line each: its mention and source, its description, its file, and for one the agent gets only when mentioned
 * (`mentionOnly`: left out of its list of skills) that it does, beside its exposure control when editable or overridden.
 */
const SkillRow = memo(function SkillRow({
	name,
	description,
	path,
	source,
	mentionOnly,
	override,
	onExposure,
}: {
	readonly name: string;
	readonly description: string;
	readonly path: string;
	readonly source: SkillSource;
	readonly mentionOnly: boolean;
	readonly override: SkillExposure | undefined;
	readonly onExposure: SaveExposure | undefined;
}) {
	const { t } = useMessages(messages);
	const title = `@${name} · ${t(LOOK.labels[source])}`;
	const lines = mentionOnly ? [title, description, t("skillMentionOnly"), path] : [title, description, path];
	if (onExposure === undefined && override === undefined) {
		return (
			<TextRow
				data={{ "data-skills-skill": name, "data-skills-mention-only": mentionOnly ? "" : undefined }}
				empty=""
				text={lines.join("\n")}
				whole
			/>
		);
	}
	return (
		<EditableSkillItem
			data={{ "data-skills-skill": name, "data-skills-mention-only": mentionOnly ? "" : undefined }}
			name={name}
			onExposure={onExposure}
			override={override}
			text={lines.join("\n")}
		/>
	);
});

type ExposureChoice = "default" | SkillExposure;

const EXPOSURE_CHOICES: readonly ExposureChoice[] = ["default", "direct", "manual"];

const EXPOSURE_LABELS = {
	default: "skillExposureDefault",
	direct: "skillExposureAuto",
	manual: "skillExposureManual",
} as const;

/** A skill list item with its text and a compact `Default` / `Auto` / `Mention only` segmented control. */
function EditableSkillItem({
	data,
	name,
	override,
	onExposure,
	text,
}: {
	readonly data: Record<`data-${string}`, string | undefined>;
	readonly name: string;
	readonly override: SkillExposure | undefined;
	readonly onExposure: SaveExposure | undefined;
	readonly text: string;
}) {
	const { t } = useMessages(messages);
	const action = useAction();
	const choice: ExposureChoice = override ?? "default";
	return (
		<li className={styles.skillItem}>
			<div className={styles.skillRow}>
				<div {...data} className={styles.skillInfo}>
					{text}
				</div>
				<div className={styles.skillExposure}>
					<SegmentedControl.Root<ExposureChoice>
						aria-label={t("skillExposureFor", name)}
						data-skills-exposure={name}
						density="compact"
						disabled={action.pending || onExposure === undefined}
						onValueChange={([next]) => {
							if (next === undefined || next === choice || onExposure === undefined) return;
							void action.run((ctx) => onExposure(name, next === "default" ? null : next, ctx));
						}}
						value={[choice]}
					>
						{EXPOSURE_CHOICES.map((each) => (
							<SegmentedControl.Item data-skills-exposure-option={each} key={each} value={each}>
								{t(EXPOSURE_LABELS[each])}
							</SegmentedControl.Item>
						))}
					</SegmentedControl.Root>
				</div>
			</div>
			{action.error === undefined ? null : <ErrorLine text={action.error} />}
		</li>
	);
}

/** A skill file left out: its source, path and reason. */
const SkippedRow = memo(function SkippedRow({
	path,
	source,
	why,
}: {
	readonly path: string;
	readonly source: SkillSource;
	readonly why: string;
}) {
	const { t } = useMessages(messages);
	return (
		<TextRow
			data={{ "data-skills-skipped": path }}
			empty=""
			text={`${t(LOOK.labels[source])} · ${path}\n${why}`}
			whole
		/>
	);
});

/** The files found at a location and their coverage, and (held independently) the plugin catalog. */
const LOOKED = ["looked", "within"] as const;
const PLUGIN_SKILLS = ["pluginSkills"] as const;
const WORKER_TITLES = ["workerTitles"] as const;
const NO_WORKER_TITLES: readonly PluginTitle[] = [];

/** Each heading's text. */
const HEADINGS = { session: "skillsSession", new: "skillsNew" } as const;

/** Each one-line state's text. */
const LINES = {
	reading: "skillsReading",
	failed: "skillsFailed",
	other: "skillsOther",
	none: "skillsNone",
	denied: "skillsDenied",
	nowhere: "skillsNowhere",
} as const;

/** One line under the switches instead of the skills. */
function Line({ line }: { readonly line: PlaceLine | undefined }) {
	const { t } = useMessages(messages);
	return line === undefined ? null : <RowNote data={{ "data-skills-state": line }}>{t(LINES[line])}</RowNote>;
}
