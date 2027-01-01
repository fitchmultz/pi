import type { Context } from "@earendil-works/chord/context";
import { isJsonValue, type JsonValue } from "@earendil-works/chord/json";
import type { CodemodeStoreWrites } from "@earendil-works/pi-codemode/portable";
import { MAX_STORE_TOTAL_CHARS } from "@earendil-works/pi-codemode/store-limits";
import { defineDoc, defineDocFamily, materializeDocument } from "../documents.ts";
import { Transaction } from "../session/transaction.ts";
import type { ConversationId, EntryId, JsonObject, Session, TaskId, Tx } from "../types.ts";

const STORE_KIND = "pi.codemode.store";
const CHECKPOINT_DELTAS = 64;

type LegacyStore = { values: Record<string, JsonValue> };
type StoreValue = { value: JsonValue };

/** Legacy singleton, still read alongside the keyed documents until its keys are replaced or deleted. */
export const LegacyCodemodeStoreDoc = defineDoc<LegacyStore>({
	kind: STORE_KIND,
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({ values: {} }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= CHECKPOINT_DELTAS,
});

/** Each store key is its own bounded row, with native rewind, fork, and checkpoint behavior. */
export const CodemodeStoreValueDoc = defineDocFamily<StoreValue, JsonValue>({
	kind: STORE_KIND,
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	family: true,
	initial: (value) => ({ value }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= CHECKPOINT_DELTAS,
});

/** Created in the start commit so storage itself records the exact historical snapshot for replay. */
export const CodemodeStoreSnapshotDoc = defineDoc<JsonObject>({
	kind: "pi.codemode.store.snapshot",
	version: 1,
	scope: "task",
	initial: () => ({}),
	checkpointWhen: () => false,
});

/** Read the store at the latest commit or, when supplied, at a visible conversation entry. Call outside a commit. */
export function readCodemodeStore(
	session: Session,
	conversationId: ConversationId,
	context: Context,
	at?: EntryId,
): Promise<Readonly<Record<string, JsonValue>>> {
	return session.commit(
		(tx) =>
			snapshotCodemodeStore(
				tx,
				conversationId,
				at === undefined ? undefined : { kind: "entry", entryId: at },
				(value) => value,
			),
		context,
	);
}

/** Snapshot for a new run or a replay at the creation of the saved task's start marker. */
export function loadCodemodeStore(
	tx: Tx,
	conversationId: ConversationId,
	taskId?: TaskId,
): Promise<Record<string, string>> {
	return snapshotCodemodeStore(
		tx,
		conversationId,
		taskId === undefined
			? undefined
			: { kind: "marker", documentKind: CodemodeStoreSnapshotDoc.definition.kind, taskId },
		(value) => JSON.stringify(value),
	);
}

async function snapshotCodemodeStore<T>(
	tx: Tx,
	conversationId: ConversationId,
	cut: Parameters<Transaction["readRewindableDocuments"]>[3],
	project: (value: JsonValue) => T,
): Promise<Record<string, T>> {
	if (!(tx instanceof Transaction)) {
		throw new TypeError("Codemode store reads require a Durable Session transaction");
	}
	const values: Record<string, T> = {};
	Object.setPrototypeOf(values, null);
	await tx.readRewindableDocuments(
		conversationId,
		STORE_KIND,
		(document) => {
			const { key } = document.record;
			if (key === undefined) {
				const { values: previous } = materializeDocument(LegacyCodemodeStoreDoc.definition, document);
				if (previous === null || typeof previous !== "object" || Array.isArray(previous)) {
					throw new TypeError("Invalid legacy codemode store");
				}
				for (const [name, value] of Object.entries(previous)) {
					if (!Object.hasOwn(values, name)) {
						values[name] = project(value);
					}
				}
			} else {
				const decoded: unknown = JSON.parse(key);
				const materialized = materializeDocument(CodemodeStoreValueDoc.definition, document);
				if (typeof decoded !== "string" || !Object.hasOwn(materialized, "value")) {
					throw new TypeError(`Invalid codemode store document ${document.record.id}`);
				}
				const { value } = materialized;
				values[decoded] = project(value);
			}
		},
		cut,
	);
	return values;
}

export async function applyCodemodeStoreWrites(
	tx: Tx,
	conversationId: ConversationId,
	writes: CodemodeStoreWrites,
): Promise<void> {
	if (!(tx instanceof Transaction)) {
		throw new Error("Codemode store requires a Durable transaction");
	}
	const legacy = (await tx.existingConversationDoc(LegacyCodemodeStoreDoc, conversationId))?.values;
	for (const key of writes.delete) {
		if (legacy !== undefined) {
			delete legacy[key];
		}
		// A key this long could never fit in a pending SET, even with a one-character JSON value.
		if (key.length >= MAX_STORE_TOTAL_CHARS) {
			continue;
		}
		// JSON string keys distinguish "", NUL, and lone surrogates without putting them in a document identity.
		await tx.retireDoc(CodemodeStoreValueDoc, conversationId, JSON.stringify(key));
	}
	for (const [key, value] of Object.entries(writes.set)) {
		if (legacy !== undefined) {
			delete legacy[key];
		}
		if (!isJsonValue(value)) {
			throw new TypeError(`Invalid JSON in codemode store write ${JSON.stringify(key.slice(0, 100))}`);
		}
		(await tx.doc(CodemodeStoreValueDoc, conversationId, JSON.stringify(key), value)).value = value;
	}
}
