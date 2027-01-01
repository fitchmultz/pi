import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileAuthStorageBackend } from "../src/core/auth-storage.ts";
import { exportFromFile, exportSessionToHtml } from "../src/core/export-html/index.ts";
import { CURRENT_SESSION_VERSION, SessionManager } from "../src/core/session-manager.ts";
import { FileSettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";
import { holdSettingsLock } from "./settings-lock-support.ts";

vi.mock("fs", async (importOriginal) => {
	const original = await importOriginal<typeof fs>();
	return {
		...original,
		createReadStream: vi.fn<typeof fs.createReadStream>(original.createReadStream),
		writeFileSync: vi.fn<typeof fs.writeFileSync>(original.writeFileSync),
	};
});

function parseJsonRecord(raw: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(raw);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Expected JSON object");
	}
	return Object.fromEntries(Object.entries(parsed));
}

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(join(tmpdir(), "pi-file-safety-"));
});
afterEach(() => {
	vi.mocked(fs.createReadStream).mockReset();
	vi.mocked(fs.writeFileSync).mockReset();
	fs.rmSync(dir, { recursive: true, force: true });
});

function failNextWrite(): void {
	const write = vi.mocked(fs.writeFileSync).getMockImplementation();
	if (!write) {
		throw new Error("Expected writeFileSync mock implementation");
	}
	vi.mocked(fs.writeFileSync).mockImplementationOnce((file) => {
		write(file, "partial");
		throw new Error("simulated disk full");
	});
}

