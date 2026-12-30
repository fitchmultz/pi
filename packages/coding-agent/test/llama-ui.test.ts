import { setImmediate } from "node:timers/promises";
import { type Component, setKeybindings, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionCommandContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme, theme } from "../src/core/theme/theme.ts";
import type { HuggingFaceModel } from "../src/extensions/llama/huggingface.ts";
import { type LlamaUi, runWithProgress, showLlamaUi } from "../src/extensions/llama/ui.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { routerCatalog } from "./fixtures/llama-router-catalog.ts";

const DOWN = "\x1b[B";
const ENTER = "\r";
const ESCAPE = "\x1b";

function model(id: string): HuggingFaceModel {
	return { id, downloads: 1000 };
}

function selectedId(view: Component): string | undefined {
	const row = stripAnsi(view.render(120).join("\n"))
		.split("\n")
		.find((line) => line.includes("→ "));
	return row?.split("→ ")[1]?.split(" ")[0];
}

// Shows the /llama view and runs `run` against it.
function showView(run: (ui: LlamaUi) => Promise<void>): Component {
	let view: Component | undefined;
	const ctx = {
		ui: {
			custom: (factory: (tui: TUI, th: typeof theme, kb: KeybindingsManager, done: () => void) => Component) => {
				view = factory({ requestRender: () => {} } as unknown as TUI, theme, new KeybindingsManager(), () => {});
				return Promise.resolve();
			},
			notify: () => {},
		},
	} as unknown as ExtensionCommandContext;
	void showLlamaUi(ctx, run);
	if (!view) throw new Error("llama UI was not shown");
	return view;
}

