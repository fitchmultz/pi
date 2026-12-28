// The skill mention type on the page (target §18, "Mentions on the page"): the composer's `@` source of skills.
// Only in the composer's own place (a chip's place adds none; cmd+K opens none). The list is held as the person: the
// machine rule decides. Skills whose file keeps them out of the agent's prompt are offered too: a person may name one.

import type { FacetSelf } from "@earendil-works/pi-roam/v1";
import { BuildIcon, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { mentionType, type SourceItem, type SourceProps } from "@earendil-works/pi-roam/v1/web/mentions";
import { useMemo } from "react";
import {
	type Listed,
	type ListedProps,
	LocatedSource,
	NothingFound,
	useListed,
	useReportListed,
	useSwitchesInEffect,
} from "./composer-place.tsx";
import { SkillsKind } from "./contract.ts";
import { matchingSkills, offeredSkills, type SkillSuggestion } from "./found-search.ts";
import { messages } from "./messages.ts";
import type { Switches } from "./offered.ts";
import { SkillMention, type SkillSubject } from "./skill-mention.ts";
import { BundledSkills, type FoundSkills, SkillsList } from "./skills-list.ts";

/** Registers the skill mention type's page side: its source. */
export function skillMentionPage(self: FacetSelf): void {
	mentionType(self, SkillMention, {
		title: messages.message("skillsTitle"),
		icon: BuildIcon,
		source: SkillSource,
		describe: () => messages.message("skillMention"),
	});
}

/** The skills matching the query in the composer's own place (see the file's head); elsewhere nothing. */
function SkillSource(props: SourceProps<SkillSubject>) {
	if (!props.base || props.purpose === "open") return <NothingFound query={props.query} report={props.report} />;
	return <LocatedSource {...props} Listed={ListedSkills} />;
}

/** Enabled filesystem skills take precedence over the session worker's contributions, before ranking. */
export function ListedSkills(props: ListedProps<SourceItem<SkillSubject>>) {
	const { scope, at, where } = props;
	const { t } = useMessages(messages);
	const location = { workspace: scope.workspace, machine: at.machine, folder: at.folder };
	const bundled = useHeld(BundledSkills, where.session === undefined ? undefined : { session: where.session }, [
		"skills",
	]);
	const hold = useHeld(SkillsList, location, ["looked"]);
	// Before a session has a worker the same location hold also reads the server facet's contributions.
	const start = useHeld(SkillsList, where.session === undefined ? location : undefined, ["bundled"]);
	const serverHints = start.kind === "ready" ? start.held.data.bundled : undefined;
	const hints = bundled.kind === "ready" ? bundled.held.data.skills : serverHints;
	const bundledLoading = where.session === undefined ? start.kind === "loading" : bundled.kind === "loading";
	const looked = hold.kind === "ready" ? hold.held.data.looked : undefined;
	const switches = useSwitchesInEffect(scope.workspace, SkillsKind);
	const filesystem = useListed(hold, looked, switches, offeredOf, t("skillsFailed"));
	const listed = useMemo((): Listed<SkillSuggestion> => {
		if (bundledLoading) {
			if (filesystem.kind === "failed") {
				return { kind: "partial", entries: [], error: filesystem.error };
			}
			return { kind: "partial", entries: filesystem.kind === "ready" ? filesystem.entries : [] };
		}
		if (hints === undefined || hints.length === 0) {
			return filesystem;
		}
		const plugins = hints.map((hint) => ({ ...hint, source: "plugin" as const }));
		if (filesystem.kind === "waiting") {
			return { kind: "partial", entries: plugins };
		}
		if (filesystem.kind === "failed") {
			return { kind: "ready", entries: plugins, error: filesystem.error };
		}
		const entries = filesystem.kind === "ready" ? filesystem.entries : [];
		const taken = new Set(entries.map(({ name }) => name));
		return { kind: "ready", entries: [...entries, ...plugins.filter(({ name }) => !taken.has(name))] };
	}, [filesystem, hints, bundledLoading]);
	useReportListed(props, listed, matchingSkills);
	return null;
}

/** The skills of a find that `switches` offer. */
const offeredOf = ({ skills }: FoundSkills, switches: Switches) => offeredSkills(skills, switches);
