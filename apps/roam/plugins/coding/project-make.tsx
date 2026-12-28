// The project's make form (`ProjectMake`): its folder, the model its sessions start with, and Private. The folder
// picker starts at the defaults' folder without choosing it. A pick proposes the folder's name until the person edits it.
// The model is prefilled from the nearest defaults the person reads and sent as shown, never left to the server's
// nearest defaults, which may be ones the person can't read. A pick is kept as made, also when its machine's row goes
// from the live list: the make, checking the machine rule, refuses it, never a silent switch to this device.

import { lastName, type PersonId } from "@earendil-works/pi-roam/v1";
import type { Location, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { messages as sessionsMessages } from "@earendil-works/pi-roam/v1/sessions";
import {
	ErrorLine,
	type MakeProps,
	PrivateChoice,
	RowList,
	useMakeState,
	useMe,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useAllPeople } from "@earendil-works/pi-roam/v1/web/kit";
import { ModelPicker, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { LocationPicker, useNearestDefaults } from "@earendil-works/pi-roam/v1/web/sessions";
import { useState } from "react";
import type { ProjectInput } from "./contract.ts";
import { messages } from "./messages.ts";

/** The make form (see the file's head). */
export function ProjectMake({ workspace, onState }: MakeProps<ProjectInput>) {
	const { t } = useMessages(messages);
	const held = useSessionModels(workspace, "new");
	const nearest = useNearestDefaults(workspace);
	const defaults = nearest.kind === "ready" ? nearest.defaults : undefined;
	const [location, setLocation] = useState<Location | null>(null);
	const choice = defaults?.location;
	const preset =
		choice?.kind === "folder"
			? {
					title: sessionsMessages.message("defaultsTitle"),
					value: choice,
					onPick: () => setLocation(choice.location),
				}
			: undefined;
	// Untouched, it shows the nearest readable defaults' model, and that is what is sent.
	const [model, setModel] = useState<ModelChoice | null | undefined>(undefined);
	const models = held.kind === "ready" && (model !== undefined || nearest.kind !== "loading") ? held.rows : undefined;
	const shownModel = model === undefined ? (defaults?.model ?? null) : model;
	const [priv, setPrivate] = useState(false);
	// Only an owner reads All people, so a non-owner or unknown reader gets the default hint and asks nothing extra.
	// The choice stays for everyone: making a project Private affects how it is shared later.
	const me = useMe();
	const owner = me?.kind === "person" && me.owner ? me.person : undefined;
	useMakeState(
		onState,
		() =>
			nearest.kind === "loading"
				? { kind: "waiting" }
				: // The defaults failed: Make held with why, never a guess.
					nearest.kind === "failed"
					? { kind: "missing", line: nearest.error }
					: location === null
						? { kind: "missing", line: t("chooseFolder") }
						: {
								kind: "ready",
								name: lastName(location.folder),
								input: {
									folder: location.folder,
									machine: location.machine,
									model: shownModel,
									...(priv ? { private: true } : {}),
								},
							},
		[nearest, location, shownModel, priv, t],
	);
	return (
		<div data-coding-project-make="">
			<RowList>
				<ValueRow
					control={
						<LocationPicker
							empty={messages.message("chooseFolderShort")}
							look="row"
							onChange={nearest.kind === "loading" ? undefined : setLocation}
							preset={preset}
							value={location}
							workspace={workspace}
						/>
					}
					data={{ "data-coding-folder": "" }}
					label={t("folder")}
				/>
				<ModelPicker models={models} onChange={setModel} value={shownModel} variant="rows" />
				{owner === undefined ? (
					<PrivateChoice checked={priv} onChange={setPrivate} />
				) : (
					<OwnerPrivateChoice checked={priv} onChange={setPrivate} person={owner} />
				)}
			</RowList>
			{held.kind === "failed" || held.kind === "unavailable" ? (
				<ErrorLine text={held.kind === "failed" ? held.error : held.why} />
			) : null}
		</div>
	);
}

/** Private for an owner: hides the hint once All people confirms the owner is the Pi's only person. */
function OwnerPrivateChoice({
	checked,
	onChange,
	person,
}: {
	readonly checked: boolean;
	readonly onChange: (checked: boolean) => void;
	readonly person: PersonId;
}) {
	const people = useAllPeople();
	const soleOwner = people.kind === "ready" && people.rows.length === 1 && people.rows[0]?.person === person;
	return <PrivateChoice checked={checked} hint={!soleOwner} onChange={onChange} />;
}
