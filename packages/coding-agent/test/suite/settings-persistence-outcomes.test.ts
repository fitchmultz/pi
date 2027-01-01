import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createRuntimeForTest } from "./agent-session-runtime.test-support.ts";

// PIF-492: use the native file backend, not a mocked rejection from flush().
it("reports a failed settings write and still completes quit cleanup", async () => {
	const shutdowns: string[] = [];
	const { runtime, tempDir } = await createRuntimeForTest(
		(pi) => {
			pi.on("session_shutdown", ({ reason }) => {
				shutdowns.push(reason);
			});
		},
		{ inMemory: true },
	);
	const settingsPath = join(tempDir, "settings.json");
	mkdirSync(settingsPath);
	const session = runtime.session;
	session.settingsManager.setTheme("light");
	await session.settingsManager.flush();
	expect(session.settingsManager.drainErrors()).toMatchObject([{ path: settingsPath }]);

	await expect(runtime.dispose({ processExiting: true })).rejects.toThrow(
		`Could not save settings file ${settingsPath}`,
	);
	expect(shutdowns).toEqual(["quit"]);
	expect(session.extensionRunner.uiSignal.aborted).toBe(true);
	await expect(runtime.dispose()).resolves.toBeUndefined();
});

it("keeps the original session available when a pending settings edit cannot be saved", async () => {
	const shutdowns: string[] = [];
	const { runtime, tempDir } = await createRuntimeForTest(
		(pi) => {
			pi.on("session_shutdown", ({ reason }) => {
				shutdowns.push(reason);
			});
		},
		{ inMemory: true },
	);
	const settingsPath = join(tempDir, "settings.json");
	mkdirSync(settingsPath);
	const session = runtime.session;
	session.settingsManager.setTheme("light");

	try {
		await expect(runtime.newSession()).rejects.toThrow(`Could not save settings file ${settingsPath}`);
		expect(runtime.session).toBe(session);
		expect(shutdowns).toEqual([]);
		expect(session.extensionRunner.uiSignal.aborted).toBe(false);
		expect(session.settingsManager.getTheme()).toBe("light");
	} finally {
		rmdirSync(settingsPath);
		// Fix the underlying problem and make another edit. Both edits must be saved.
		session.settingsManager.setShowImages(false);
		await session.settingsManager.flush();
	}
	await expect(runtime.newSession()).resolves.toEqual({ cancelled: false });
	expect(runtime.session.settingsManager.getTheme()).toBe("light");
	expect(runtime.session.settingsManager.getShowImages()).toBe(false);
});

it("reports a settings failure produced by an outgoing shutdown handler on the replacement", async () => {
	const { runtime, tempDir } = await createRuntimeForTest(
		(pi) => {
			pi.on("session_shutdown", ({ reason }) => {
				if (reason === "new") {
					mkdirSync(join(tempDir, "settings.json"));
					runtime.session.settingsManager.setTheme("light");
				}
			});
		},
		{ inMemory: true },
	);
	const settingsPath = join(tempDir, "settings.json");
	const session = runtime.session;
	await expect(runtime.newSession()).resolves.toEqual({ cancelled: false });
	expect(runtime.session).not.toBe(session);
	const diagnostics = runtime.takeUnreportedDiagnostics();
	expect(diagnostics.map((diagnostic) => diagnostic.type)).toEqual(["warning"]);
	expect(diagnostics[0]?.message).toContain(`Could not save settings file ${settingsPath}`);
	expect(runtime.takeUnreportedDiagnostics()).toEqual([]);
});

it("does not mistake a preexisting parse failure for an attempted settings write", async () => {
	const { runtime, tempDir } = await createRuntimeForTest(() => {}, { inMemory: true });
	const settingsPath = join(tempDir, "settings.json");
	writeFileSync(settingsPath, "{invalid");
	await runtime.session.settingsManager.reload();

	await expect(runtime.newSession()).resolves.toEqual({ cancelled: false });
	await expect(runtime.dispose()).resolves.toBeUndefined();
});

it.each(["import", "fork"] as const)("does not leave a journal behind when settings veto a %s", async (action) => {
	const { runtime, tempDir } = await createRuntimeForTest(() => {}, { sessionDir: "sessions" });
	const { session } = runtime;
	await session.prompt("Original conversation");
	const source = session.sessionFile;
	const message = session.sessionManager
		.getEntries()
		.find((entry) => entry.type === "message" && entry.message.role === "user");
	if (source === undefined || !message) {
		throw new Error("Expected a persisted conversation");
	}
	const original = readFileSync(source, "utf8");
	const importPath = join(tempDir, "external.jsonl");
	copyFileSync(source, importPath);
	const sessionDir = session.sessionManager.getSessionDir();
	const journals = () =>
		readdirSync(sessionDir)
			.filter((name) => name.endsWith(".jsonl"))
			.sort();
	const before = journals();
	const replace = () =>
		action === "import" ? runtime.importFromJsonl(importPath) : runtime.fork(message.id, { position: "at" });

	const settingsPath = join(tempDir, "settings.json");
	mkdirSync(settingsPath);
	session.settingsManager.setTheme("light");
	try {
		await expect(replace()).rejects.toThrow(`Could not save settings file ${settingsPath}`);
		expect(runtime.session).toBe(session);
		expect(journals()).toEqual(before);
	} finally {
		rmdirSync(settingsPath);
		session.settingsManager.setShowImages(false);
		await session.settingsManager.flush();
	}

	await expect(replace()).resolves.toMatchObject({ cancelled: false });
	expect(journals()).toHaveLength(before.length + 1);
	expect(journals().includes("external.jsonl")).toBe(action === "import");
	expect(readFileSync(importPath, "utf8")).toBe(original);
	expect(readFileSync(source, "utf8")).toBe(original);
});
