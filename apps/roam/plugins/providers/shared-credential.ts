// The coding agent's auth.json, on the server only. Settings and the catalog inspect a credential without resolving
// it. A request resolves its key or lets pi-ai refresh it under the same lock as FileAuthStorageBackend.

import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Credential, type CredentialStore, PluginError, type Provider } from "@earendil-works/pi-roam/v1";
import { createModels, lockFile, ModelsError } from "@earendil-works/pi-roam/v1/server";
import { parseConfigValue, resolveTemplate } from "./config-value.ts";
import { COMPATIBLE_TYPE, type ProviderTypeId, type RequestAuth } from "./contract.ts";
import { runKeyCommand } from "./key-commands.ts";
import { keyDigest } from "./key-source.ts";
import type { Route } from "./own.server.ts";
import { providersPlugin } from "./plugin.ts";
import { DEFAULT_ROUTE, sameRoute } from "./provider-config.ts";
import { NO_AMBIENT, needsSignIn, requestAuth } from "./stored-credential.ts";

/** Resolve in the server's home, at use time. A request keeps the same path through its refresh. */
export function authPath(home: string): string {
	const override = process.env.PI_CODING_AGENT_DIR;
	const dir = override === undefined || override === "" ? "~/.pi/agent" : override;
	return join(
		dir.replace(/^~(?=$|[/\\])/, () => home),
		"auth.json",
	);
}

/** The agent's login is never for a compatible endpoint or a destination configured in Roam. */
export function canShare(providerType: ProviderTypeId, route: Route): boolean {
	return providerType !== COMPATIBLE_TYPE && sameRoute(route, DEFAULT_ROUTE);
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function variables(value: unknown): value is Record<string, string> {
	return record(value) && Object.values(value).every((entry) => typeof entry === "string");
}

/** Keep other providers' entries verbatim, including ones from newer coding agents. */
function entries(path: string): Record<string, unknown> {
	const data: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
	if (!record(data)) {
		throw new Error("providers: invalid auth.json");
	}
	return data;
}

function credentialOf(value: unknown): Credential | undefined {
	if (!record(value)) {
		return undefined;
	}
	if (
		value.type === "oauth" &&
		typeof value.access === "string" &&
		typeof value.refresh === "string" &&
		typeof value.expires === "number" &&
		Number.isFinite(value.expires)
	) {
		return { ...value, type: "oauth", access: value.access, refresh: value.refresh, expires: value.expires };
	}
	if (value.type !== "api_key") {
		return undefined;
	}
	const { key, env } = value;
	if (key !== undefined && typeof key !== "string") {
		return undefined;
	}
	if (env !== undefined && !variables(env)) {
		return undefined;
	}
	if ((key === undefined || key === "") && env === undefined) {
		return undefined;
	}
	return { type: "api_key", key, env };
}

/** Absence or a broken file must not prevent another provider or a Vault sign-in from working. */
export function sharedCredential(path: string, providerId: string): Credential | undefined {
	try {
		return credentialOf(entries(path)[providerId]);
	} catch {
		return undefined;
	}
}

/** Bind an own catalog to its login, not to the file shared by all providers. */
export function sharedDigest(credential: Credential): string {
	return keyDigest(JSON.stringify(credential));
}

/** A server-local change signal per provider. Never give the file's keys or commands to a Chord member. */
export function sharedDigests(path: string): Record<string, string> {
	try {
		const digests: [string, string][] = [];
		for (const [id, entry] of Object.entries(entries(path))) {
			const credential = credentialOf(entry);
			if (credential) {
				digests.push([id, sharedDigest(credential)]);
			}
		}
		return Object.fromEntries(digests);
	} catch {
		return {};
	}
}

// FileAuthStorageBackend's 30-second stale window and bounded exponential backoff. On Windows, removing a lock can
// briefly leave the directory delete-pending. The caller can cancel the wait, but pi-ai finishes a rotation it started.
const STALE_MS = 30_000;

async function acquire(path: string, signal: AbortSignal | undefined, onCompromised: (error: Error) => void) {
	const deadline = Date.now() + STALE_MS;
	let eperm = 0;
	for (let retry = 0; ; retry++) {
		signal?.throwIfAborted();
		try {
			return await lockFile(path, { realpath: true, stale: STALE_MS, retries: 0, onCompromised });
		} catch (error) {
			const code = error instanceof Error && "code" in error ? error.code : undefined;
			const remaining = deadline - Date.now();
			const pending = code === "EPERM" && process.platform === "win32" && ++eperm <= 5;
			if (remaining <= 0 || (code !== "ELOCKED" && !pending)) {
				throw error;
			}
			const delay = Math.round(Math.min(10 * 2 ** retry, 1000) * (1 + Math.random()));
			await sleep(Math.min(delay, remaining), undefined, { signal });
		}
	}
}

/** Only refresh an existing login: never create an agent directory, replace a symlink, or write after losing the lock. */
async function modify(
	path: string,
	...[providerId, fn, options]: Parameters<CredentialStore["modify"]>
): Promise<Credential | undefined> {
	const target = realpathSync(path);
	let compromised: Error | undefined;
	const release = await acquire(target, options?.signal, (error) => {
		compromised = error;
	});
	try {
		options?.signal?.throwIfAborted();
		const data = entries(target);
		const current = credentialOf(data[providerId]);
		if (current?.type !== "oauth") {
			return current;
		}
		const next = await fn(current);
		if (compromised) {
			throw compromised;
		}
		options?.signal?.throwIfAborted();
		if (next === undefined) {
			return current;
		}
		const temporary = `${target}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, JSON.stringify({ ...data, [providerId]: next }, null, 2), {
				mode: 0o600,
				flag: "wx",
				flush: true,
			});
			renameSync(temporary, target);
		} finally {
			rmSync(temporary, { force: true });
		}
		return next;
	} finally {
		await release().catch(() => undefined);
	}
}

/** Only the selected provider, only for this request. No login, logout, ambient credentials, or Vault writes. */
export async function authorizeShared(home: string, pi: Provider, signal: AbortSignal): Promise<RequestAuth> {
	const path = authPath(home);
	const credential = sharedCredential(path, pi.id);
	if (!credential) {
		throw needsSignIn(pi.name);
	}
	const credentials: CredentialStore = {
		read: async () => {
			if (credential.type !== "api_key" || credential.key === undefined) {
				return credential;
			}
			const ref = parseConfigValue(credential.key);
			const resolved =
				ref.kind === "command"
					? await runKeyCommand(ref.command, signal)
					: resolveTemplate(ref.parts, (name) => {
							const scoped = credential.env?.[name];
							return scoped === undefined || scoped === "" ? process.env[name] : scoped;
						});
			return resolved.kind === "value" ? { ...credential, key: resolved.value } : undefined;
		},
		list: async () => [{ providerId: pi.id, type: credential.type }],
		modify: (...args) => modify(path, ...args),
		delete: async () => {
			throw new Error("providers: sign out in the coding agent");
		},
	};
	const models = createModels({ credentials, authContext: NO_AMBIENT });
	models.setProvider(pi);
	try {
		const result = await models.getAuth(pi.id, { signal });
		if (result) {
			return requestAuth(result);
		}
	} catch (error) {
		signal.throwIfAborted();
		if (!(error instanceof ModelsError && error.code === "oauth")) {
			throw new PluginError(providersPlugin.id("auth-failed"), `providers: ${pi.name} could not read auth.json`);
		}
	}
	throw needsSignIn(pi.name);
}
