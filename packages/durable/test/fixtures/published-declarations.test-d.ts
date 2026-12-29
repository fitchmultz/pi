import type { evolve } from "@earendil-works/chord";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	defineDoc,
	type defineDocFamily,
	type InboxItem,
	type InboxState,
	type JsonObject,
	type LiveRun,
	type LiveState,
} from "@earendil-works/pi-durable";
import type { DocumentShape } from "../../src/types.ts";

type Assert<T extends true> = T;
type PolicySnapshot = NonNullable<LiveRun["policy"]>;
type QueuedInput = Exclude<InboxItem, { mode: "write" }>;
type InboxBlock = Exclude<QueuedInput["content"], string>[number];
type DocumentOptions = NonNullable<Extract<InboxBlock, { type: "document" }>["options"]>;

export type StrictDocumentFactory<T extends JsonObject> = typeof defineDoc<T>;

export type PublishedDeclarations = [
	typeof evolve,
	typeof defineDoc<InboxState>,
	typeof defineDoc<LiveState>,
	typeof defineDoc<PolicySnapshot>,
	typeof defineDoc<{ label?: string | undefined }>,
	typeof defineDocFamily<{ items: { label?: string | undefined }[] }, string>,
	typeof defineDoc<{ pair: [string, number] }>,
	typeof defineDoc<{ item: { id: string; note?: string | undefined } | { id: string; count: number } }>,
	// @ts-expect-error A required document field cannot include undefined.
	typeof defineDoc<{ label: string | undefined }>,
	// @ts-expect-error A required field in a nested document object cannot include undefined.
	typeof defineDocFamily<{ items: { label: string | undefined }[] }, string>,
	// @ts-expect-error A JSON array cannot have an optional tuple element that may be undefined.
	typeof defineDoc<{ pair: [string, number?] }>,
	// @ts-expect-error Every variant of a nested document union must be JSON-compatible.
	typeof defineDoc<{ item: { id: string; note?: string | undefined } | { id: string; bad: undefined } }>,
	// @ts-expect-error Every variant of a top-level document union must be JSON-compatible too.
	typeof defineDoc<{ id: string; note?: string | undefined } | { id: string; bad: undefined }>,
	Assert<{ reminderBand: undefined } extends Pick<PolicySnapshot, "reminderBand"> ? true : false>,
	Assert<{ startPage: undefined } extends Pick<DocumentOptions, "startPage"> ? true : false>,
	Assert<JsonObject extends JsonValue ? true : false>,
];

declare const invalidDefinition: {
	kind: string;
	version: number;
	scope: "session";
	initial: () => { label: string | undefined };
	checkpointWhen: () => boolean;
};

// @ts-expect-error Inference must reject a required field that may contain undefined as well.
export const invalidInferredDocument = defineDoc(invalidDefinition);

// @ts-expect-error A present optional document field must still have a JSON-compatible value.
export const bad: DocumentShape<{ note?: string | undefined }> = { note: () => "draft" };

// @ts-expect-error An array cannot be a document root even when its length matches the requested field.
export const invalidArray: DocumentShape<{ length?: number | undefined }> = ["draft"];
