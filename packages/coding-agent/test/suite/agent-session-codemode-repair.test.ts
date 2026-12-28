import { rmSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { CODEMODE_BACKGROUND_COMPLETION_TYPE, createCodemodeTool } from "../../src/extensions/codemode/tool.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

function repairId(result: unknown): string {
	const line = getMessageText(result)
		.split("\n")
		.find((entry) => entry.startsWith("// @repair: "));
	if (line === undefined) {
		throw new Error(`Missing repair instruction: ${getMessageText(result)}`);
	}
	const parsed: unknown = JSON.parse(line.slice("// @repair: ".length));
	if (typeof parsed !== "object" || parsed === null || !("id" in parsed) || typeof parsed.id !== "string") {
		throw new Error(`Invalid repair instruction: ${line}`);
	}
	return parsed.id;
}

function outputPathField(details: unknown, key: "fullOutputPath" | "omittedOutputPath"): string | undefined {
	if (typeof details !== "object" || details === null || !(key in details)) {
		return undefined;
	}
	const value: unknown = Reflect.get(details, key);
	return typeof value === "string" ? value : undefined;
}

function repair(id: string, oldText: string, newText: string): string {
	return `// @repair: ${JSON.stringify({ id, oldText, newText })}`;
}

describe("Codemode parse repair (PIF-418)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	async function setup() {
		const effect = vi.fn<() => void>();
		const h = await createHarness({
			initialActiveToolNames: ["codemode", "effect"],
			extensionFactories: [
				createCodemodeExtension({ hostWaits: true }),
				(pi) => {
					pi.registerTool({
						name: "effect",
						label: "Effect",
						description: "Record a side effect",
						parameters: Type.Object({}),
						async execute() {
							effect();
							return { content: [], details: undefined };
						},
					});
				},
			],
		});
		harnesses.push(h);
		async function run(code: string) {
			h.setResponses([
				fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
				fauxAssistantMessage("after completion"),
			]);
			await h.session.prompt("go");
			return getToolResult(h, "codemode");
		}
		return { h, run, effect };
	}

	const script = 'await tools.effect({});\nconst s = "aaa";\nreturn s + ;';

	it("runs a corrected multiline script once, issuing a fresh handle if the correction still fails to parse", async () => {
		const { run, effect } = await setup();
		const failure = await run(script);
		expect(failure.isError).toBe(true);
		expect(getMessageText(failure)).toContain("SyntaxError");
		const first = repairId(failure);
		const second = repairId(await run(repair(first, "s + ;", "s + );")));
		expect(second).not.toBe(first);
		expect((await run(repair(first, "s + ;", "s;"))).isError).toBe(true);
		expect(effect).not.toHaveBeenCalled();
		const retry = repair(second, "s + );", 's + "$&";');
		expect(getMessageText(await run(retry))).toContain("aaa$&");
		expect((await run(retry)).isError).toBe(true);
		expect(effect).toHaveBeenCalledTimes(1);
	});

	it("rejects stale, malformed and non-unique edits before execution, including overlapping matches", async () => {
		const { run, effect } = await setup();
		const stale = repairId(await run(script));
		const id = repairId(await run(script));
		for (const invalid of [
			repair(stale, "s + ;", "s;"),
			repair("wrong", "s + ;", "s;"),
			repair(id, "", "s;"),
			repair(id, "missing", "s;"),
			repair(id, "aa", "a"),
			`${repair(id, "s + ;", "s;")}\nawait tools.effect({});`,
			"// @repair: {",
		]) {
			const result = await run(invalid);
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).not.toContain("Script completed");
		}
		expect(effect).not.toHaveBeenCalled();
		expect((await run(repair(id, " + ;", ";"))).isError).toBe(false);
		expect(effect).toHaveBeenCalledTimes(1);
	});

	it("rejects another session and navigation away from the failing branch", async () => {
		const { h, run, effect } = await setup();
		const retry = repair(repairId(await run(script)), "s + ;", "s;");
		const other = await setup();
		expect((await other.run(retry)).isError).toBe(true);
		expect(other.effect).not.toHaveBeenCalled();
		const prompt = h.sessionManager.getBranch().find((entry) => entry.type === "message");
		if (!prompt) {
			throw new Error("Expected message entry");
		}
		await h.session.navigateTree(prompt.id);
		expect((await run(retry)).isError).toBe(true);
		expect(effect).not.toHaveBeenCalled();
	});

	it("never offers a runtime SyntaxError for repair or replays its effects", async () => {
		const { run, effect } = await setup();
		const retry = repair(repairId(await run(script)), "return s + ;", 'throw new SyntaxError("runtime");');
		const result = await run(retry);
		expect(getMessageText(result)).toContain("SyntaxError: runtime");
		expect(getMessageText(result)).not.toContain("@repair");
		expect((await run(retry)).isError).toBe(true);
		expect(effect).toHaveBeenCalledTimes(1);
		const runtime = await run('JSON.parse("{");');
		expect(getMessageText(runtime)).toContain("SyntaxError");
		expect(getMessageText(runtime)).not.toContain("@repair");
	});

	it("shows the repair even at zero output budget and keeps that budget on retry", async () => {
		const { run } = await setup();
		async function truncated(code: string) {
			const result = await run(code);
			onTestFinished(() => {
				for (const path of [
					outputPathField(result.details, "fullOutputPath"),
					outputPathField(result.details, "omittedOutputPath"),
				]) {
					if (path !== undefined && path !== "") {
						rmSync(path, { force: true });
					}
				}
			});
			expect(getMessageText(result)).toContain("Warning: truncated output");
			return result;
		}
		const id = repairId(await truncated(`// @options: {"max_output_tokens":0}\n${script}`));
		expect((await truncated(repair(id, " + ;", ";"))).isError).toBe(false);
	});

	it("keeps a background script in the background and repairs its completion", async () => {
		const { h, run, effect } = await setup();
		const completions = () =>
			h.session.messages.filter((m) => m.role === "custom" && m.customType === CODEMODE_BACKGROUND_COMPLETION_TYPE);
		await run(`// @options: {"background":true}\n${script}`);
		await vi.waitFor(() => expect(completions()).toHaveLength(1));
		await h.session.waitForIdle();
		expect(effect).not.toHaveBeenCalled();
		const retry = repair(repairId(completions()[0]), "s + ;", "s;");
		expect(getMessageText(await run(retry))).toContain("Script running in background.");
		await vi.waitFor(() => expect(completions()).toHaveLength(2));
		await h.session.waitForIdle();
		expect(getMessageText(completions()[1])).toContain("aaa");
		expect(effect).toHaveBeenCalledTimes(1);
	});

	it("isolates standalone tools and consumes the handle before concurrent calls can reuse it", async () => {
		const options = {};
		const tool = createCodemodeTool(options);
		const id = repairId(await tool.execute("first", { code: "return (1 +\n2;" }));
		const input = { code: repair(id, "1 +\n2;", "1 +\n2);") };
		expect((await createCodemodeTool(options).execute("other", input)).isError).toBe(true);
		const results = await Promise.all([tool.execute("a", input), tool.execute("b", input)]);
		expect(results.filter((result) => result.isError === true)).toHaveLength(1);
		expect(getMessageText(results.find((result) => result.isError !== true))).toMatch(/\n3$/);
	});
});