describe("file save safety", () => {
	it.each(["sync", "async"] as const)("keeps old credentials on a failed %s write", async (mode) => {
		const path = join(dir, "auth.json");
		fs.writeFileSync(path, '{"old":"secret"}');
		const backend = new FileAuthStorageBackend(path);
		failNextWrite();
		const mutate = () => ({ result: undefined, next: '{"new":"secret"}' });
		let error: unknown;
		try {
			if (mode === "sync") {
				backend.withLock(mutate);
			} else {
				await backend.withLockAsync(async () => mutate());
			}
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(Error);
		expect(error instanceof Error ? error.message : "").toContain("simulated disk full");
		expect(fs.readFileSync(path, "utf8")).toBe('{"old":"secret"}');
		expect(fs.readdirSync(dir)).toEqual(["auth.json"]);
	});

	it.each(["auth", "settings"] as const)("saves %s through a symlink and retains its target's mode", (kind) => {
		const target = join(dir, "target.json");
		const alias = join(dir, kind === "auth" ? "auth.json" : "settings.json");
		fs.writeFileSync(target, "{}", { mode: 0o640 });
		fs.symlinkSync(target, alias);
		if (kind === "auth") {
			new FileAuthStorageBackend(alias).withLock(() => ({ result: undefined, next: '{"saved":true}' }));
		} else {
			new FileSettingsStorage(dir, dir).withLock("global", () => '{"saved":true}');
		}
		expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
		expect(fs.readFileSync(target, "utf8")).toBe('{"saved":true}');
		expect(fs.statSync(target).mode & 0o777).toBe(0o640);
	});

	it.each(["auth", "settings"] as const)("saves %s through a dangling symlink without replacing it", (kind) => {
		const target = join(dir, "target.json");
		const alias = join(dir, kind === "auth" ? "auth.json" : "settings.json");
		fs.symlinkSync(target, alias);
		if (kind === "auth") {
			new FileAuthStorageBackend(alias).withLock(() => ({ result: undefined, next: "{}" }));
		} else {
			new FileSettingsStorage(dir, dir).withLock("global", () => "{}");
		}
		expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
		expect(fs.readFileSync(target, "utf8")).toBe("{}");
		expect(fs.statSync(target).mode & 0o777).toBe(0o600);
	});

	it("serializes credential mutations through two symlink aliases", async () => {
		const target = join(dir, "auth.json");
		const a = join(dir, "a.json");
		const b = join(dir, "b.json");
		fs.writeFileSync(target, "{}");
		fs.symlinkSync(target, a);
		fs.symlinkSync(target, b);
		await new FileAuthStorageBackend(a).withLockAsync(async () => {
			expect(() => new FileAuthStorageBackend(b).withLock(() => ({ result: undefined }))).toThrow(/lock/i);
			return { result: undefined };
		});
	});

	it.each(["direct", "symlink"] as const)("keeps old settings on a failed write (%s)", (kind) => {
		const path = join(dir, "settings.json");
		const destinationDir = kind === "symlink" ? join(dir, "target") : dir;
		const destination = join(destinationDir, "settings.json");
		if (kind === "symlink") {
			fs.mkdirSync(destinationDir);
			fs.symlinkSync(destination, path);
		}
		fs.writeFileSync(destination, '{"theme":"dark"}');
		failNextWrite();
		expect(() => new FileSettingsStorage(dir, dir).withLock("global", () => '{"theme":"light"}')).toThrow(
			"simulated disk full",
		);
		expect(vi.mocked(fs.writeFileSync)).toHaveBeenLastCalledWith(expect.any(Number), '{"theme":"light"}', "utf8");
		expect(fs.readFileSync(destination, "utf8")).toBe('{"theme":"dark"}');
		expect(fs.readdirSync(destinationDir)).toEqual(["settings.json"]);
		expect(fs.lstatSync(path).isSymbolicLink()).toBe(kind === "symlink");
		expect(fs.readdirSync(dir).sort()).toEqual(kind === "symlink" ? ["settings.json", "target"] : ["settings.json"]);
	});

	it("locks missing settings before invoking a mutation", () => {
		const path = join(dir, "settings.json");
		const release = holdSettingsLock(path);
		let mutated = false;
		try {
			expect(() =>
				new FileSettingsStorage(dir, dir).withLock("global", () => {
					mutated = true;
					return "{}";
				}),
			).toThrow(/lock/i);
			expect(mutated).toBe(false);
		} finally {
			release();
		}
	});

	it("preserves runtime overrides when global and project setters change other fields", async () => {
		const manager = SettingsManager.create(dir, dir);
		manager.applyOverrides({ defaultModel: "runtime", terminal: { imageWidthCells: 42 } });
		manager.setTheme("light");
		manager.setShowImages(false);
		manager.setProjectExtensionPaths(["local.ts"]);
		await manager.flush();
		expect(manager.getDefaultModel()).toBe("runtime");
		expect(manager.getImageWidthCells()).toBe(42);
		expect(manager.getShowImages()).toBe(false);
		expect(manager.getExtensionPaths()).toEqual(["local.ts"]);
	});

	it("preserves other processes' model keys when setting and removing a key", async () => {
		const path = join(dir, "settings.json");
		fs.writeFileSync(path, JSON.stringify({ modelThinkingLevels: { "p/a": "low" } }));
		const manager = SettingsManager.create(dir, dir);
		fs.writeFileSync(path, JSON.stringify({ modelThinkingLevels: { "p/a": "low", "p/b": "high" } }));
		manager.setModelThinkingLevel("p", "a", "medium");
		await manager.flush();
		expect(parseJsonRecord(fs.readFileSync(path, "utf8")).modelThinkingLevels).toEqual({
			"p/a": "medium",
			"p/b": "high",
		});
		manager.removeModelThinkingLevel("p", "a");
		await manager.flush();
		expect(parseJsonRecord(fs.readFileSync(path, "utf8")).modelThinkingLevels).toEqual({ "p/b": "high" });
		manager.removeModelThinkingLevel("p", "b");
		await manager.flush();
		expect(parseJsonRecord(fs.readFileSync(path, "utf8")).modelThinkingLevels).toBeUndefined();
	});

	it("keeps the legacy journal intact when migration rewriting fails", () => {
		const path = join(dir, "session.jsonl");
		const original = `${JSON.stringify({ type: "session", id: "legacy", version: 2, cwd: dir, timestamp: new Date().toISOString() })}\n`;
		fs.writeFileSync(path, original);
		failNextWrite();
		expect(() => SessionManager.open(path)).toThrow("simulated disk full");
		expect(fs.readFileSync(path, "utf8")).toBe(original);
		expect(fs.readdirSync(dir)).toEqual(["session.jsonl"]);
	});

	it.each(["file", "symlink"] as const)("refuses an existing %s at a fork destination", (kind) => {
		const source = SessionManager.create(dir, dir);
		source.appendMessage({ role: "user", content: "original", timestamp: 1 });
		const sourcePath = source.getSessionFile();
		if (sourcePath === undefined || sourcePath === "") {
			throw new Error("Expected source session file");
		}
		const original = fs.readFileSync(sourcePath, "utf8");
		const destination = join(dir, "2025-01-01T00-00-00-000Z_forked.jsonl");
		if (kind === "file") {
			fs.writeFileSync(destination, "existing destination");
		} else {
			fs.symlinkSync(sourcePath, destination);
		}
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));
		try {
			expect(() => SessionManager.forkFrom(sourcePath, dir, dir, { id: "forked" })).toThrow(/EEXIST/);
			expect(fs.readFileSync(destination, "utf8")).toBe(kind === "file" ? "existing destination" : original);
			expect(fs.readFileSync(sourcePath, "utf8")).toBe(original);
		} finally {
			vi.useRealTimers();
		}
	});

	it("propagates a failed fork write without altering the source journal", () => {
		const source = SessionManager.create(dir, dir);
		source.appendMessage({ role: "user", content: "original", timestamp: 1 });
		const path = source.getSessionFile();
		if (path === undefined || path === "") {
			throw new Error("Expected source session file");
		}
		const original = fs.readFileSync(path, "utf8");
		failNextWrite();
		expect(() => SessionManager.forkFrom(path, dir, dir)).toThrow("simulated disk full");
		expect(fs.readFileSync(path, "utf8")).toBe(original);
	});
});

