// The tmux session sheet: a person with Use on a machine opens one of its live tmux sessions, or creates a new named one
// detached and attaches to it. The machine's list is read when the sheet opens and when another machine is chosen; the
// form accepts any name without control characters, and tmux's own refusal (a duplicate or invalid name) stays in the
// sheet as its error so the name can be edited in place.

import { Button, Stack } from "@earendil-works/elanor-react";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	ErrorLine,
	InputRow,
	PickRow,
	RowHeading,
	RowList,
	RowNote,
	SheetFrame,
	useAction,
	useMessages,
	useNarrowViewport,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MachineRows } from "./location-words.ts";
import { messages } from "./messages.ts";
import { isTmuxNewName, type TerminalPlace, type TmuxSession, type TmuxSessions, type TmuxTarget } from "./own.ts";
import { type PaneControls, type PaneTerminals, usableMachines } from "./pane-controls.ts";

/** What the sheet last read for `machine`: its tmux sessions, or why they couldn't be read. */
type Read = { readonly machine: MachineId; readonly value?: TmuxSessions; readonly error?: string };

/** The tmux session sheet (see the file's head); `onClose` closes the pane's sheet. */
export function TmuxSessionSheet({
	controls,
	terminals,
	onClose,
}: {
	readonly controls: PaneControls;
	readonly terminals: PaneTerminals;
	readonly onClose: () => void;
}): ReactNode {
	const { t } = useMessages(messages);
	const usable = useMemo(() => usableMachines(controls), [controls]);
	const [chosen, setChosen] = useState<MachineId | undefined>(undefined);
	const [name, setName] = useState("");
	const selected = usable.find((row) => row.machine === chosen) ?? usable.at(0);
	const machine = selected?.machine;
	const reading = useAction(terminals);
	const latest = useRef(reading);
	useLayoutEffect(() => {
		latest.current = reading;
	});
	const [read, setRead] = useState<Read | undefined>(undefined);
	const readSeq = useRef(0);
	const load = useCallback(
		(target: MachineId) => {
			const seq = ++readSeq.current;
			void latest.current
				.overlap((ctx) => terminals.tmuxSessions({ machine: target }, ctx))
				.then((result) => {
					if (readSeq.current === seq) {
						setRead(
							result.kind === "done"
								? { machine: target, value: result.value }
								: { machine: target, error: result.error },
						);
					}
				})
				.catch((error: unknown) => {
					if (readSeq.current === seq) {
						setRead({ machine: target, error: errorText(error) });
					}
				});
		},
		[terminals],
	);
	useEffect(() => {
		if (machine === undefined) {
			return;
		}
		load(machine);
		return () => {
			readSeq.current += 1;
		};
	}, [machine, load]);
	const shown = read?.machine === machine ? read : undefined;
	const listing = shown?.value;
	const retry = () => {
		if (machine === undefined) {
			return;
		}
		setRead(undefined);
		load(machine);
	};
	const [opening, setOpening] = useState(false);
	const [openError, setOpenError] = useState<string | undefined>(undefined);
	const launch = (target: TmuxTarget) => {
		if (opening || machine === undefined) {
			return;
		}
		setOpening(true);
		setOpenError(undefined);
		const onMachine = machine;
		const attach = target.kind === "attach";
		const place = attach ? { machine: onMachine } : placeAt(controls, onMachine);
		void controls
			.openTmux(place, target)
			.then((result) => {
				if (result.kind === "done") {
					onClose();
					return;
				}
				setOpening(false);
				if (result.kind === "failed") {
					setOpenError(result.error);
				}
				if (attach) {
					load(onMachine);
				}
			})
			.catch((error: unknown) => {
				setOpening(false);
				setOpenError(errorText(error));
				if (attach) {
					load(onMachine);
				}
			});
	};
	return (
		<SheetFrame onClose={onClose} title={t("tmuxTitle")}>
			<Stack align="stretch" data-terminals-tmux-sheet="" gap="small">
				{selected === undefined || machine === undefined ? (
					<RowNote data={{ "data-terminals-tmux-no-machine": "" }}>{t("tmuxNoMachine")}</RowNote>
				) : (
					<>
						<RowList>
							<TmuxMachineRow
								opening={opening}
								onPick={(next) => {
									if (!opening) {
										setChosen(next);
										setOpenError(undefined);
									}
								}}
								selected={selected}
								usable={usable}
							/>
						</RowList>
						{shown === undefined ? (
							<RowNote data={{ "data-terminals-tmux-loading": "" }}>{t("tmuxLoading")}</RowNote>
						) : null}
						{shown?.error === undefined ? null : (
							<Stack align="center" direction="row" gap="small">
								<ErrorLine text={shown.error} />
								<Button data-terminals-tmux-retry="" disabled={opening} onClick={retry}>
									{t("tryAgain")}
								</Button>
							</Stack>
						)}
						{listing === undefined ? null : (
							<TmuxListing
								error={openError}
								listing={listing}
								name={name}
								onAttach={(session) => launch({ kind: "attach", id: session.id, name: session.name })}
								onCreate={(nextName) => launch({ kind: "new", name: nextName })}
								onNameChange={(next) => {
									setName(next);
									setOpenError(undefined);
								}}
								opening={opening}
							/>
						)}
					</>
				)}
			</Stack>
		</SheetFrame>
	);
}

