// Session-wide upload reservations and the synchronous pi-ai thread handoff.
import type { Context } from "@earendil-works/chord/context";
import type {
	Api,
	Model,
	Models,
	Provider,
	SimpleStreamOptions,
	StreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import type { GoogleInteractionsThreadAnchor } from "@earendil-works/pi-ai/api/google-interactions-thread";
import { defineDoc } from "../documents.ts";
import { isStoredMedia, type PersistedMessage } from "../media/content.ts";
import {
	digest,
	FILE_LIFETIME_MS,
	fileUri,
	type GoogleFilesRoute,
	googleFilesRoute,
	pause,
	type UploadSource,
	uploadGoogleFile,
} from "../media/google-files.ts";
import type { Tx } from "../types.ts";

export type GoogleFilesLedgerEntry = {
	key: string;
	contentSha256: string;
	routeHash: string;
	authScopeHash: string;
	mimeType: string;
	name?: string;
	uri?: string;
	expiresAt: number;
	state: "uploading" | "active" | "denied";
	ownerId: string;
	leaseExpiresAt: number;
	threads?: string[];
};

type Ledger = { entries: Record<string, GoogleFilesLedgerEntry> };

export const GoogleFilesLedgerDoc = defineDoc<Ledger>({
	kind: "pi.google-files",
	version: 1,
	scope: "session",
	initial: () => ({ entries: {} }),
	// Like the code-mode ledger, bound replay without rewriting the full document for each update.
	checkpointWhen: (_ledger, _ops, info) => info.deltasSinceBase >= 64,
});

type Host = {
	readonly signal: AbortSignal;
	readonly now: () => number;
	readonly commit: (change: (tx: Tx) => Promise<undefined>, context: Context) => Promise<void>;
};

// Renew halfway through. A lost uploader blocks a replacement for at most one minute, not the file's 48 h TTL.
const LEASE_MS = 60_000;

type Dispatch = (model: Model<Api>, options: SimpleStreamOptions) => Promise<TranscriptContext>;
const boundProviders = new WeakSet<Provider>();
const preparations = new WeakMap<NonNullable<StreamOptions["onPayload"]>, Dispatch>();

/** Mark a provider that resolves the model's endpoint and credentials inside streamSimple. */
export function bindMediaProvider(provider: Provider): Provider {
	boundProviders.add(provider);
	return provider;
}

/** Resolve a deferred generation with the same model and options about to go to the provider. */
export function prepareBoundMedia(
	model: Model<Api>,
	options: SimpleStreamOptions,
): Promise<TranscriptContext> | undefined {
	const key = options.onPayload;
	if (!key) {
		return undefined;
	}
	const prepare = preparations.get(key);
	preparations.delete(key);
	return prepare?.(model, options);
}

/** Provider options are copied at dispatch. The generation's unique payload callback keeps its identity. */
export function deferBoundMedia(
	model: Model<Api>,
	models: Models,
	options: SimpleStreamOptions,
	prepare: Dispatch,
): boolean {
	const provider = models.getProvider(model.provider);
	if (!provider || !boundProviders.has(provider) || !options.onPayload) {
		return false;
	}
	preparations.set(options.onPayload, prepare);
	return true;
}

export function hasGoogleFiles(model: Model<Api>, messages: readonly PersistedMessage[]): boolean {
	if (model.api !== "google-interactions" && model.api !== "google-generative-ai") {
		return false;
	}
	for (const message of messages) {
		if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") {
			continue;
		}
		for (const part of message.content) {
			if (part.type !== "video" && part.type !== "document") {
				continue;
			}
			if (model.input.includes(part.type) && (isStoredMedia(part) || part.data !== undefined)) {
				return true;
			}
		}
	}
	return false;
}

/** Resolve the effective Files endpoint and credentials only for Google requests carrying local attachments. */
export async function generationGoogleFiles(
	model: Model<Api>,
	options: StreamOptions,
	runtime: Host,
	context: Context,
	models?: Models,
): Promise<GoogleFilesRuntime | undefined> {
	const resolution = await models?.getAuth(model, {
		...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
		signal: runtime.signal,
	});
	const route = googleFilesRoute(model, options, resolution?.auth);
	return route && new GoogleFilesRuntime(route, runtime, context);
}

/** Request-local claims stay in memory until classification; only a successful upload is reusable sooner. */
export class GoogleFilesRuntime {
	private readonly route: GoogleFilesRoute;
	private readonly host: Host;
	private readonly context: Context;
	private readonly referenced = new Set<string>();
	private readonly files = new Map<string, { uri: string; expiresAt: number }>();
	private readonly denied = new Set<string>();
	private readonly claims = new Map<string, Set<string>>();
	private version = 0;

	get revision(): number {
		const now = this.host.now();
		for (const [key, file] of this.files) {
			if (file.expiresAt <= now) {
				this.files.delete(key);
				this.version++;
			}
		}
		return this.version;
	}

	constructor(route: GoogleFilesRoute, host: Host, context: Context) {
		this.route = route;
		this.host = host;
		this.context = context;
	}

	protect(messages: readonly PersistedMessage[]): void {
		for (const uri of this.uris(messages)) {
			this.referenced.add(uri);
		}
	}

	/** A second upload can outlast a file already selected for this request. */
	isCurrent(messages: readonly PersistedMessage[]): boolean {
		const now = this.host.now();
		const active = new Set([...this.files.values()].filter((file) => file.expiresAt > now).map((file) => file.uri));
		for (const uri of this.uris(messages)) {
			if (!this.referenced.has(uri) && !active.has(uri)) {
				return false;
			}
		}
		return true;
	}

