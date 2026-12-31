import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

/** A directory removed when the current test finishes, even if an assertion fails. */
export async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	return directory;
}
