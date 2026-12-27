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

type VertexAuth = { addAuthHeaders(headers: Headers, url?: string): Promise<void> };

// Keep only the SDK's GoogleAuth owner, never a client's fetch closure, headers or stream.
interface CachedAdc {
	project?: string;
	location?: string;
	quotaProject?: string;
	keyFilename?: string;
	file: string;
	digest: string;
	auth: VertexAuth;
}
let lastAdc: CachedAdc | undefined;

class VertexAdcClient extends GenerateContentClient {
	constructor(options: GoogleGenAIOptions) {
		super(options);
		const { clientOptions } = this.apiClient;
		const auth = clientOptions.auth;
		clientOptions.auth = {
			async addAuthHeaders(headers, url) {
				const adc = await fileAdc(options, auth);
				// Resolve once per client, including retries and continuation hops. GoogleAuth
				// owns access-token refresh and authorization for each request URL.
				clientOptions.auth = adc?.auth ?? auth;
				await clientOptions.auth.addAuthHeaders(headers, url);
				if (adc) lastAdc = adc;
			},
		};
	}
}

async function fileAdc(options: GoogleGenAIOptions, auth: VertexAuth): Promise<CachedAdc | undefined> {
	// Only the Node SDK exposes a GoogleAuth instance on its auth adapter. Leave other
	// implementations on their own discovery path, including when that binding changes.
	if (typeof process === "undefined" || !("googleAuth" in auth)) return undefined;
	const googleAuth = auth.googleAuth;
	if (
		!googleAuth ||
		typeof googleAuth !== "object" ||
		!("fromJSON" in googleAuth) ||
		typeof googleAuth.fromJSON !== "function" ||
		!("cachedCredential" in googleAuth) ||
		!("jsonContent" in googleAuth)
	)
		return undefined;
	const fs = process.getBuiltinModule?.("node:fs/promises");
	const path = process.getBuiltinModule?.("node:path");
	const crypto = process.getBuiltinModule?.("node:crypto");
	if (!fs || !path || !crypto) return undefined;
	// Mirror google-auth-library's file precedence. Metadata and external accounts can
	// change identity independently of a local file, so never cache them here.
	const env = process.env;
	const root = process.platform === "win32" ? env.APPDATA : env.HOME && path.join(env.HOME, ".config");
	const keyFilename = options.googleAuthOptions?.keyFilename;
	const filename =
		keyFilename ||
		env.GOOGLE_APPLICATION_CREDENTIALS ||
		env.google_application_credentials ||
		(root && path.join(root, "gcloud", "application_default_credentials.json"));
	if (!filename) return undefined;
	try {
		const file = path.resolve(filename);
		if (!(await fs.stat(file)).isFile()) return undefined;
		// Bind the cache key and GoogleAuth to the same bytes. Reopening by path after
		// fingerprinting would permit a symlink to switch accounts and back mid-call.
		const bytes = await fs.readFile(file);
		const digest = crypto.createHash("sha256").update(bytes).digest("hex");
		const { project, location } = options;
		// Only default discovery (not an explicit keyFilename) applies this override.
		const quotaProject = keyFilename ? undefined : env.GOOGLE_CLOUD_QUOTA_PROJECT;
		if (
			lastAdc &&
			lastAdc.project === project &&
			lastAdc.location === location &&
			lastAdc.quotaProject === quotaProject &&
			lastAdc.keyFilename === keyFilename &&
			lastAdc.file === file &&
			lastAdc.digest === digest
		)
			return lastAdc;
		const config: unknown = JSON.parse(bytes.toString("utf8"));
		if (
			!config ||
			typeof config !== "object" ||
			!("type" in config) ||
			(config.type !== "authorized_user" && config.type !== "service_account")
		)
			return undefined;
		const credentials = quotaProject ? { ...config, quota_project_id: quotaProject } : config;
		googleAuth.cachedCredential = googleAuth.fromJSON(credentials);
		googleAuth.jsonContent = credentials;
		return { project, location, quotaProject, keyFilename, file, digest, auth };
	} catch {
		// Preserve the SDK's errors for missing, unreadable or malformed credentials.
		return undefined;
	}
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
