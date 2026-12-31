import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createChangeWorkingDirExtension } from "../../src/extensions/change-working-dir/index.ts";
import { createCodemodeHarness, resultText, run } from "./agent-session-codemode.test-support.ts";
import type { Harness } from "./harness.ts";

async function withDeletedLaunchDir(harness: Harness, exercise: (destination: string) => Promise<void>): Promise<void> {
	const launch = join(harness.tempDir, "launch");
	const destination = join(harness.tempDir, "destination");
	mkdirSync(launch);
	mkdirSync(destination);
	writeFileSync(join(destination, "marker.txt"), "hello from destination\n");
	await harness.session.bindExtensions({});
	await harness.session.prompt(`/cwd ${launch}`);
	expect(harness.session.executionCwd).toBe(realpathSync.native(launch));

	const originalCwd = process.cwd();
	process.chdir(launch);
	try {
		rmSync(launch, { recursive: true });
		expect(() => realpathSync.native(".")).toThrow(/ENOENT/);
		await exercise(destination);
	} finally {
		process.chdir(originalCwd);
	}
}

describe("codemode deleted launch worktree recovery", () => {
	it.each(["top-level", "nested"])("recovers through a %s change_dir", async (entryPoint) => {
		const harness = await createCodemodeHarness({
			initialActiveToolNames: ["codemode", "change_dir", "read", "bash"],
			extensionFactories: [createChangeWorkingDirExtension()],
		});
		await withDeletedLaunchDir(harness, async (destination) => {
			if (entryPoint === "top-level") {
				harness.setResponses([
					fauxAssistantMessage(fauxToolCall("change_dir", { path: destination }), { stopReason: "toolUse" }),
					fauxAssistantMessage("done"),
				]);
				await harness.session.prompt("move to destination");
			}
			const change =
				entryPoint === "nested" ? `await tools.change_dir({ path: ${JSON.stringify(destination)} });` : "";
			const result = await run(
				harness,
				`${change}
				const content = await tools.read({ path: "marker.txt" });
				const pwd = await tools.bash({ command: "pwd -P" });
				return { content: content.trim(), pwd: pwd.output.trim() };`,
			);
			expect(result.isError).toBe(false);
			expect(JSON.parse(resultText(result))).toEqual({
				content: "hello from destination",
				pwd: realpathSync.native(destination),
			});
		});
	});

	it("does not edit a matching file in the session root when the selected worktree is missing", async () => {
		const harness = await createCodemodeHarness({
			initialActiveToolNames: ["codemode", "change_dir", "edit"],
			extensionFactories: [createChangeWorkingDirExtension()],
		});
		const fallbackFile = join(harness.tempDir, "target.txt");
		writeFileSync(fallbackFile, "untouched\n");
		await withDeletedLaunchDir(harness, async () => {
			const result = await run(
				harness,
				'await tools.edit({ path: "target.txt", edits: [{ oldText: "untouched", newText: "mutated" }] });',
			);
			expect(result.isError).toBe(true);
			expect(resultText(result)).toContain("Working directory unavailable:");
			expect(readFileSync(fallbackFile, "utf8")).toBe("untouched\n");
		});
	});
});
