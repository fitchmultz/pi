// The skills kind's page parts: its make form (`SkillsMake`) and its Settings part (`SkillsSettings`).
// The skills listed under the switches are held as the person: the machine rule decides. One column, desktop and phone
// alike.

import { Stack } from "@earendil-works/elanor-react";
import {
	type MakeProps,
	RowHeading,
	RowList,
	RowNote,
	TextRow,
	type ThingSettingsProps,
	useHeld,
	useHeldEach,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { usePluginInfo } from "@earendil-works/pi-roam/v1/web/kit";
import { memo, useId, useMemo } from "react";
import { SkillsKind, type SkillsSwitches } from "./contract.ts";
import { messages } from "./messages.ts";
import { offered } from "./offered.ts";
import { type ListAt, type ListLine, type PlaceLine, PlaceList } from "./place-location.tsx";
import { isMentionable } from "./skill-mention.ts";
import {
	BundledSkills,
	type FoundSkills,
	type PluginSkillInfo,
	SkillPluginName,
	type SkillSource,
	SkillsList,
} from "./skills-list.ts";
import { type SWITCHES, type SwitchesLook, SwitchesMake, SwitchRows } from "./switches-form.tsx";

/** The skills' texts and data attributes in the shared switch parts. */
const LOOK: SwitchesLook = { prefix: "skills", note: "skillsNote", labels: { user: "user", project: "project" } };

/** The make form (`SwitchesMake`). */
export function SkillsMake(props: MakeProps<SkillsSwitches>) {
	return <SwitchesMake {...props} kind={SkillsKind} look={LOOK} />;
}

/**
 * The Settings part: the note and the switches, turned with Edit where the part isn't read-only, then the skills they
 * give at the place shown; nothing without Read.
 */
export function SkillsSettings({
	workspace,
	thing,
	held,
	readOnly,
}: ThingSettingsProps<typeof SkillsKind, typeof SWITCHES>) {
	const { t } = useMessages(messages);
	const switches = held.data;
	const set = readOnly ? undefined : held.can.edit?.set;
	return (
		<Stack gap="xxSmall">
			<RowNote data={{ "data-skills-note": "" }}>{t("skillsNote")}</RowNote>
			<SwitchRows held={held} look={LOOK} set={set} values={switches} />
			<PlaceList
				kind={SkillsKind}
				Line={Skills}
				list={(at) => <Skills {...at} switches={switches} />}
				thing={thing}
				workspace={workspace}
			/>
		</Stack>
	);
}

/** The plugin skills and, when there's a location in effect, the filesystem skills and skipped files. */
const Skills = memo(function Skills(props: (ListAt & { readonly switches: SkillsSwitches }) | ListLine) {
	const { t } = useMessages(messages);
	const { heading, session } = props;
	const at =
		props.kind === "at" ? { workspace: props.workspace, machine: props.machine, folder: props.folder } : undefined;
	const forNew = useHeld(SkillsList, session === undefined ? at : undefined, NEW_SKILLS);
	const inSession = useHeld(SkillsList, session === undefined ? undefined : at, LOOKED);
	const worker = useHeld(BundledSkills, session === undefined ? undefined : { session }, PLUGIN_SKILLS);
	// Existing sessions read the worker's contributions even when they have no filesystem location.
	const hold = session === undefined ? forNew : inSession;
	const plugins = session === undefined ? forNew : worker;
	const pluginSkills = plugins.kind === "ready" ? plugins.held.data.pluginSkills : undefined;
	const pluginFailed = session !== undefined && (worker.kind === "failed" || worker.kind === "unavailable");
	const pluginPending = plugins.kind === "loading" && (at !== undefined || session !== undefined);
	const empty = pluginFailed || (pluginSkills?.length ?? 0) > 0 ? undefined : pluginPending ? "reading" : "none";
	const looked =
		hold.kind === "ready"
			? hold.held.data.looked
			: ({ kind: hold.kind === "loading" ? "reading" : hold.kind === "unavailable" ? "denied" : "failed" } as const);
	const line = props.kind === "line" ? props.line : looked.kind;
	return (
		<>
			<Line line={line === "found" ? undefined : line === "none" ? empty : line} />
			{props.kind === "at" && looked.kind === "found" ? (
				<FilesystemSkills empty={empty} found={looked} heading={heading} switches={props.switches} />
			) : null}
			{pluginSkills !== undefined && pluginSkills.length > 0 ? <PluginSkillGroups skills={pluginSkills} /> : null}
			{pluginFailed ? <RowNote>{t("skillsPluginsFailed")}</RowNote> : null}
		</>
	);
});

/** Shows the files the switches offer or leave out, independent of the bundled skills. */
const FilesystemSkills = memo(function FilesystemSkills({
	empty,
	found,
	heading,
	switches,
}: {
	readonly empty: "reading" | "none" | undefined;
	readonly found: FoundSkills;
	readonly heading: ListAt["heading"];
	readonly switches: SkillsSwitches;
}) {
	const { t } = useMessages(messages);
	const { offered: kept, taken } = offered(found.skills, switches);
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
								mentionOnly={disableModelInvocation}
								name={name}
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

/** Bundled skills in registry order, grouped by their contributing plugin. */
const PluginSkillGroups = memo(function PluginSkillGroups({ skills }: { readonly skills: readonly PluginSkillInfo[] }) {
	const { t } = useMessages(messages);
	const heading = useId();
	const groups = useMemo(() => [...Map.groupBy(skills, ({ plugin }) => plugin)], [skills]);
	const owners = useHeldEach(
		SkillPluginName,
		groups.map(([plugin]) => ({ plugin })),
		["name"],
	);
	const names = owners.map((owner) => (owner.kind === "ready" ? owner.held.data.name : null));
	const info = usePluginInfo(names.filter((name) => name !== null));
	return (
		<section aria-labelledby={heading}>
			<Stack gap="xxSmall">
				<RowHeading>
					<span id={heading}>{t("skillsPlugins")}</span>
				</RowHeading>
				{info === undefined || owners.some(({ kind }) => kind === "loading") ? (
					<RowNote>{t("skillsReading")}</RowNote>
				) : (
					groups.map(([plugin, rows], at) => {
						const name = names[at];
						const title = name === null || name === undefined ? plugin : (info.get(name)?.title ?? name);
						return (
							<section aria-label={title} key={plugin}>
								<RowNote>{title}</RowNote>
								<RowList>
									{rows.map(({ id, name, description, disableModelInvocation }) => (
										<PluginSkillRow
											description={description}
											key={id}
											mentionOnly={disableModelInvocation}
											name={name}
										/>
									))}
								</RowList>
							</section>
						);
					})
				)}
			</Stack>
		</section>
	);
});

/** A bundled skill's mention, description, and, where applicable, its mention-only indicator. */
const PluginSkillRow = memo(function PluginSkillRow({
	name,
	description,
	mentionOnly,
}: {
	readonly name: string;
	readonly description: string;
	readonly mentionOnly: boolean;
}) {
	const { t } = useMessages(messages);
	const lines = [`@${name}`, description];
	if (mentionOnly) lines.push(t("skillMentionOnly"));
	return (
		<TextRow
			data={{ "data-skills-plugin-skill": name, "data-skills-mention-only": mentionOnly ? "" : undefined }}
			empty=""
			text={lines.join("\n")}
			whole
		/>
	);
});

/**
 * A skill's row, one line each: its mention and source, its description, its file, and for one the agent gets only when mentioned
 * (`mentionOnly`: left out of its list of skills) that it does.
 */
const SkillRow = memo(function SkillRow({
	name,
	description,
	path,
	source,
	mentionOnly,
}: {
	readonly name: string;
	readonly description: string;
	readonly path: string;
	readonly source: SkillSource;
	readonly mentionOnly: boolean;
}) {
	const { t } = useMessages(messages);
	const title = `@${name} · ${t(LOOK.labels[source])}`;
	const lines = mentionOnly ? [title, description, t("skillMentionOnly"), path] : [title, description, path];
	return (
		<TextRow
			data={{ "data-skills-skill": name, "data-skills-mention-only": mentionOnly ? "" : undefined }}
			empty=""
			text={lines.join("\n")}
			whole
		/>
	);
});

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

/** A session's filesystem look; new sessions also use the server's plugin metadata. */
const LOOKED = ["looked"] as const;
const PLUGIN_SKILLS = ["pluginSkills"] as const;
const NEW_SKILLS = [...LOOKED, ...PLUGIN_SKILLS] as const;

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