	private *uris(messages: readonly PersistedMessage[]): Iterable<string> {
		for (const message of messages) {
			if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") {
				continue;
			}
			for (const part of message.content) {
				if ((part.type === "video" || part.type === "document") && part.source?.kind === "uri") {
					yield part.source.uri;
				}
			}
		}
	}

	onStored(thread: GoogleInteractionsThreadAnchor, uris: ReadonlySet<string>): void {
		for (const { uri, expiresAt } of this.files.values()) {
			if (!uris.has(uri)) {
				continue;
			}
			thread.filesExpireAt = Math.min(thread.filesExpireAt ?? Infinity, expiresAt);
			const hashes = this.claims.get(uri) ?? new Set<string>();
			hashes.add(thread.prefixHash);
			this.claims.set(uri, hashes);
		}
	}

	invalidate(name: string, chained: boolean): boolean {
		const uri = fileUri(name);
		// An explicit URI in the original transcript cannot be replaced from a local attachment.
		if (this.referenced.has(uri) || this.denied.has(uri)) {
			return false;
		}
		if (!chained && ![...this.files.values()].some((file) => file.uri === uri)) {
			return false;
		}
		this.denied.add(uri);
		this.version++;
		for (const [key, file] of this.files) {
			if (file.uri === uri) {
				this.files.delete(key);
			}
		}
		return true;
	}

	async commit(tx: Tx): Promise<void> {
		if (this.denied.size === 0 && this.claims.size === 0) {
			return;
		}
		const { entries } = await tx.doc(GoogleFilesLedgerDoc);
		for (const entry of Object.values(entries)) {
			if (
				entry.routeHash !== this.route.routeHash ||
				entry.authScopeHash !== this.route.authScopeHash ||
				entry.uri === undefined
			) {
				continue;
			}
			if (this.denied.has(entry.uri)) {
				entry.state = "denied";
			}
			const claims = this.claims.get(entry.uri);
			if (claims) {
				entry.threads = [...new Set([...(entry.threads ?? []), ...claims])];
			}
		}
	}

	async prepare(source: UploadSource): Promise<string | undefined> {
		const { routeHash, authScopeHash } = this.route;
		const { contentSha256, mimeType } = source;
		const key = digest([contentSha256, routeHash, authScopeHash, mimeType]);
		const known = this.files.get(key);
		if (known && known.expiresAt > this.host.now() && !this.denied.has(known.uri)) {
			return known.uri;
		}
		if (known) {
			this.files.delete(key);
			this.version++;
		}
		const ownerId = crypto.randomUUID();
		const identity = { key, contentSha256, routeHash, authScopeHash, mimeType, ownerId };
		let wait = 250;
		for (;;) {
			this.host.signal.throwIfAborted();
			const result = await this.change((entries) => {
				const now = this.host.now();
				for (const [id, entry] of Object.entries(entries)) {
					if (entry.expiresAt <= now || (entry.state === "uploading" && entry.leaseExpiresAt <= now)) {
						delete entries[id];
					}
				}
				const entry = Object.hasOwn(entries, key) ? entries[key] : undefined;
				if (entry?.state === "active" && entry.uri !== undefined && !this.denied.has(entry.uri)) {
					return { kind: "active", uri: entry.uri, expiresAt: entry.expiresAt } as const;
				}
				if (entry?.state === "uploading") {
					return { kind: "waiting", until: entry.leaseExpiresAt } as const;
				}
				entries[key] = {
					...identity,
					state: "uploading",
					leaseExpiresAt: now + LEASE_MS,
					expiresAt: now + FILE_LIFETIME_MS,
				};
				return { kind: "reserved" } as const;
			});
			if (result.kind === "active") {
				this.files.set(key, result);
				this.version++;
				return result.uri;
			}
			if (result.kind === "waiting") {
				await pause(Math.min(wait, Math.max(0, result.until - this.host.now())), this.host.signal);
				wait = Math.min(wait * 2, 5000);
				continue;
			}
			const file = await this.upload(source, key, ownerId);
			this.host.signal.throwIfAborted();
			const published = await this.change((entries) => {
				if (!Object.hasOwn(entries, key) || entries[key].ownerId !== ownerId) {
					return false;
				}
				if (file) {
					entries[key] = { ...identity, ...file, state: "active", leaseExpiresAt: 0 };
				} else {
					delete entries[key];
				}
				return true;
			});
			if (!published) {
				continue;
			}
			if (file) {
				this.files.set(key, file);
				this.version++;
			}
			return file?.uri;
		}
	}

	private async upload(source: UploadSource, key: string, ownerId: string) {
		const stop = new AbortController();
		const signal = AbortSignal.any([stop.signal, this.host.signal]);
		const renew = async () => {
			while (!signal.aborted) {
				await pause(LEASE_MS / 2, signal);
				await this.change((entries) => {
					const entry = Object.hasOwn(entries, key) ? entries[key] : undefined;
					if (entry?.ownerId !== ownerId) {
						stop.abort();
					} else {
						entry.leaseExpiresAt = this.host.now() + LEASE_MS;
					}
				});
			}
		};
		const renewal = renew().catch(() => stop.abort());
		try {
			return await uploadGoogleFile(this.route, source, signal, () => this.host.now());
		} catch {
			// Neither signed upload URLs nor arbitrary provider error bodies can enter model or session data.
			this.host.signal.throwIfAborted();
			return;
		} finally {
			stop.abort();
			await renewal;
		}
	}

	private async change<T>(edit: (entries: Ledger["entries"]) => T): Promise<T> {
		let result!: T;
		await this.host.commit(async (tx) => {
			result = edit((await tx.doc(GoogleFilesLedgerDoc)).entries);
			return;
		}, this.context);
		return result;
	}
}
