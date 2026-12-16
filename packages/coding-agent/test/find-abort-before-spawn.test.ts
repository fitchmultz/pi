import { tmpdir } from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	controller: new AbortController(),
	spawn: vi.fn(),
	abortOnRealpath: false,
}));

vi.mock("../src/utils/tools-manager.ts", () => ({
	spawnSearchTool: mocks.spawn,
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof fs>()),
	realpath: async (filePath: string) => {
		if (mocks.abortOnRealpath) mocks.controller.abort();
		return filePath;
	},
}));

vi.mock("../src/core/tools/path-utils.ts", async (importOriginal) => ({
	...(await importOriginal<typeof pathUtils>()),
	pathExists: async (filePath: string) => {
		if (mocks.abortOnRealpath || !filePath.endsWith(".git")) return true;
		mocks.controller.abort();
		return false;
	},
}));

import type * as fs from "node:fs/promises";
import { createFindToolDefinition } from "../src/core/tools/find.ts";
import type * as pathUtils from "../src/core/tools/path-utils.ts";

describe("find abort before fd starts", () => {
	beforeEach(() => {
		mocks.controller = new AbortController();
		mocks.spawn.mockClear();
	});

	it.each([
		{ phase: ".git", pattern: "*.ts" },
		...(process.platform === "win32" ? [] : [{ phase: "realpath", pattern: "src/**/*.ts" }]),
	])("does not start fd after an abort during the $phase lookup", async ({ phase, pattern }) => {
		mocks.abortOnRealpath = phase === "realpath";
		const def = createFindToolDefinition(tmpdir());
		const ctx = {} as Parameters<typeof def.execute>[4];
		await expect(def.execute("call-1", { pattern }, mocks.controller.signal, undefined, ctx)).rejects.toThrow(
			"Operation aborted",
		);
		// Let the rest of execute() run after the rejection.
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(mocks.spawn).not.toHaveBeenCalled();
	});
});
