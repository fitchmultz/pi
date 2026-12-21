import { rmSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import {
	CODEMODE_BACKGROUND_COMPLETION_TYPE,
	type CodemodeToolDetails,
	createCodemodeTool,
} from "../../src/extensions/codemode/tool.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

function repairId(result: unknown): string {
	const line = getMessageText(result)
		.split("\n")
		.find((line) => line.startsWith("// @repair: "));
	if (!line) throw new Error(`Missing repair instruction: ${getMessageText(result)}`);
	return JSON.parse(line.slice("// @repair: ".length)).id;
}

function repair(id: string, oldText: string, newText: string): string {
	return `// @repair: ${JSON.stringify({ id, oldText, newText })}`;
}

describe("Codemode parse repair (PIF-418)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	async function setup() {
		const effect = vi.fn();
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
		const prompt = h.sessionManager.getBranch().find((entry) => entry.type === "message")!;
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
			const details = result.details as unknown as CodemodeToolDetails;
			onTestFinished(() => {
				for (const path of [details.fullOutputPath, details.omittedOutputPath]) {
					if (path) rmSync(path, { force: true });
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
		expect(results.filter((result) => result.isError)).toHaveLength(1);
		expect(getMessageText(results.find((result) => !result.isError))).toMatch(/\n3$/);
	});
});
