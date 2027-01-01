import type { Context } from "@earendil-works/chord/context";
import { isJsonValue, type JsonValue } from "@earendil-works/chord/json";
import type { CodemodeStoreWrites } from "@earendil-works/pi-codemode/portable";
import { MAX_STORE_TOTAL_CHARS } from "@earendil-works/pi-codemode/store-limits";
import { defineDoc, defineDocFamily, materializeDocument } from "../documents.ts";
import { Transaction } from "../session/transaction.ts";
import { fromBase64, toBase64 } from "../tools/image-processor.ts";
import type { ConversationId, EntryId, JsonObject, Session, TaskId, Tx } from "../types.ts";

const STORE_KIND = "pi.codemode.store";
const CHECKPOINT_DELTAS = 64;
const KEY_PREFIX = "u";

type LegacyStore = { values: Record<string, JsonValue> };
type StoreValue = { value: JsonValue };

function encodeStoreKey(key: string): string {
	// Native SQLite stores the address both as a column and in the JSON record. Base64 bounds both copies without
	// JSON's worst-case escaping. Encode code units explicitly to preserve lone surrogates on every host.
	const bytes = new Uint8Array(key.length * 2);
	const units = new DataView(bytes.buffer);
	for (let i = 0; i < key.length; i++) {
		units.setUint16(i * 2, key.charCodeAt(i), true);
	}
	// Even the empty string has a nonempty document key, distinct from the unkeyed legacy document.
	return KEY_PREFIX + toBase64(bytes);
}

function decodeStoreKey(encoded: string): string {
	if (!encoded.startsWith(KEY_PREFIX)) {
		throw new TypeError("Invalid codemode store key prefix");
	}
	const bytes = fromBase64(encoded.slice(KEY_PREFIX.length));
	if (bytes.length % 2 !== 0) {
		throw new TypeError("Invalid codemode store key length");
	}
	const units = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const parts: string[] = [];
	const chunk = new Uint16Array(Math.min(8192, bytes.length / 2));
	for (let start = 0; start < bytes.length; start += chunk.length * 2) {
		const length = Math.min(chunk.length, (bytes.length - start) / 2);
		for (let offset = 0; offset < length; offset++) {
			chunk[offset] = units.getUint16(start + offset * 2, true);
		}
		parts.push(String.fromCharCode(...chunk.subarray(0, length)));
	}
	return parts.join("");
}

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
				const materialized = materializeDocument(CodemodeStoreValueDoc.definition, document);
				if (!Object.hasOwn(materialized, "value")) {
					throw new TypeError(`Invalid codemode store document ${document.record.id}`);
				}
				const { value } = materialized;
				values[decodeStoreKey(key)] = project(value);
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
		await tx.retireDoc(CodemodeStoreValueDoc, conversationId, encodeStoreKey(key));
	}
	for (const [key, value] of Object.entries(writes.set)) {
		if (legacy !== undefined) {
			delete legacy[key];
		}
		if (!isJsonValue(value)) {
			throw new TypeError(`Invalid JSON in codemode store write ${JSON.stringify(key.slice(0, 100))}`);
		}
		(await tx.doc(CodemodeStoreValueDoc, conversationId, encodeStoreKey(key), value)).value = value;
	}
}
