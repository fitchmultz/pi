import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isGemini4OrLaterModelId } from "@earendil-works/pi-ai/utils/model-operations";
import { getAgentDir, getHomeAgentDir } from "../config.ts";
import { atomicWriteFileSync } from "../utils/atomic-file.ts";
import { pathsEqual } from "../utils/paths.ts";

const FILE_NAME = "google-api.json";
export const GOOGLE_APIS = ["interactions", "generate-content"] as const;
type GoogleApi = (typeof GOOGLE_APIS)[number];

export function isGoogleApi(value: unknown): value is GoogleApi {
	return value === "interactions" || value === "generate-content";
}

async function readGoogleApi(path: string, signal?: AbortSignal): Promise<GoogleApi | undefined> {
	let raw: string;
	try {
		raw = await readFile(path, { encoding: "utf8", signal });
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
	const value: unknown = JSON.parse(raw);
	if (typeof value === "object" && value !== null && "api" in value && isGoogleApi(value.api)) {
		return value.api;
	}
	throw new Error(`${path} must set "api" to "interactions" or "generate-content".`);
}

/** A separately configured agent directory can pin a canary; otherwise read the device selection. */
export async function getGoogleApi(
	agentDir: string = getAgentDir(),
	signal?: AbortSignal,
): Promise<{ api: GoogleApi; source: "agent directory" | "device" } | undefined> {
	const globalDir = getHomeAgentDir();
	if (!pathsEqual(agentDir, globalDir)) {
		const api = await readGoogleApi(join(agentDir, FILE_NAME), signal);
		if (api !== undefined) {
			return { api, source: "agent directory" };
		}
	}
	const api = await readGoogleApi(join(globalDir, FILE_NAME), signal);
	if (api !== undefined) {
		return { api, source: "device" };
	}
}

/** Change the device selection atomically so other processes can read it on their next request. */
export function setGoogleApi(api: GoogleApi): void {
	const dir = getHomeAgentDir();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	atomicWriteFileSync(join(dir, FILE_NAME), `${JSON.stringify({ api })}\n`);
}

/** Route eligible Google conversation requests without mutating their saved model. */
export async function resolveRequestModel(
	model: Model<Api>,
	agentDir?: string,
	signal?: AbortSignal,
): Promise<Model<Api>> {
	if (
		model.provider !== "google" ||
		(model.api !== "google-interactions" &&
			!(model.api === "google-generative-ai" && isGemini4OrLaterModelId(model.id)))
	) {
		return model;
	}
	const selected = await getGoogleApi(agentDir, signal);
	if (!selected) {
		return model;
	}
	const api = selected.api === "interactions" ? "google-interactions" : "google-generative-ai";
	return api === model.api ? model : { ...model, api };
}
