// The reader's message handed into the conversation (`handed-sends.tsx`: a new session's first one), on its way: faded
// as a queued one, no time, its note saying how far it went (its files uploading, then sending).

import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { useMemo } from "react";
import { placedSaid, toParts } from "../chips.tsx";
import { useHandedRow } from "../handed-sends.tsx";
import { messages } from "../messages.ts";
import { UserMessage } from "./user-row.tsx";

/** Handed send `id`'s message while it is on its way (nothing once it settled). */
export function HandedRow({ id }: { readonly id: string }) {
	const { t } = useMessages(messages);
	const row = useHandedRow(id);
	const message = row?.message;
	const said = useMemo(() => (message === undefined ? undefined : placedSaid(toParts(message))), [message]);
	if (row === undefined || said === undefined) return null;
	return (
		<div data-transcript-handed-row={id}>
			<UserMessage
				footer={row.uploading ? t("handedUploading") : t("handedSending")}
				mentions={said.mentions}
				pending
				sender={READER}
				text={said.text}
			/>
		</div>
	);
}

const READER = { kind: "reader" } as const;
