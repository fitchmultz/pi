import { join } from "node:path";
import type { ModelsStore, ModelsStoreEntry, ModelsStoreOperationOptions } from "@earendil-works/pi-ai";
import { getAgentDir } from "../config.ts";
import { getFileRevision, normalizePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { FileAuthStorageBackend, readStorageFileSnapshot } from "./auth-storage.ts";

type StoredModels = Record<string, ModelsStoreEntry>;

type ModelsFileReadState = {
	content: string;
	data?: StoredModels;
	revision?: string;
};

// Optimize the common path without retaining an unbounded set of custom paths.
let sharedModelsFileReadState: { path: string; readState: ModelsFileReadState } | undefined;

const MODELS_STORE_ISOLATES_ENTRIES = Symbol.for("pi.ai.modelsStoreIsolatesEntries");

export class InMemoryCodingAgentModelsStore implements ModelsStore {
	readonly [MODELS_STORE_ISOLATES_ENTRIES] = true as const;
	private readonly entries = new Map<string, ModelsStoreEntry>();

	async read(providerId: string, options?: ModelsStoreOperationOptions): Promise<ModelsStoreEntry | undefined> {
		options?.signal?.throwIfAborted();
		const entry = this.entries.get(providerId);
		return entry ? structuredClone(entry) : undefined;
	}

	async write(providerId: string, entry: ModelsStoreEntry, options?: ModelsStoreOperationOptions): Promise<void> {
		options?.signal?.throwIfAborted();
		this.entries.set(providerId, structuredClone(entry));
	}

	async delete(providerId: string, options?: ModelsStoreOperationOptions): Promise<void> {
		options?.signal?.throwIfAborted();
		this.entries.delete(providerId);
	}
}

/** JSON-backed provider catalogs with atomic snapshots and serialized writes. */
export class FileModelsStore implements ModelsStore {
	readonly [MODELS_STORE_ISOLATES_ENTRIES] = true as const;
	private readonly storage: FileAuthStorageBackend;
	private readonly path: string;
	private readonly readState: ModelsFileReadState;
	private readonly batches = new WeakMap<object, Promise<StoredModels>>();

	constructor(path: string = join(getAgentDir(), "models-store.json")) {
		this.path = normalizePath(path);
		this.storage = new FileAuthStorageBackend(this.path);
		this.readState =
			sharedModelsFileReadState?.path === this.path ? sharedModelsFileReadState.readState : { content: "" };
		if (!sharedModelsFileReadState) {
			sharedModelsFileReadState = { path: this.path, readState: this.readState };
		}
	}

	private parse(content: string | undefined): StoredModels {
		return content ? (JSON.parse(stripBom(content)) as StoredModels) : {};
	}

	private updateReadState(content: string, revision?: string): void {
		this.readState.content = content;
		this.readState.data = undefined;
		this.readState.revision = revision;
	}

	private readLatest(): string {
		const revision = getFileRevision(this.path);
		if (revision !== undefined && revision === this.readState.revision) return this.readState.content;
		const snapshot = readStorageFileSnapshot(this.path);
		this.updateReadState(snapshot.content, snapshot.revision);
		return snapshot.content;
	}

	private async readEntries(batch?: object): Promise<StoredModels> {
		const content = this.readLatest();
		// Providers can retain and publish nested model objects. Give each restore its own
		// parse of the JSON, never references into the public read cache.
		if (batch) return this.parse(content);
		this.readState.data ??= this.parse(content);
		return this.readState.data;
	}

	async read(providerId: string, options?: ModelsStoreOperationOptions): Promise<ModelsStoreEntry | undefined> {
		options?.signal?.throwIfAborted();
		const batch = options?.readBatch;
		let pending = batch && this.batches.get(batch);
		if (!pending) {
			pending = this.readEntries(batch);
			if (batch) this.batches.set(batch, pending);
		}
		const entries = await pending;
		options?.signal?.throwIfAborted();
		const entry = entries[providerId];
		if (batch) {
			delete entries[providerId];
			return entry;
		}
		return entry ? structuredClone(entry) : undefined;
	}

	async write(providerId: string, entry: ModelsStoreEntry, options?: ModelsStoreOperationOptions): Promise<void> {
		const { result: latest, revision } = await this.storage.withLockAsyncWithRevision(async (content) => {
			const current = this.parse(content);
			current[providerId] = structuredClone(entry);
			const next = JSON.stringify(current);
			return { result: next, next };
		}, options);
		this.updateReadState(latest, revision);
	}

	async delete(providerId: string, options?: ModelsStoreOperationOptions): Promise<void> {
		const { result: latest, revision } = await this.storage.withLockAsyncWithRevision(async (content) => {
			const current = this.parse(content);
			delete current[providerId];
			const next = JSON.stringify(current);
			return { result: next, next };
		}, options);
		this.updateReadState(latest, revision);
	}
}
