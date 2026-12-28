// A file-backed model provider for component tests: writes the Pi's `models.json` entry and answers its provider id
// once the keeper applied it.

import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { builtInModelProviders, CompatibleKind, type ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { ServerRuntime, Things, thingIdFor } from "@earendil-works/pi-roam/v1/server";
import { caseServer } from "@earendil-works/pi-roam/v1/testing";

/**
 * Writes the Pi's models.json with `providers` (`undefined`: no such file), and waits until the keeper applied it: each
 * entry named as a built-in provider is that provider, kept, in Pi. Answers entry `name`'s provider.
 */
export async function modelsJson(providers: object | undefined, name: string): Promise<ProviderId> {
	const { host, dataDir } = caseServer();
	const path = join(dataDir, "models.json");
	if (providers === undefined) {
		await rm(path, { force: true });
	} else {
		await writeFile(path, JSON.stringify({ providers }));
	}
	const { config } = (await host.registry(ServerRuntime, context)).value;
	if (!(await config.check(context)).checked) {
		throw new Error("models.json: its keeper didn't report");
	}
	const pi = await (await host.get(Things, {}, context)).pi({}, context);
	const Kind = builtInModelProviders().find((each) => each.name === `pi.providers.${name}`) ?? CompatibleKind;
	return thingIdFor(pi, Kind, name) as ProviderId;
}

/** Writes a file-backed Pi provider entry and returns its provider id. */
export async function fileBackedProvider(name: string): Promise<ProviderId> {
	return modelsJson({ [name]: { apiKey: "sk-file" } }, name);
}
