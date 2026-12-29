// Fixed 8-topic Settings hub classifier (`settings-topic.ts` -> `workspace-settings.tsx`): maps thing rows and
// `PiSetting` contributions into one of the eight user-facing Settings topics so settings appear once under a
// predictable home instead of ad-hoc plugin buckets.

import { type KindView, type ManagedRow, SETTINGS_TOPICS, type SettingsTopic } from "@earendil-works/pi-roam/v1";
import type { PiSetting } from "@earendil-works/pi-roam/v1/web";

export { SETTINGS_TOPICS };

/** Page metadata needed to resolve a kind's Settings topic. */
export type TopicPageHint = {
	readonly topic?: SettingsTopic;
	readonly info: { readonly topic?: SettingsTopic };
	readonly configuration?: boolean;
};

/** Message key in `page-messages.ts` for each fixed Settings topic. */
export const TOPIC_MESSAGE = {
	general: "topicGeneral",
	models: "topicModels",
	sessions: "topicSessions",
	notificationsAndVoice: "topicNotificationsAndVoice",
	tools: "topicTools",
	computers: "topicComputers",
	accountsAndSecrets: "topicAccountsAndSecrets",
	plugins: "topicPlugins",
} as const satisfies { readonly [T in SettingsTopic]: string };

const INTERFACE_TOPICS: Readonly<Record<string, SettingsTopic>> = {
	"pi.models.provider": "models",
	"pi.machines.machine": "computers",
	"pi.tools.tool": "tools",
	"pi.harness.agent-tools": "tools",
	"pi.prompt.instruction": "sessions",
	"pi.mcp.server": "tools",
};

const PATTERN_RULES: readonly (readonly [RegExp, SettingsTopic])[] = [
	[/(notification|alert|voice|speech|audio|read[-_]?aloud|tts)/i, "notificationsAndVoice"],
	[/(^|[.\-_])(plugin|policy)s?($|[.\-_])/i, "plugins"],
	[/(^|[.\-_])(machine|ssh|environment|computer|device|terminal|port)s?($|[.\-_])/i, "computers"],
	[/(^|[.\-_])(tool|mcp|browser|macuse|skill|codemode)s?($|[.\-_])/i, "tools"],
	[/(^|[.\-_])(model|provider|routing)s?($|[.\-_])/i, "models"],
	[
		/(^|[.\-_])(auth|workos|vault|secret|account|credential|oauth|radius|backup|public[-_]?address|people|link|key)s?($|[.\-_])/i,
		"accountsAndSecrets",
	],
	[/(^|[.\-_])(session|compaction|posthorse|memory|history|prompt|instruction|template)s?($|[.\-_])/i, "sessions"],
];

function matchTopicPattern(key: string): SettingsTopic | undefined {
	for (const [pattern, topic] of PATTERN_RULES) {
		if (pattern.test(key)) {
			return topic;
		}
	}
	return undefined;
}

/** Classifies a thing row into one of the eight fixed Settings topics. */
export function topicOfRow(
	row: ManagedRow,
	kind: KindView | undefined,
	page: TopicPageHint | undefined,
): SettingsTopic {
	const declared = page?.topic ?? page?.info.topic;
	if (declared !== undefined) {
		return declared;
	}
	const ifaceTopic = kind === undefined ? undefined : INTERFACE_TOPICS[kind.implements];
	if (ifaceTopic !== undefined) {
		return ifaceTopic;
	}
	for (const candidate of [row.kind, kind?.plugin, kind?.implements]) {
		if (candidate === undefined || candidate === "") {
			continue;
		}
		const matched = matchTopicPattern(candidate);
		if (matched !== undefined) {
			return matched;
		}
	}
	if (page?.configuration === true) {
		return "general";
	}
	return "tools";
}

/** Classifies a `PiSetting` contribution into one of the eight fixed Settings topics. */
export function topicOfPiSetting(row: PiSetting): SettingsTopic {
	if (row.topic !== undefined) {
		return row.topic;
	}
	return matchTopicPattern(row.part) ?? (row.slot === "this-pi" ? "accountsAndSecrets" : "general");
}
