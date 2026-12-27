import { type GoogleGenAI, type GoogleGenAIOptions, type HttpOptions, ResourceScope } from "@google/genai";
import type {
	FetchFunction,
	Model,
	ProviderEnv,
	ProviderHeaders,
	SimpleStreamOptions,
	StreamFunction,
	TranscriptContext,
} from "../types.ts";
import type { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { providerHeadersToRecord } from "../utils/headers.ts";
import { type ClientIdentity, getIdentityHeaders } from "../utils/identity.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";
import { GenerateContentClient } from "./google-generate-content-stream.ts";
import { type GoogleOptions, getGoogleBudget, resolveGoogleSimpleThinking, streamGoogle } from "./google-shared.ts";
import { buildBaseOptions } from "./simple-options.ts";

export interface GoogleVertexOptions extends GoogleOptions {
	project?: string;
	location?: string;
}

const API_VERSION = "v1";
const GCP_VERTEX_CREDENTIALS_MARKER = "gcp-vertex-credentials";

export const stream: StreamFunction<"google-vertex", GoogleVertexOptions> = (
	model: Model<"google-vertex">,
	context: TranscriptContext,
	options?: GoogleVertexOptions,
): AssistantMessageEventStream =>
	streamGoogle("google-vertex", model, context, options, (fetch) => {
		const apiKey = resolveApiKey(options);
		// Create the client using either a Vertex API key, if provided, or ADC with project and location
		return apiKey
			? createClientWithApiKey(model, apiKey, options?.headers, options?.identity, fetch)
			: createClient(
					model,
					resolveProject(options),
					resolveLocation(options),
					options?.headers,
					options?.env,
					options?.identity,
					fetch,
				);
	});

export const streamSimple: StreamFunction<"google-vertex", SimpleStreamOptions> = (
	model: Model<"google-vertex">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const base = {
		...buildBaseOptions(model, context, options, undefined),
		toolChoice: options?.toolChoice,
	} satisfies GoogleVertexOptions;
	return stream(model, context, {
		...base,
		thinking: resolveGoogleSimpleThinking(
			model,
			options?.reasoning,
			(level) => getGoogleBudget(model, level, options?.thinkingBudgets),
			options?.thinkingDisplay,
		),
	} satisfies GoogleVertexOptions);
};

function createClient(
	model: Model<"google-vertex">,
	project: string,
	location: string,
	optionsHeaders?: ProviderHeaders,
	env?: ProviderEnv,
	identity?: ClientIdentity,
	fetch?: FetchFunction,
): GoogleGenAI {
	const googleAuthOptions = buildGoogleAuthOptions(env);
	return new VertexAdcClient({
		vertexai: true,
		project,
		location,
		apiVersion: API_VERSION,
		...(googleAuthOptions ? { googleAuthOptions } : {}),
		httpOptions: buildHttpOptions(model, optionsHeaders, identity, fetch),
	});
}

// Only retain the SDK's GoogleAuth owner, never a client's fetch closure, headers, or stream. A fresh
// transport also respects changes to the SDK's process-wide setDefaultBaseUrls between requests.
interface AdcSource {
	project?: string;
	location?: string;
	quotaProject?: string;
	keyFilename?: string;
	file: string;
	dev: bigint;
	ino: bigint;
	size: bigint;
	ctimeNs: bigint;
	mtimeNs: bigint;
}

let lastAdc: { source: AdcSource; auth: { addAuthHeaders(headers: Headers, url?: string): Promise<void> } } | undefined;

class VertexAdcClient extends GenerateContentClient {
	constructor(options: GoogleGenAIOptions) {
		super(options);
		const { clientOptions } = this.apiClient;
		const auth = clientOptions.auth;
		clientOptions.auth = {
			async addAuthHeaders(headers, url) {
				const source = await adcSource(options);
				const current = source && lastAdc && sameAdc(source, lastAdc.source) ? lastAdc.auth : auth;
				// Resolve once per client, as before, including retries and continuation hops.
				clientOptions.auth = current;
				// GoogleAuth, not Pi, owns access-token refresh and authorization for this URL.
				await current.addAuthHeaders(headers, url);
				if (source && current === auth) {
					// GoogleAuth opens the file itself, after our lookup. A rotation during that
					// interval must not associate the new credential with the old file.
					const after = await adcSource(options);
					if (after && sameAdc(source, after)) lastAdc = { source, auth };
				}
			},
		};
	}
}

function sameAdc(a: AdcSource, b: AdcSource): boolean {
	return (
		a.project === b.project &&
		a.location === b.location &&
		a.keyFilename === b.keyFilename &&
		a.quotaProject === b.quotaProject &&
		a.file === b.file &&
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.ctimeNs === b.ctimeNs &&
		a.mtimeNs === b.mtimeNs
	);
}

async function adcSource(options: GoogleGenAIOptions): Promise<AdcSource | undefined> {
	if (typeof process === "undefined") return undefined;
	const fs = process.getBuiltinModule?.("node:fs/promises");
	const path = process.getBuiltinModule?.("node:path");
	if (!fs || !path) return undefined;
	// Mirror google-auth-library's file precedence. Metadata and external account sources can
	// change identity independently of a local file, so leave those to normal SDK discovery.
	const env = process.env;
	const root = process.platform === "win32" ? env.APPDATA : env.HOME && path.join(env.HOME, ".config");
	const filename =
		options.googleAuthOptions?.keyFilename ||
		env.GOOGLE_APPLICATION_CREDENTIALS ||
		env.google_application_credentials ||
		(root && path.join(root, "gcloud", "application_default_credentials.json"));
	if (!filename) return undefined;
	try {
		const file = path.resolve(filename);
		const stat = await fs.stat(file, { bigint: true });
		if (!stat.isFile()) return undefined;
		const { dev, ino, size, ctimeNs, mtimeNs } = stat;
		const { project, location } = options;
		const keyFilename = options.googleAuthOptions?.keyFilename;
		const quotaProject = env.GOOGLE_CLOUD_QUOTA_PROJECT;
		const source = { project, location, quotaProject, keyFilename, file, dev, ino, size, ctimeNs, mtimeNs };
		if (lastAdc && sameAdc(source, lastAdc.source)) return source;
		const config: unknown = JSON.parse(await fs.readFile(file, "utf8"));
		if (
			config &&
			typeof config === "object" &&
			"type" in config &&
			(config.type === "authorized_user" || config.type === "service_account")
		) {
			return source;
		}
	} catch {
		// Preserve the SDK's errors for missing, unreadable or malformed credentials.
	}
	return undefined;
}

function createClientWithApiKey(
	model: Model<"google-vertex">,
	apiKey: string,
	optionsHeaders?: ProviderHeaders,
	identity?: ClientIdentity,
	fetch?: FetchFunction,
): GoogleGenAI {
	return new GenerateContentClient({
		vertexai: true,
		apiKey,
		apiVersion: API_VERSION,
		httpOptions: buildHttpOptions(model, optionsHeaders, identity, fetch),
	});
}

function buildHttpOptions(
	model: Model<"google-vertex">,
	optionsHeaders?: ProviderHeaders,
	identity?: ClientIdentity,
	fetch?: FetchFunction,
): HttpOptions {
	// Always pass fetch: without one, @google/genai adds a per-request dispatcher that disables
	// undici's header and body timeouts, bypassing the idle timeouts of the global dispatcher.
	const httpOptions: HttpOptions = { fetch: fetch ?? globalThis.fetch };
	const baseUrl = resolveCustomBaseUrl(model.baseUrl);
	if (baseUrl) {
		httpOptions.baseUrl = baseUrl;
		httpOptions.baseUrlResourceScope = ResourceScope.COLLECTION;
		if (baseUrlIncludesApiVersion(baseUrl)) {
			httpOptions.apiVersion = "";
		}
	}

	const headers = providerHeadersToRecord(getIdentityHeaders(model, identity), model.headers, optionsHeaders);
	if (headers) {
		httpOptions.headers = headers;
	}

	return httpOptions;
}

function resolveCustomBaseUrl(baseUrl: string): string | undefined {
	const trimmed = baseUrl.trim();
	if (!trimmed || trimmed.includes("{location}")) {
		return undefined;
	}
	return trimmed;
}

function baseUrlIncludesApiVersion(baseUrl: string): boolean {
	try {
		const url = new URL(baseUrl);
		return url.pathname.split("/").some((part) => /^v\d+(?:beta\d*)?$/.test(part));
	} catch {
		return /(?:^|\/)v\d+(?:beta\d*)?(?:\/|$)/.test(baseUrl);
	}
}

function buildGoogleAuthOptions(env?: ProviderEnv): { keyFilename: string } | undefined {
	const keyFilename = getProviderEnvValue("GOOGLE_APPLICATION_CREDENTIALS", env);
	return keyFilename ? { keyFilename } : undefined;
}

function resolveApiKey(options?: GoogleVertexOptions): string | undefined {
	const apiKey = options?.apiKey?.trim();
	if (!apiKey || apiKey === GCP_VERTEX_CREDENTIALS_MARKER || isPlaceholderApiKey(apiKey)) {
		return undefined;
	}
	return apiKey;
}

function isPlaceholderApiKey(apiKey: string): boolean {
	return /^<[^>]+>$/.test(apiKey);
}

function resolveProject(options?: GoogleVertexOptions): string {
	const project =
		options?.project ||
		getProviderEnvValue("GOOGLE_CLOUD_PROJECT", options?.env) ||
		getProviderEnvValue("GCLOUD_PROJECT", options?.env);
	if (!project) {
		throw new Error(
			"Vertex AI requires a project ID. Set GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT or pass project in options.",
		);
	}
	return project;
}

function resolveLocation(options?: GoogleVertexOptions): string {
	const location = options?.location || getProviderEnvValue("GOOGLE_CLOUD_LOCATION", options?.env);
	if (!location) {
		throw new Error("Vertex AI requires a location. Set GOOGLE_CLOUD_LOCATION or pass location in options.");
	}
	return location;
}
