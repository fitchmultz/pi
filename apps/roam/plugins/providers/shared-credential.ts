// The coding agent's auth.json, on the server only. Settings and the catalog inspect a credential without resolving
// it. A request resolves its key or lets pi-ai refresh it under the same lock as FileAuthStorageBackend.

import { randomUUID } from "node:crypto";
import {
	accessSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type AuthContext,
	type Credential,
	type CredentialStore,
	PluginError,
	type Provider,
} from "@earendil-works/pi-roam/v1";
import { createModels, lockFile, ModelsError } from "@earendil-works/pi-roam/v1/server";
import { parseConfigValue, variablesOf } from "./config-value.ts";
import { COMPATIBLE_TYPE, type ProviderTypeId, type RequestAuth } from "./contract.ts";
import { keyDigest } from "./key-source.ts";
import type { EffectiveSetup, Route } from "./own.server.ts";
import { providersPlugin } from "./plugin.ts";
import { DEFAULT_ROUTE, sameRoute } from "./provider-config.ts";
import type { ValueOutcome } from "./provider-request.ts";
import { needsSignIn, requestAuth } from "./stored-credential.ts";

/** Resolve in the server's home, at use time. A request keeps the same path through its refresh. */
export function authPath(home: string): string {
	const override = process.env.PI_CODING_AGENT_DIR;
	const dir = override === undefined || override === "" ? "~/.pi/agent" : override;
	return join(
		dir.replace(/^~(?=$|[/\\])/, () => home),
		"auth.json",
	);
}

/** Only the named models.json account, never an added account, compatible endpoint or custom route. */
export function canShare(providerType: ProviderTypeId, setup: EffectiveSetup): boolean {
	if (setup.kind !== "file" || providerType === COMPATIBLE_TYPE) {
		return false;
	}
	const { defaultApis, defaultBaseUrl } = setup;
	const route = nativeRoute(setup.route, defaultApis);
	return (
		sameRoute(route, DEFAULT_ROUTE) ||
		(defaultBaseUrl !== undefined &&
			sameRoute({ ...route, baseUrl: route.baseUrl ?? defaultBaseUrl }, { baseUrl: defaultBaseUrl, models: [] }))
	);
}

/**
 * `route` with the provider's own APIs left as the default: explicitly naming an API the provider implements is no
 * reroute, while another API or any other address stays to be compared.
 */
