// Fixed Settings hub topics: every kind and PiSettings row belongs to one of these eight topics, declared explicitly
// on its kind (`plugin.thing(..., { topic })`), its page registration (`thingPage(..., { topic })`), or its `PiSettings`
// entry, with automatic fallback classification when omitted.

/** The eight fixed topics of the unified Settings hub, in display order. */
export const SETTINGS_TOPICS = [
	"general",
	"models",
	"sessions",
	"notificationsAndVoice",
	"tools",
	"computers",
	"accountsAndSecrets",
	"plugins",
] as const;

/** One of the eight fixed Settings hub topics. */
export type SettingsTopic = (typeof SETTINGS_TOPICS)[number];
