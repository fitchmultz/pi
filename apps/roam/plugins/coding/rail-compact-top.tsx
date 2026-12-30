// The compact rail's header: New, Search, Needs you, and the rail options stay reachable with the list collapsed.

import { Stack } from "@earendil-works/elanor-react";
import { CommandMenuButton } from "@earendil-works/pi-roam/v1/web/commands";
import styles from "./coding.module.css";
import rail from "./rail.module.css";
import { NeedsYouButton } from "./rail-inbox.tsx";
import type { RailModel } from "./rail-model.ts";
import { RailNewIcon } from "./rail-new.tsx";
import { RailOptions } from "./rail-options.tsx";

/** New (left out where the reader can make nothing at the root) above Search. */
export function RailCompactTop({ model }: { readonly model: RailModel }) {
	return (
		<Stack
			align="center"
			className={`${rail.controls} ${styles.compactTop}`}
			data-coding-compact-top=""
			direction="column"
			gap="small"
		>
			<RailNewIcon model={model} />
			<CommandMenuButton tipSide="inline-end" />
			<NeedsYouButton compact />
			<RailOptions compact model={model} />
		</Stack>
	);
}
