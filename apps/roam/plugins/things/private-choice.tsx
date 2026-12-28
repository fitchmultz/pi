// A make form's Private choice (`PrivateChoice`'s component, target §8 "A private make", §18).
// A private make is one commit (no row from above ever sees what it made), so the choice is made at the make, never
// switched after. `hint` writes what Private keeps out under the label unless its caller leaves it out.

import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { page } from "./page-messages.ts";
import { CheckRow } from "./rows.tsx";

/** The Private checkbox row, `checked`, reporting each change to `onChange`; `hint` (default shown) writes what it means. */
export function PrivateChoice({
	checked,
	onChange,
	hint = true,
}: {
	readonly checked: boolean;
	readonly onChange: (checked: boolean) => void;
	readonly hint?: boolean;
}) {
	const { t } = useMessages(page);
	return (
		<CheckRow
			checked={checked}
			data={{ "data-things-private-choice": "" }}
			description={hint ? t("privateChoiceHint") : undefined}
			label={t("privateChoice")}
			onChange={onChange}
		/>
	);
}