/** The machine's tmux read: its sessions and form, or that tmux isn't available there. */
function TmuxListing({
	listing,
	name,
	opening,
	onAttach,
	onCreate,
	onNameChange,
	error,
}: {
	readonly listing: TmuxSessions;
	readonly name: string;
	readonly opening: boolean;
	readonly onAttach: (session: TmuxSession) => void;
	readonly onCreate: (name: string) => void;
	readonly onNameChange: (name: string) => void;
	readonly error: string | undefined;
}): ReactNode {
	const { t } = useMessages(messages);
	if (!listing.available) {
		return <RowNote data={{ "data-terminals-tmux-missing": "" }}>{t("tmuxMissing")}</RowNote>;
	}
	return (
		<TmuxSessionsContent
			error={error}
			listing={listing}
			name={name}
			onAttach={onAttach}
			onCreate={onCreate}
			onNameChange={onNameChange}
			opening={opening}
		/>
	);
}

/** The sheet's machine row: a picker among several usable machines, else the one shown. */
function TmuxMachineRow({
	usable,
	selected,
	opening,
	onPick,
}: {
	readonly usable: MachineRows;
	readonly selected: MachineRows[number];
	readonly opening: boolean;
	readonly onPick: (machine: MachineId) => void;
}): ReactNode {
	const { t } = useMessages(messages);
	if (usable.length === 1) {
		return (
			<ValueRow
				data={{ "data-terminals-tmux-machine": selected.machine }}
				label={t("tmuxMachine")}
				value={selected.name}
			/>
		);
	}
	return (
		<PickRow
			data={{ "data-terminals-tmux-machine": selected.machine }}
			label={t("tmuxMachine")}
			onPick={onPick}
			options={usable.map((row) => ({ value: row.machine, label: row.name }))}
			pending={opening}
			presentation="dropdown"
			value={selected.machine}
		/>
	);
}

/** The live sessions to attach to, and the form to start a new one. */
function TmuxSessionsContent({
	listing,
	name,
	opening,
	onAttach,
	onCreate,
	onNameChange,
	error,
}: {
	readonly listing: TmuxSessions;
	readonly name: string;
	readonly opening: boolean;
	readonly onAttach: (session: TmuxSession) => void;
	readonly onCreate: (name: string) => void;
	readonly onNameChange: (name: string) => void;
	readonly error: string | undefined;
}): ReactNode {
	const { t } = useMessages(messages);
	return (
		<>
			<RowHeading>{t("tmuxSessionsHeading")}</RowHeading>
			{listing.sessions.length === 0 ? (
				<RowNote data={{ "data-terminals-tmux-none": "" }}>{t("tmuxNone")}</RowNote>
			) : (
				<RowList>
					{listing.sessions.map((session) => (
						<ValueRow
							data={{ "data-terminals-tmux-session": session.id }}
							description={session.attached > 0 ? t("tmuxAttached", session.attached) : undefined}
							key={session.id}
							label={session.name}
							onChoose={opening ? undefined : () => onAttach(session)}
							value={t("tmuxAttach")}
						/>
					))}
				</RowList>
			)}
			<NewTmuxSession name={name} onNameChange={onNameChange} onCreate={onCreate} opening={opening} />
			<ErrorLine text={error} />
		</>
	);
}

/** The form starting a new tmux session: its name in any language or punctuation; tmux decides whether it accepts it. */
function NewTmuxSession({
	name,
	opening,
	onCreate,
	onNameChange,
}: {
	readonly name: string;
	readonly opening: boolean;
	readonly onCreate: (name: string) => void;
	readonly onNameChange: (name: string) => void;
}): ReactNode {
	const { t } = useMessages(messages);
	const narrow = useNarrowViewport();
	const trimmed = name.trim();
	const invalid = trimmed !== "" && !isTmuxNewName(trimmed) ? t("tmuxNameInvalid") : undefined;
	const canCreate = trimmed !== "" && invalid === undefined && !opening;
	const create = () => {
		if (canCreate) {
			onCreate(trimmed);
		}
	};
	return (
		<>
			<RowHeading>{t("tmuxNewHeading")}</RowHeading>
			<RowList>
				<InputRow
					autoFocus={!narrow}
					data={{ "data-terminals-tmux-name": "" }}
					label={t("tmuxName")}
					onChange={onNameChange}
					onSubmit={create}
					placeholder={t("tmuxNamePlaceholder")}
					value={name}
				/>
			</RowList>
			<ErrorLine text={invalid} />
			<Stack align="end">
				<Button data-terminals-tmux-create="" disabled={!canCreate} onClick={create} pending={opening}>
					{t("tmuxCreate")}
				</Button>
			</Stack>
		</>
	);
}

/** Where a tmux session opens on `machine`: the session's own folder there when it works there, else its home. */
function placeAt(controls: PaneControls, machine: MachineId): TerminalPlace {
	return controls.where.kind === "somewhere" && controls.where.location.machine === machine
		? { machine, folder: controls.where.location.folder }
		: { machine };
}

/** A rejection's words. */
function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
