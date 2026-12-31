import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { beforeEach, onTestFinished } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";

export function useToolDirectory(setUp: (cwd: string) => void | Promise<void>): void {
	beforeEach((context) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-tools-test-"));
		context.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		return setUp(dir);
	});
}

export function getTextOutput(result: Pick<AgentToolResult<unknown>, "content">): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

export async function createToolContext(cwd: string, model?: Model<Api>): Promise<ExtensionToolContext> {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	onTestFinished(() => runtime.dispose());
	const runner = new ExtensionRunner(
		[],
		createExtensionRuntime(),
		cwd,
		SessionManager.inMemory(cwd),
		new ModelRegistry(runtime),
	);
	const context = runner.createToolContext("tools-test", undefined);
	if (model) {
		Object.defineProperty(context, "model", { value: model });
	}
	return context;
}
