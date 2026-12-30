import {
	type FSWatcher,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	type WatchListener,
	watch,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

interface WatchedRecord {
	watcher: FSWatcher;
	close: MockInstance<() => void>;
	listener: WatchListener<string>;
}

const watchers: WatchedRecord[] = [];

vi.mock("../src/utils/fs-watch.ts", () => ({
	watchWithErrorHandler: (watchPath: string, listener: WatchListener<string>): FSWatcher => {
		const watcher = watch(watchPath, listener);
		const close = vi.spyOn(watcher, "close");
		watchers.push({ watcher, close, listener });
		return watcher;
	},
	closeWatcher: (watcher: FSWatcher | null | undefined): void => {
		watcher?.close();
	},
}));

import {
	getGlobalTheme,
	initTheme,
	onThemeChange,
	SYSTEM_THEME_NAME,
	setTheme,
	stopThemeWatcher,
} from "../src/core/theme/theme.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectJsonObject(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value)) {
		throw new Error(`Expected JSON object for ${label}`);
	}
	return value;
}

describe("W2-S16-10: theme watcher cleanup on fallback", () => {
	let tempRoot: string;
	let previousAgentDir: string | undefined;

	beforeEach(() => {
		watchers.length = 0;
		vi.useFakeTimers();
		tempRoot = mkdtempSync(join(tmpdir(), "pi-w2-s16-10-"));
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
		const themesDir = join(process.env.PI_CODING_AGENT_DIR, "themes");
		mkdirSync(themesDir, { recursive: true });

		const darkThemeRaw: unknown = JSON.parse(
			readFileSync(new URL("../src/modes/interactive/theme/dark.json", import.meta.url), "utf8"),
		);
		const darkTheme = expectJsonObject(darkThemeRaw, "dark.json");
		writeFileSync(
			join(themesDir, "custom-watch.json"),
			JSON.stringify({ ...darkTheme, name: "custom-watch" }),
			"utf8",
		);
	});

	afterEach(() => {
		stopThemeWatcher();
		for (const record of watchers.splice(0)) {
			record.watcher.close();
		}
		onThemeChange(() => {});
		vi.useRealTimers();
		rmSync(tempRoot, { recursive: true, force: true });
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
	});

	it("closes the previous custom theme watcher and clears pending reload timer when setTheme() falls back", () => {
		const onChange = vi.fn<() => void>();
		onThemeChange(onChange);

		initTheme("custom-watch", true);
		expect(watchers).toHaveLength(1);
		const first = watchers.at(0);
		if (first === undefined) {
			throw new Error("Expected first watcher");
		}

		// Schedule a pending 100ms reload timer on the watched custom theme.
		first.listener("change", "custom-watch.json");

		const result = setTheme("nonexistent-theme", true);
		expect(result.success).toBe(false);
		expect(first.close).toHaveBeenCalledTimes(1);
		expect(getGlobalTheme()?.name).toBe(SYSTEM_THEME_NAME);

		// Pending timer must have been cleared; advancing time must not trigger a reload or callback.
		vi.advanceTimersByTime(250);
		expect(onChange).not.toHaveBeenCalled();
		expect(getGlobalTheme()?.name).toBe(SYSTEM_THEME_NAME);
	});

	it("closes the previous custom theme watcher and clears pending reload timer when initTheme() falls back", () => {
		const onChange = vi.fn<() => void>();
		onThemeChange(onChange);

		initTheme("custom-watch", true);
		expect(watchers).toHaveLength(1);
		const first = watchers.at(0);
		if (first === undefined) {
			throw new Error("Expected first watcher");
		}

		// Schedule a pending 100ms reload timer on the watched custom theme.
		first.listener("change", "custom-watch.json");

		initTheme("nonexistent-theme", true);
		expect(first.close).toHaveBeenCalledTimes(1);
		expect(getGlobalTheme()?.name).toBe(SYSTEM_THEME_NAME);

		vi.advanceTimersByTime(250);
		expect(onChange).not.toHaveBeenCalled();
		expect(getGlobalTheme()?.name).toBe(SYSTEM_THEME_NAME);
	});
});