describe("export journal guard", () => {
	it("PEA-248 migrates legacy entries only in the export, preserving source hard links", async () => {
		const path = join(dir, "legacy.jsonl");
		const alias = join(dir, "alias.jsonl");
		const original = `${JSON.stringify({ type: "session", id: "legacy", version: 2, cwd: dir, timestamp: new Date().toISOString() })}\n`;
		fs.writeFileSync(path, original);
		fs.linkSync(path, alias);
		await expect(exportFromFile(path, alias)).rejects.toThrow(/over the session journal/);
		const output = await exportFromFile(path, join(dir, "export.json"));
		expect(parseJsonRecord(fs.readFileSync(output, "utf8")).header).toMatchObject({
			id: "legacy",
			version: CURRENT_SESSION_VERSION,
		});
		expect(fs.readFileSync(path, "utf8")).toBe(original);
		expect(fs.statSync(path).ino).toBe(fs.statSync(alias).ino);
	});

	it("PEA-248 rejects empty input without initializing a new journal", async () => {
		const path = join(dir, "empty.jsonl");
		fs.writeFileSync(path, "");
		await expect(exportFromFile(path, join(dir, "empty.html"))).rejects.toThrow(/empty session file/);
		expect(fs.statSync(path).size).toBe(0);
		expect(fs.readdirSync(dir)).toEqual(["empty.jsonl"]);
	});

	it("PEA-248 closes the input when decompression fails before EOF", async () => {
		const path = join(dir, "broken.jsonl.gz");
		fs.writeFileSync(path, Buffer.alloc(1024 * 1024, 0x25));
		await expect(exportFromFile(path, join(dir, "out.html"))).rejects.toMatchObject({ code: "Z_DATA_ERROR" });
		const stream: unknown = vi.mocked(fs.createReadStream).mock.results[0]?.value;
		if (!(stream instanceof fs.ReadStream)) {
			throw new Error("Expected ReadStream");
		}
		expect(stream.destroyed).toBe(true);
	});

	it.each(["same", "symlink", "hardlink"] as const)(
		"rejects %s output for both export entry points",
		async (alias) => {
			const manager = SessionManager.create(dir, dir);
			manager.appendMessage({ role: "user", content: "keep me", timestamp: 1 });
			const path = manager.getSessionFile();
			if (path === undefined || path === "") {
				throw new Error("Expected session file");
			}
			const output = alias === "same" ? path : join(dir, "alias.html");
			if (alias === "symlink") {
				fs.symlinkSync(path, output);
			}
			if (alias === "hardlink") {
				fs.linkSync(path, output);
			}
			const original = fs.readFileSync(path);
			const reason = alias === "symlink" ? /symlink/i : /session/i;
			await expect(exportSessionToHtml(manager, undefined, output)).rejects.toThrow(reason);
			expect(fs.readFileSync(path)).toEqual(original);
			await expect(exportFromFile(path, output)).rejects.toThrow(reason);
			expect(fs.readFileSync(path)).toEqual(original);
		},
	);
});
