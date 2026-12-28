// A file-backed model provider for component tests: writes the Pi's `models.json` entry and answers its provider id
// once the keeper applied it.

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { builtInModelProviders, CompatibleKind, type ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { ServerRuntime, Things, thingIdFor } from "@earendil-works/pi-roam/v1/server";
import { caseServer } from "@earendil-works/pi-roam/v1/testing";

/** Writes a file-backed Pi provider entry and returns its provider id. */
export async function fileBackedProvider(name: string): Promise<ProviderId> {
	const { host, dataDir } = caseServer();
	await writeFile(join(dataDir, "models.json"), JSON.stringify({ providers: { [name]: { apiKey: "sk-file" } } }));
	const { config } = (await host.registry(ServerRuntime, context)).value;
	if (!(await config.check(context)).checked) {
		throw new Error("models.json: its keeper didn't report");
	}
	const pi = await (await host.get(Things, {}, context)).pi({}, context);
	const Kind = builtInModelProviders().find((each) => each.name === `pi.providers.${name}`) ?? CompatibleKind;
	return thingIdFor(pi, Kind, name) as ProviderId;
}
