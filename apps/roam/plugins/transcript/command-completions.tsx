// Built-in commands beside prompt templates in the composer's `/` list. A pick inserts plain text; the composer
// handles it when sent.

import type { FacetSelf, SessionId } from "@earendil-works/pi-roam/v1";
import { rankLabel } from "@earendil-works/pi-roam/v1/mentions";
import { AgentConversation, COMPACT_COMMAND, FORK_COMMAND } from "@earendil-works/pi-roam/v1/sessions";
import { useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useMainConversation } from "@earendil-works/pi-roam/v1/web/sessions";
import { useEffect } from "react";
import { composerPart, type TextSourceProps } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { transcriptPlugin } from "./plugin.ts";

/** Contributes `/compact` and `/fork` to the composer's `/` list. */
export function commandCompletions(self: FacetSelf): void {
	composerPart(self, {
		slot: "suggestions",
		part: transcriptPlugin.id("commands"),
		trigger: { character: "/", position: "start" },
		completes: { kind: "text", title: messages.message("commandsTitle"), source: CommandSource },
	});
}

/** A hold reading no member: only what the reader may do. */
const NO_READ = [] as const;

function CommandSource(props: TextSourceProps) {
	return props.where.session === undefined ? (
		<ConversationCommands {...props} main={false} />
	) : (
		<SessionCommands {...props} session={props.where.session} />
	);
}

function SessionCommands(props: TextSourceProps & { readonly session: SessionId }) {
	const active = useMainConversation(props.session);
	return (
		<ConversationCommands {...props} main={active.kind === "ready" && active.main === props.where.conversation} />
	);
}

function ConversationCommands({ query, where, report, main }: TextSourceProps & { readonly main: boolean }) {
	const { t } = useMessages(messages);
	const { session, conversation } = where;
	// The composer's own hold of its feed (no second reference); none outside a conversation (a start screen).
	const params = session === undefined || conversation === undefined ? undefined : { session, conversation };
	const hold = useHeld(AgentConversation, params, NO_READ);
	const known = params === undefined || hold.kind !== "loading";
	const compacts = hold.kind === "ready" && hold.held.can.configure !== undefined;
	const hint = t("compactHint");
	const forkHint = t("forkHint");
	useEffect(() => {
		const items = [];
		const compactScore = rankLabel(query, COMPACT_COMMAND);
		const forkScore = rankLabel(query, FORK_COMMAND);
		if (compacts && compactScore > 0) {
			items.push({
				key: COMPACT_COMMAND,
				label: COMPACT_COMMAND,
				hint,
				score: compactScore,
				insert: `/${COMPACT_COMMAND} `,
			});
		}
		if (compacts && main && forkScore > 0) {
			items.push({
				key: FORK_COMMAND,
				label: FORK_COMMAND,
				hint: forkHint,
				score: forkScore,
				insert: `/${FORK_COMMAND}`,
			});
		}
		report({ query, items, done: known });
	}, [query, report, compacts, known, hint, forkHint, main]);
	return null;
}
