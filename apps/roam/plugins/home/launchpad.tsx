// Actionable Launchpad for returning Home (`first-run.tsx` in `returning` mode): a primary New session CTA plus
// Recent sessions and Projects quick-jump links alongside the app tiles and Models panel.

import { Button, ButtonLink } from "@earendil-works/elanor-react";
import { compareNames, NO_TIME, PI_WORKSPACE, RolePlaces, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	AddIcon,
	ChatBubbleIcon,
	ChevronRightIcon,
	ErrorLine,
	FolderIcon,
	RowSheet,
	SettingsIcon,
	useComponent,
	useErrorText,
	useHeld,
	useLinks,
	useMessages,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { StartComposer } from "@earendil-works/pi-roam/v1/web/coding";
import { type ReactElement, useMemo, useState } from "react";
import styles from "./launchpad.module.css";
import { messages } from "./messages.ts";
import rows from "./value-rows.module.css";

const MAX_RECENT = 5;

const SESSION_PLACES = {
	under: PI_WORKSPACE,
	kind: SessionWorkspace.name,
	containers: false,
	makes: "",
	activity: true,
} as const;

const LIST = ["list"] as const;
const CHILDREN = ["children"] as const;

/** Returning Home Launchpad: primary New session CTA, quick Settings link, Recent sessions, and Projects. */
export function Launchpad({
	pi,
	onOpenCoding,
}: {
	readonly pi: WorkspaceId;
	readonly onOpenCoding: () => void;
}): ReactElement {
	const { t } = useMessages(messages);
	const errorText = useErrorText();
	const links = useLinks();
	const composer = useComponent(StartComposer);
	const [starting, setStarting] = useState(false);

	const sessionsHold = useHeld(RolePlaces, SESSION_PLACES, LIST);
	const piHold = useWorkspace(pi, CHILDREN);

	const sessionRows = sessionsHold.kind === "ready" ? sessionsHold.held.data.list.rows : undefined;
	const recentSessions = useMemo(() => {
		if (sessionRows === undefined) {
			return [];
		}
		return [...sessionRows]
			.filter((row) => row.name !== "")
			.sort((a, b) => (b.activity?.touchedAt ?? NO_TIME) - (a.activity?.touchedAt ?? NO_TIME))
			.slice(0, MAX_RECENT);
	}, [sessionRows]);

	const childRows = piHold.kind === "ready" ? piHold.held.data.children.rows : undefined;
	const projects = useMemo(() => {
		const candidates = new Map<
			WorkspaceId,
			{ readonly workspace: WorkspaceId; readonly name: string; readonly touchedAt: number; readonly depth: number }
		>();
		if (childRows !== undefined) {
			for (const row of childRows) {
				if (row.kind === SessionWorkspace.name || row.presence.kind !== "present" || row.name === "") {
					continue;
				}
				candidates.set(row.workspace, { workspace: row.workspace, name: row.name, touchedAt: -1, depth: 1 });
			}
		}
		if (sessionRows !== undefined) {
			for (const session of sessionRows) {
				const touchedAt = session.activity?.touchedAt ?? NO_TIME;
				// Walk project steps between Pi (index 0) and the session itself (last index), so nested projects
				// with recent session activity are included alongside top-level projects.
				const steps = session.path.slice(1, -1);
				for (const [index, step] of steps.entries()) {
					if (step.name === "") {
						continue;
					}
					const depth = index + 1;
					const existing = candidates.get(step.workspace);
					if (existing === undefined || touchedAt > existing.touchedAt) {
						candidates.set(step.workspace, {
							workspace: step.workspace,
							name: step.name,
							touchedAt,
							depth,
						});
					}
				}
			}
		}
		return [...candidates.values()]
			.sort((a, b) => {
				const byActivity = b.touchedAt - a.touchedAt;
				if (byActivity !== 0) {
					return byActivity;
				}
				// When two projects share the same session timestamp (e.g. a nested project and its parent), prefer the
				// more specific nested project first.
				const byDepth = b.depth - a.depth;
				return byDepth !== 0 ? byDepth : compareNames(a, b);
			})
			.slice(0, MAX_RECENT);
	}, [childRows, sessionRows]);

	const startNewSession = (): void => {
		if (composer !== undefined) {
			setStarting(true);
		} else {
			onOpenCoding();
		}
	};

	let recentSection: ReactElement | null = null;
	if (sessionsHold.kind === "failed") {
		recentSection = <ErrorLine text={errorText(sessionsHold.error)} />;
	} else if (recentSessions.length > 0) {
		recentSection = (
			<section className={styles.section} data-home-recent-sessions="">
				<h3 className={styles.heading}>{t("recentSessions")}</h3>
				<div className={rows.rows}>
					{recentSessions.map((session) => {
						const parent = session.path.length > 2 ? session.path.at(-2)?.name : undefined;
						return (
							<a
								className={rows.row}
								data-home-recent-session={session.workspace}
								href={links.href({ kind: "workspace", workspace: session.workspace })}
								key={session.workspace}
							>
								<span aria-hidden="true" className={rows.mark}>
									<ChatBubbleIcon />
								</span>
								<span className={rows.key}>
									{session.name}
									{parent === undefined ? null : <span className={rows.detail}>{parent}</span>}
								</span>
								<ChevronRightIcon />
							</a>
						);
					})}
				</div>
			</section>
		);
	}

	let projectsSection: ReactElement | null = null;
	if (piHold.kind === "failed") {
		projectsSection = <ErrorLine text={errorText(piHold.error)} />;
	} else if (projects.length > 0) {
		projectsSection = (
			<section className={styles.section} data-home-projects="">
				<h3 className={styles.heading}>{t("projects")}</h3>
				<div className={rows.rows}>
					{projects.map((project) => (
						<a
							className={rows.row}
							data-home-project={project.workspace}
							href={links.href({ kind: "workspace", workspace: project.workspace })}
							key={project.workspace}
						>
							<span aria-hidden="true" className={rows.mark}>
								<FolderIcon />
							</span>
							<span className={rows.key}>{project.name}</span>
							<ChevronRightIcon />
						</a>
					))}
				</div>
			</section>
		);
	}

	return (
		<div className={styles.launchpad} data-home-launchpad="">
			<div className={styles.actions}>
				<Button data-home-new-session="" hierarchy="primary" iconStart={<AddIcon />} onClick={startNewSession}>
					{t("newSession")}
				</Button>
				<ButtonLink
					data-home-settings=""
					hierarchy="secondary"
					href={links.href({ kind: "workspace", workspace: pi }, { kind: "settings" })}
					iconStart={<SettingsIcon />}
				>
					{t("openSettings")}
				</ButtonLink>
			</div>
			{recentSection}
			{projectsSection}
			{starting && composer !== undefined ? (
				<RowSheet Icon={AddIcon} line={null} onClose={() => setStarting(false)} title={t("newSession")}>
					{() => <StartComposer place={pi} />}
				</RowSheet>
			) : null}
		</div>
	);
}
