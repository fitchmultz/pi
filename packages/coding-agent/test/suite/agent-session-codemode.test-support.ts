import { readFileSync, rmSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolResultMessage, Usage } from "@earendil-works/pi-ai/compat";
import { expect, onTestFinished } from "vitest";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createHarness, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

export const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

export function usage(input: number, cost: number): Usage {
	return {
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

export function codemodeResult(harness: Harness): ToolResultMessage {
	return getToolResult(harness, "codemode");
}

/** The output after the script header, which is checked on the way. */
export function resultText(message: ToolResultMessage): string {
	const [header, ...items] = message.content;
	expect(header.type).toBe("text");
	expect(header.type === "text" ? header.text : undefined).toMatch(
		/^Script (completed|failed)\nWall time \d+\.\d seconds\nOutput:\n$/,
	);
	return items.map((block) => (block.type === "text" ? block.text : `<${block.type}>`)).join("\n");
}

const TINY_PNG_LABEL = /^\[Image saved to (\S+\.png) \(image\/png, \d+B\)\]$/;

/**
 * Replace the `[Image saved to ...]` labels in `text` with `<saved>` after checking that each file
 * holds the expected PNG, and remove the files.
 */
export function checkSavedImages(text: string, expected = TINY_PNG_BASE64): string {
	return text
		.split("\n")
		.map((line) => {
			const path = TINY_PNG_LABEL.exec(line)?.[1];
			if (path === undefined) {
				return line;
			}
			try {
				expect(readFileSync(path).toString("base64")).toBe(expected);
			} finally {
				rmSync(path, { force: true });
			}
			return "<saved>";
		})
		.join("\n");
}

export async function createCodemodeHarness(options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness({
		...options,
		initialActiveToolNames: options.initialActiveToolNames ?? ["codemode"],
		extensionFactories: [createCodemodeExtension(), ...(options.extensionFactories ?? [])],
	});
	onTestFinished(harness.cleanup);
	return harness;
}

export async function run(harness: Harness, code: string): Promise<ToolResultMessage> {
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await harness.session.prompt("go");
	return codemodeResult(harness);
}
