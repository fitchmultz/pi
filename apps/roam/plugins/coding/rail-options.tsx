// Rail display choices. They use the same stored switch as the existing keyboard commands.

import { IconButton } from "@earendil-works/elanor-react";
import {
	CheckIcon,
	homePath,
	Menu,
	MoreHorizIcon,
	PiMark,
	useLinkHref,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import type { ReactElement } from "react";
import { messages } from "./messages.ts";
import type { RailModel } from "./rail-model.ts";

const STATES = [
	["none", "hideThings"],
	["content", "showContent"],
	["all", "showAllThings"],
] as const;

export function RailOptions({ model }: { readonly model: RailModel }): ReactElement {
	const { t } = useMessages(messages);
	const href = useLinkHref();
	return (
		<Menu.Root>
			<Menu.Trigger
				render={
					<IconButton
						aria-label={t("railOptions")}
						data-coding-rail-options=""
						density="compact"
						hierarchy="tertiary"
					/>
				}
			>
				<MoreHorizIcon />
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Positioner align="end" sideOffset={4}>
					<Menu.Popup data-coding-rail-options-menu="">
						<Menu.Group>
							<Menu.GroupLabel>{t("showFiles")}</Menu.GroupLabel>
							{STATES.map(([state, label]) => (
								<Menu.Item
									aria-checked={model.thingsShown === state}
									data-coding-show-files={state}
									icon={model.thingsShown === state ? <CheckIcon /> : undefined}
									key={state}
									onClick={() => model.showThings(state)}
									role="menuitemradio"
								>
									{t(label)}
								</Menu.Item>
							))}
						</Menu.Group>
						<Menu.Separator />
						<Menu.LinkItem closeOnClick href={href(homePath([]))} icon={<PiMark size={20} />}>
							{t("home")}
						</Menu.LinkItem>
					</Menu.Popup>
				</Menu.Positioner>
			</Menu.Portal>
		</Menu.Root>
	);
}