// Opens the Hugging Face search with each query's results held until the test resolves them. Like fetch, a search
// rejects when its signal aborts.
async function openSearch(): Promise<{
	view: Component;
	type: (text: string) => Promise<void>;
	finishSearch: (query: string, results: HuggingFaceModel[]) => Promise<void>;
	signalOf: (query: string) => AbortSignal | undefined;
	selected: Promise<string | undefined>;
}> {
	const pending = new Map<string, { resolve: (results: HuggingFaceModel[]) => void; signal: AbortSignal }>();
	const search = (query: string, signal: AbortSignal) =>
		new Promise<HuggingFaceModel[]>((resolve, reject) => {
			pending.set(query, { resolve, signal });
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	let resolveSelected: (model: string | undefined) => void = () => {};
	const selected = new Promise<string | undefined>((resolve) => {
		resolveSelected = resolve;
	});
	const shown = showView(async (ui) => {
		resolveSelected(await ui.searchModels(search));
	});
	const type = async (text: string) => {
		for (const char of text) shown.handleInput?.(char);
		await vi.advanceTimersByTimeAsync(500);
	};
	const finishSearch = async (query: string, results: HuggingFaceModel[]) => {
		const resolve = pending.get(query)?.resolve;
		if (!resolve) throw new Error(`no search pending for ${query}`);
		resolve(results);
		await vi.advanceTimersByTimeAsync(0);
	};
	const signalOf = (query: string) => pending.get(query)?.signal;
	return { view: shown, type, finishSearch, signalOf, selected };
}

it("W2-S17-16: waits for the aborted operation to clean up before returning the cancel error", async () => {
	const stopped = Promise.withResolvers<void>();
	const finishCleanup = Promise.withResolvers<void>();
	const cancelError = new Error("cancel request failed");
	const ui: LlamaUi = {
		showModels: vi.fn<LlamaUi["showModels"]>(),
		select: vi.fn<LlamaUi["select"]>(),
		confirm: async () => true,
		connectionError: vi.fn<LlamaUi["connectionError"]>(),
		searchModels: vi.fn<LlamaUi["searchModels"]>(),
		showStatus: vi.fn<LlamaUi["showStatus"]>(),
		progress: async () => {},
		updateProgress: vi.fn<LlamaUi["updateProgress"]>(),
	};
	const returned = vi.fn();
	const task = runWithProgress(ui, {
		title: "Load",
		model: "qwen",
		initialMessage: "Loading",
		cancelTitle: "Cancel",
		cancelMessage: "Stop loading?",
		run: async (signal) => {
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			stopped.resolve();
			await finishCleanup.promise;
			signal.throwIfAborted();
		},
		cancel: async () => {
			throw cancelError;
		},
	}).catch((error: unknown) => {
		returned(error);
		return error;
	});
	try {
		await stopped.promise;
		await setImmediate();
		expect(returned).not.toHaveBeenCalled();
	} finally {
		finishCleanup.resolve();
	}
	expect(await task).toBe(cancelError);
});

describe("llama.cpp Hugging Face search", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const firstResults = [model("qwen/a-GGUF"), model("qwen/b-GGUF"), model("qwen/c-GGUF")];

	it("keeps the browsed model selected when the next search lands", async () => {
		const { view, type, finishSearch, selected } = await openSearch();
		await type("qw");
		await finishSearch("qw", firstResults);
		await type("e");
		view.handleInput?.(DOWN);
		view.handleInput?.(DOWN);
		expect(selectedId(view)).toBe("qwen/c-GGUF");

		await finishSearch("qwe", [model("qwen/new-GGUF"), ...firstResults]);

		expect(selectedId(view)).toBe("qwen/c-GGUF");
		view.handleInput?.(ENTER);
		await expect(selected).resolves.toBe("qwen/c-GGUF");
	});

	it("selects the best match when the user did not browse", async () => {
		const { view, type, finishSearch } = await openSearch();
		await type("qw");
		await finishSearch("qw", firstResults);
		await type("e");

		await finishSearch("qwe", [model("qwen/new-GGUF"), ...firstResults]);

		expect(selectedId(view)).toBe("qwen/new-GGUF");
	});

	it("selects the best match when the browsed model is not in the new results", async () => {
		const { view, type, finishSearch } = await openSearch();
		await type("qw");
		await finishSearch("qw", firstResults);
		await type("e");
		view.handleInput?.(DOWN);

		await finishSearch("qwe", [model("qwen/new-GGUF"), model("qwen/a-GGUF")]);

		expect(selectedId(view)).toBe("qwen/new-GGUF");
	});

	it("aborts a superseded search and does not show its failure", async () => {
		const { view, type, finishSearch, signalOf } = await openSearch();
		await type("qw");
		await type("e");

		expect(signalOf("qw")?.aborted).toBe(true);
		expect(stripAnsi(view.render(120).join("\n"))).toContain("Searching Hugging Face…");
		await finishSearch("qwe", firstResults);
		expect(selectedId(view)).toBe("qwen/a-GGUF");
	});

	it("aborts the search in flight when closed", async () => {
		const { view, type, signalOf, selected } = await openSearch();
		await type("qw");

		view.handleInput?.(ESCAPE);

		expect(signalOf("qw")?.aborted).toBe(true);
		await expect(selected).resolves.toBeUndefined();
	});

	it("confirms the highlighted model instead of a typed owner/repository after browsing", async () => {
		const { view, type, finishSearch, selected } = await openSearch();
		await type("bartowski/Orn");
		await finishSearch("bartowski/Orn", [model("bartowski/Orn-x-GGUF"), model("bartowski/Ornith-1.5-9B-GGUF")]);
		view.handleInput?.(DOWN);

		view.handleInput?.(ENTER);

		await expect(selected).resolves.toBe("bartowski/Ornith-1.5-9B-GGUF");
	});

	it("confirms a typed owner/repository when the user did not browse", async () => {
		const { view, type, finishSearch, selected } = await openSearch();
		await type("bartowski/Orn");
		await finishSearch("bartowski/Orn", [model("bartowski/Orn-x-GGUF"), model("bartowski/Ornith-1.5-9B-GGUF")]);

		view.handleInput?.(ENTER);

		await expect(selected).resolves.toBe("bartowski/Orn");
	});
});

describe("llama.cpp model list", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("lists loaded models first, then by rank and ID, with each model's kind", () => {
		const view = showView(async (ui) => {
			await ui.showModels("http://127.0.0.1:9931", routerCatalog);
		});

		// Model rows: an ID, two or more spaces, then the description.
		const rows = stripAnsi(view.render(140).join("\n"))
			.split("\n")
			.filter((line) => /^\s*(→ )?\S+\s{2,}\S/.test(line) && !line.includes("http://"))
			.map((line) =>
				line
					.replace(/^\s*(→ )?/, "")
					.replace(/\s{2,}/, " | ")
					.trimEnd(),
			);
		expect(rows).toEqual([
			"gemma-3-12b | preset · loaded",
			"bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M | hf cache · loaded",
			"my-finetune | models-dir",
			"qwen3.8-27b | preset",
			"ggml-org/gemma-3-12b-it-GGUF:Q4_K_M | hf cache · same repo as gemma-3-12b",
			"ggml-org/gemma-3-12b-it-GGUF:Q8_0 | hf cache · same repo as gemma-3-12b",
			"unsloth/Qwen3.8-27B-GGUF:Q4_K_M | hf cache · same repo as qwen3.8-27b",
			"z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M | hf cache · draft for qwen3.8-27b",
		]);
	});
});
