// The mention picker's plugin, installed outside the prompt plugin's own folder.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComponentServer } from "../../../test/component-server.ts";
import { server as homeService } from "./home-service.ts";
import { writeContributorPlugin } from "./skill-contributor.ts";

export async function server(): Promise<ComponentServer> {
	const dir = await mkdtemp(join(tmpdir(), "pi-roam-skills-"));
	try {
		await writeContributorPlugin(dir, [
			{
				id: "song",
				text: "---\nname: lyrics\ndescription: Write lyrics.\ndisable-model-invocation: true\n---\nWrite a song.",
			},
			{ id: "guide", text: "---\ndescription: Read the guide.\n---\n" },
			{ id: "review", text: "---\ndescription: Plugin review.\n---\n" },
			{ id: "commit", text: "---\ndescription: Plugin commit.\n---\n" },
		]);
		const home = await homeService();
		return {
			...home,
			options: { plugins: [dir] },
			close: async () => {
				await Promise.all([home.close?.(), rm(dir, { recursive: true, force: true })]);
			},
		};
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
}
