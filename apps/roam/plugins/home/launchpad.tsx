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

const PROJECT_PLACES = {
	under: PI_WORKSPACE,
	kind: "",
	containers: true,
	makes: "",
	activity: false,
} as const;

const LIST = ["list"] as const;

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
	const projectsHold = useHeld(RolePlaces, PROJECT_PLACES, LIST);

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

	const projectRows = projectsHold.kind === "ready" ? projectsHold.held.data.list.rows : undefined;
	const projects = useMemo(() => {
		if (projectRows === undefined) {
			return [];
		}
		const latestByProject = new Map<WorkspaceId, number>();
		if (sessionRows !== undefined) {
			for (const session of sessionRows) {
				const touchedAt = session.activity?.touchedAt ?? NO_TIME;
				for (const step of session.path.slice(1, -1)) {
					const previous = latestByProject.get(step.workspace);
					if (previous === undefined || touchedAt > previous) {
						latestByProject.set(step.workspace, touchedAt);
					}
				}
			}
		}
		return projectRows
			.filter((row) => row.workspace !== pi && row.kind !== SessionWorkspace.name && row.name !== "")
			.sort((a, b) => {
				const byActivity = (latestByProject.get(b.workspace) ?? -1) - (latestByProject.get(a.workspace) ?? -1);
				return byActivity !== 0 ? byActivity : compareNames(a, b);
			})
			.slice(0, MAX_RECENT);
	}, [pi, projectRows, sessionRows]);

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
	if (projectsHold.kind === "failed") {
		projectsSection = <ErrorLine text={errorText(projectsHold.error)} />;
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
