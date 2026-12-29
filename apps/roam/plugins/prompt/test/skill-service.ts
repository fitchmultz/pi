// Plugins contributing skills for the mention picker and Settings, one on the worker alone.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComponentServer } from "../../../test/component-server.ts";
import { server as homeService } from "./home-service.ts";
import { writeContributorPlugin } from "./skill-contributor.ts";

export async function server(): Promise<ComponentServer> {
	const dir = await mkdtemp(join(tmpdir(), "pi-roam-skills-"));
	try {
		const bundled = join(dir, "bundled");
		const session = join(dir, "session-only");
		await writeContributorPlugin(bundled, [
			{
				id: "song",
				text: "---\nname: lyrics\ndescription: Write lyrics.\ndisable-model-invocation: true\n---\nWrite a song.",
			},
			{ id: "guide", text: "---\ndescription: Read the guide.\n---\n" },
			{ id: "review", text: "---\ndescription: Plugin review.\n---\n" },
			{ id: "commit", text: "---\ndescription: Plugin commit.\n---\n" },
			{
				id: "long",
				text: `---\nname: ${"x".repeat(201)}\ndescription: A long name.\ndisable-model-invocation: true\n---\n`,
			},
		]);
		await writeContributorPlugin(
			session,
			[{ id: "walkthrough", text: "---\ndescription: Walk through the session.\n---\n" }],
			{ name: "acme.session-skills", title: "Session Tools", workerOnly: true },
		);
		const home = await homeService();
		return {
			...home,
			options: { plugins: [bundled, session] },
			close: async () => {
				await Promise.all([home.close?.(), rm(dir, { recursive: true, force: true })]);
			},
		};
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
}
