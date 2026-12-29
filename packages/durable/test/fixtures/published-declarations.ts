import type { evolve } from "@earendil-works/chord";
import type { JsonValue } from "@earendil-works/chord/json";
import type { defineDoc, InboxItem, InboxState, JsonObject, LiveRun, LiveState } from "@earendil-works/pi-durable";

type Assert<T extends true> = T;
type PolicySnapshot = NonNullable<LiveRun["policy"]>;
type QueuedInput = Exclude<InboxItem, { mode: "write" }>;
type InboxBlock = Exclude<QueuedInput["content"], string>[number];
type DocumentOptions = NonNullable<Extract<InboxBlock, { type: "document" }>["options"]>;

export type PublishedDeclarations = [
	typeof evolve,
	typeof defineDoc<InboxState>,
	typeof defineDoc<LiveState>,
	typeof defineDoc<PolicySnapshot>,
	Assert<{ reminderBand: undefined } extends Pick<PolicySnapshot, "reminderBand"> ? true : false>,
	Assert<{ startPage: undefined } extends Pick<DocumentOptions, "startPage"> ? true : false>,
	Assert<JsonObject extends JsonValue ? true : false>,
];