function nativeRoute(route: Route, defaultApis: readonly string[] | undefined): Route {
	const native = new Set(defaultApis ?? []);
	return {
		...(route.baseUrl === undefined ? {} : { baseUrl: route.baseUrl }),
		...(route.api === undefined || native.has(route.api) ? {} : { api: route.api }),
		models: route.models.map((model) => ({
			model: model.model,
			...(model.baseUrl === undefined ? {} : { baseUrl: model.baseUrl }),
			...(model.api === undefined || native.has(model.api) ? {} : { api: model.api }),
		})),
	};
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

/** Every recognized login in `path`, from one read; absence or a broken file gives none. */
export function sharedCredentials(path: string): Record<string, Credential> {
	try {
		const credentials: [string, Credential][] = [];
		for (const [providerId, entry] of Object.entries(entries(path))) {
			const credential = credentialOf(entry);
			if (credential) {
				credentials.push([providerId, credential]);
			}
		}
		return Object.fromEntries(credentials);
	} catch {
		return {};
	}
}

/** Bind an own catalog to its login, not to the file shared by all providers. */
export function sharedDigest(credential: Credential): string {
	return keyDigest(JSON.stringify(credential));
}

/** A credential's provider-scoped environment, when it carries one. */
export function sharedEnv(credential: Credential): Readonly<Record<string, string>> {
	if (credential.type === "api_key") {
		return credential.env ?? {};
	}
	return variables(credential.env) ? credential.env : {};
}

/** The scoped value for `name`, or none when absent or empty (coding-agent's env precedence). */
export function sharedEnvValue(env: Readonly<Record<string, string>>, name: string): string | undefined {
	const value = Object.hasOwn(env, name) ? env[name] : undefined;
	return value === "" ? undefined : value;
}

/** A server-local change signal and the variable names to follow. No key, command or environment values. */
export function sharedDigests(path: string): Record<string, { digest: string; variables: string[] }> {
	try {
		const digests: [string, { digest: string; variables: string[] }][] = [];
		for (const [id, entry] of Object.entries(entries(path))) {
			const credential = credentialOf(entry);
			if (credential) {
				const credentialEnv = sharedEnv(credential);
				const names =
					credential.type === "api_key" && credential.key !== undefined
						? variablesOf(parseConfigValue(credential.key)).filter(
								(name) => sharedEnvValue(credentialEnv, name) === undefined,
							)
						: [];
				digests.push([id, { digest: sharedDigest(credential), variables: names }]);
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

/** Create a file only for an explicit sign-in. Do not overwrite a file that exists but cannot be read. */
export async function signInShared(
	path: string,
	provider: ProviderTypeId,
	value: unknown,
	check: () => void,
	signal?: AbortSignal,
): Promise<void> {
	const credential = credentialOf(value);
	if (!credential) {
		throw new Error("providers: invalid sign-in");
	}
	signal?.throwIfAborted();
	check();
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	try {
		writeFileSync(path, "{}", { mode: 0o600, flag: "wx" });
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
			throw error;
		}
	}
	await modify(path, provider, async () => credential, { signal }, check);
}

/**
 * The coding agent's own resolution context for a shared login: process environment plus the existence of the file a
 * stored credential names (Vertex ADC, for example). Separate Roam accounts never use it.
 */
export function sharedAuthContext(home: string): AuthContext {
	return {
		env: async (name: string): Promise<string | undefined> => {
			const value = process.env[name];
			return value !== undefined && value.trim() !== "" ? value : undefined;
		},
		fileExists: async (path: string): Promise<boolean> => {
			try {
				accessSync(atHome(path, home));
				return true;
			} catch {
				return false;
			}
		},
	};
}

/** `path` with a leading `~` in `home`. */
function atHome(path: string, home: string): string {
	return path.replace(/^~(?=$|[/\\])/, () => home);
}

/** A file path's state as a string for comparing snapshots (`missing` when absent). */
export function sharedFileSignature(path: string): string {
	try {
		const stat = statSync(path);
		return `${path}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
	} catch {
		return `${path}:missing`;
	}
}

/** The combined snapshot of `files` (order kept). */
export function sharedFilesSignature(files: readonly string[]): string {
	return files.map(sharedFileSignature).join("|");
}

/**
 * Whether `credential` resolves in `home`'s coding-agent context without running a key command, and the files that
 * resolution inspected: env-only logins (Vertex ADC, Bedrock's credential chain) need this to report a real status
 * before a request runs and to follow external credential files.
 */
export async function sharedCheck(
	home: string,
	pi: Provider,
	credential: Credential,
	signal: AbortSignal,
): Promise<{ readonly usable: boolean; readonly files: readonly string[]; readonly signature: string }> {
	if (credential.type !== "api_key") {
		return { usable: pi.auth.oauth !== undefined, files: [], signature: "" };
	}
	const apiKey = pi.auth.apiKey;
	if (!apiKey) {
		return { usable: false, files: [], signature: "" };
	}
	if (credential.key !== undefined && credential.key !== "") {
		return { usable: true, files: [], signature: "" };
	}
	const base = sharedAuthContext(home);
	const signatures = new Map<string, string>();
	const ctx = {
		env: (name: string) => base.env(name),
		fileExists: async (path: string) => {
			const resolved = atHome(path, home);
			signatures.set(resolved, sharedFileSignature(resolved));
			return base.fileExists(path);
		},
	};
	const inspected = () => ({
		files: [...signatures.keys()],
		signature: [...signatures.values()].join("|"),
	});
	try {
		const check = apiKey.check
			? await apiKey.check({ ctx, credential, signal })
			: await apiKey.resolve({ ctx, credential, signal });
		return { usable: check !== undefined, ...inspected() };
	} catch {
		return { usable: false, ...inspected() };
	}
}

/** Never replace a symlink, write after losing the lock, or resurrect a login removed before a refresh. */
async function modify(
	path: string,
	providerId: string,
	fn: Parameters<CredentialStore["modify"]>[1],
	options?: Parameters<CredentialStore["modify"]>[2],
	signIn?: () => void,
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
		if (!signIn && current?.type !== "oauth") {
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
		signIn?.();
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
export async function authorizeShared(
	home: string,
	pi: Provider,
	signal: AbortSignal,
	resolve: (key: string, variable: (name: string) => string | undefined) => Promise<ValueOutcome>,
): Promise<
	| {
			readonly kind: "auth";
			readonly auth: RequestAuth;
			readonly digest: string;
			readonly env: Readonly<Record<string, string>>;
	  }
	| Extract<ValueOutcome, { kind: "problem" }>
> {
	const path = authPath(home);
	const credential = sharedCredential(path, pi.id);
	if (!credential) {
		throw needsSignIn(pi.name);
	}
	let selected = credential;
	let resolved = credential;
	const credentialEnv = sharedEnv(credential);
	if (credential.type === "api_key" && credential.key !== undefined && credential.key !== "") {
		// Match the coding agent's scoped and process environment before consulting Roam's login shell.
		const result = await resolve(credential.key, (name) => sharedEnvValue(credentialEnv, name) ?? process.env[name]);
		if (result.kind === "problem") {
			return result;
		}
		resolved = { ...credential, key: result.value };
	}
	const credentials: CredentialStore = {
		read: async () => resolved,
		list: async () => [{ providerId: pi.id, type: credential.type }],
		modify: async (...args) => {
			const result = await modify(path, ...args);
			if (result) {
				selected = result;
			}
			return result;
		},
		delete: async () => {
			throw new Error("providers: sign out in the coding agent");
		},
	};
	const models = createModels({ credentials, authContext: sharedAuthContext(home) });
	models.setProvider(pi);
	try {
		const result = await models.getAuth(pi.id, { signal });
		if (result) {
			return {
				kind: "auth",
				auth: requestAuth(result),
				digest: sharedDigest(selected),
				env: { ...sharedEnv(selected), ...result.env },
			};
		}
	} catch (error) {
		signal.throwIfAborted();
		if (!(error instanceof ModelsError && error.code === "oauth")) {
			throw new PluginError(providersPlugin.id("auth-failed"), `providers: ${pi.name} could not read auth.json`);
		}
	}
	throw needsSignIn(pi.name);
}
