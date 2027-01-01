import { constants } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
	appendFileSync,
	closeSync,
	copyFileSync,
	createReadStream,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { superviseCli } from "../../src/cli/launcher.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { AgentSession, restoreAdmittedWorkingSession } from "../../src/core/agent-session.ts";
import { hasUnresolvedJournalMedia } from "../../src/core/journal-images.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import {
	activeSessionBranch,
	readonlySessionEntries,
	readonlySessionHeader,
	type SessionEntry,
	SessionManager,
} from "../../src/core/session-manager.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import {
	attestWorkingSessionJournal,
	copyAdmittedWorkingSessionMemory,
	copyWorkingSession,
	copyWorkingSessionMemory,
	openAdmittedWorkingSession,
	openWorkingSession,
	parseWorkingSession,
	readWorkingSession,
	resolveWorkingSession,
	resolveWorkingSessionAsync,
	writeOwnedWorkingSession,
	writeWorkingSession,
} from "../../src/core/working-session.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { createHarness } from "./harness.ts";
import { createTestAgentSessionRuntime } from "./ui-harness.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function requireDefined<T>(value: T | undefined, label: string): T {
	if (value === undefined) {
		throw new Error(`expected ${label}`);
	}
	return value;
}

describe("Native working-session files", () => {
	it("retains JSON keys, numeric values, Unicode and escaping across file chunks", async () => {
		const h = await createHarness();
		try {
			const parsedData: unknown = JSON.parse(
				'{"__proto__":{"kept":true},"constructor":[false,null,1.25e100],"duplicate":2}',
			);
			if (!isRecord(parsedData)) {
				throw new Error("expected parsed object");
			}
			const data = parsedData;
			data["\uFEFF"] = ["\uFEFF", "before\uFEFFafter", "\uFEFFprefix", "suffix\uFEFF"];
			data.text = `${"x".repeat(65535)}\uFEFF\u{10000}${"界\uFEFF\u{10000}".repeat(14000)}\ud800\\"\n\t\udfff`;
			h.sessionManager.appendCustomEntry("opaque", data);
			h.session.bindWorkingSessionHost({
				kind: "host",
				readiness: () => undefined,
				capture: () => ({ data, negativeZero: -0 }),
				restore: () => undefined,
			});
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const path = join(realpathSync(h.tempDir), "state.json");
			writeWorkingSession(path, hold.state);
			const expected = `${JSON.stringify(hold.state)}\n`;
			expect(readFileSync(path, "utf8")).toBe(expected);
			const duplicateKeys = expected
				.replace('"duplicate":2', '"duplicate":{"nested":[1e999]},"duplicate":-1e999,"duplicate":2')
				.replace("before\uFEFFafter", "before\\uFEFFafter");
			writeFileSync(path, `\uFEFF${duplicateKeys}`);
			const restored = readWorkingSession(path);
			expect(restored).toEqual(JSON.parse(duplicateKeys));
			const opaque = restored.entries[0];
			if (opaque.type !== "custom" || !isRecord(opaque.data)) {
				throw new Error("Missing opaque state");
			}
			expect(Object.hasOwn(opaque.data, "__proto__")).toBe(true);
			expect(Object.getPrototypeOf(opaque.data)).toBe(Object.prototype);
			expect(opaque.data.constructor).toEqual([false, null, 1.25e100]);
		} finally {
			h.cleanup();
		}
	});

	it("fails closed on malformed or non-finite artifacts without changing the file", async () => {
		const h = await createHarness();
		try {
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const valid = JSON.stringify(hold.state);
			const path = join(realpathSync(h.tempDir), "invalid.json");
			writeFileSync(path, `\uFEFF${valid}`);
			expect(readWorkingSession(path)).toEqual(JSON.parse(valid));
			for (const input of [
				Buffer.from(""),
				Buffer.from("\uFEFF"),
				Buffer.from(`\uFEFF\uFEFF${valid}`),
				Buffer.from(` \uFEFF${valid}`),
				Buffer.from(`{\uFEFF${valid.slice(1)}`),
				Buffer.from(valid.slice(0, -1)),
				Buffer.from(`${valid} {}`),
				Buffer.from(valid.replace('"entries":[]', '"entries":[null]')),
				Buffer.from(valid.replace('"settings":{}', '"settings":{"value":{"nested":[1e999]}}')),
				Buffer.from(valid.replace('"settings":{}', '"settings":{"value":"\\\uFEFF"}')),
				Buffer.concat([Buffer.from(valid.slice(0, -1)), Buffer.from([0xff]), Buffer.from("}")]),
			]) {
				writeFileSync(path, input);
				expect(() => readWorkingSession(path)).toThrow(Error);
				expect(() => parseWorkingSession(input.toString("utf8"))).toThrow(Error);
				expect(readFileSync(path)).toEqual(input);
			}
		} finally {
			h.cleanup();
		}
	});

	it("reads escaped structured history within a constrained heap", async () => {
		const h = await createHarness();
		try {
			const line = 'alpha\\path "quoted"\t界\uFEFF\ud800\n';
			const payload = line.repeat(64);
			for (let index = 0; index < 4096; index++) {
				h.sessionManager.appendCustomEntry("escaped-history", { index, payload });
			}
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const artifact = join(h.tempDir, "escaped-history.json");
			writeFileSync(artifact, JSON.stringify(hold.state));
			const reader = join(h.tempDir, "reader.mjs");
			const ownerUrl = pathToFileURL(resolve(import.meta.dirname, "../../src/core/working-session.ts")).href;
			writeFileSync(
				reader,
				`
import assert from "node:assert/strict";
import { readWorkingSession } from ${JSON.stringify(ownerUrl)};
const state = readWorkingSession(process.argv[2]);
assert.equal(state.entries.length, 4096);
const expected = ${JSON.stringify(line)}.repeat(64);
for (const [index, entry] of state.entries.entries()) {
	assert.equal(entry.type, "custom");
	assert.equal(entry.customType, "escaped-history");
	assert.equal(entry.data.index, index);
	assert.equal(entry.data.payload, expected);
}
`,
			);
			const resolverUrl = pathToFileURL(
				resolve(import.meta.dirname, "../../src/experimental/source-resolver.ts"),
			).href;
			const result = spawnSync(
				process.execPath,
				["--max-old-space-size=64", "--import", resolverUrl, reader, artifact],
				{ encoding: "utf8", timeout: 30000 },
			);
			expect(result.error).toBeUndefined();
			expect(result.status, result.stderr).toBe(0);
			expect(result.signal).toBeNull();
		} finally {
			h.cleanup();
		}
	}, 60000);

	it("preserves strict journal comparison, including order, invalid lines and unterminated final lines", async () => {
		const h = await createHarness();
		try {
			h.sessionManager.appendCustomEntry("opaque", {
				first: 1,
				second: 2,
				zero: -0,
				overflow: null,
				nested: [false, null, { text: `${"x".repeat(65535)}界\uFEFF\ud800\n` }],
			});
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const saved = { ...hold.state, sessionFile: join(realpathSync(h.tempDir), "journal.jsonl") };
			const header = JSON.stringify(saved.header);
			const entry = JSON.stringify(saved.entries[0]);
			const valid = `\n${header}\n  \n${entry}`;
			writeFileSync(saved.sessionFile, valid);
			expect(resolveWorkingSession(saved)?.leafId).toBe(saved.leafId);
			expect(readFileSync(saved.sessionFile, "utf8")).toBe(valid);
			const equivalent = `${header}\n${entry.replace('"zero":0', '"zero":-0').replace('"overflow":null', '"overflow":1e999')}`;
			writeFileSync(saved.sessionFile, equivalent);
			expect(resolveWorkingSession(saved)?.leafId).toBe(saved.leafId);
			expect(readFileSync(saved.sessionFile, "utf8")).toBe(equivalent);
			for (const input of [
				`${header}\n${entry.replace('"first":1,"second":2', '"second":2,"first":1')}\n`,
				`${header}\n${entry.replace('"nested":[false,null,', '"nested":[null,false,')}\n`,
				`${header}\nnot JSON\n${entry}\n`,
				`${header}\n`,
				`${valid}\n${entry}\n`,
				`${header}\n${entry.slice(0, -1)}\n}\n`,
			]) {
				writeFileSync(saved.sessionFile, input);
				expect(() => resolveWorkingSession(saved)).toThrow(Error);
				expect(readFileSync(saved.sessionFile, "utf8")).toBe(input);
			}
		} finally {
			h.cleanup();
		}
	});

	it("normalizes each forked native record before returning a manager or capturing working state", async () => {
		const source = await createHarness();
		try {
			const sourcePath = join(source.tempDir, "native.jsonl");
			const prefix =
				'{"type":"custom","id":"native","parentId":null,"timestamp":"2025-01-01T00:00:00Z","customType":"opaque","data":';
			const nativeRecord = `${prefix}{"zero":-0,"overflow":1e999,"negativeOverflow":-1e999,"nested":[1e999,-0]}}`;
			const normalizedRecord = `${prefix}{"zero":0,"overflow":null,"negativeOverflow":null,"nested":[null,0]}}`;
			const original = `${JSON.stringify(source.sessionManager.getHeader())}\n${nativeRecord}\n`;
			writeFileSync(sourcePath, original);
			const fork = SessionManager.forkFrom(sourcePath, source.tempDir, source.tempDir);
			const forkPath = requireDefined(fork.getSessionFile(), "fork session file");
			const expected = { zero: 0, overflow: null, negativeOverflow: null, nested: [null, 0] };
			expect(fork.getEntry("native")).toMatchObject({ type: "custom", data: expected });
			expect(readFileSync(forkPath, "utf8").split("\n")[1]).toBe(normalizedRecord);
			expect(readFileSync(sourcePath, "utf8")).toBe(original);
			const reopened = SessionManager.open(forkPath);
			expect(reopened.getEntry("native")).toMatchObject({ type: "custom", data: expected });

			const restored = await createHarness({ sessionManager: fork });
			try {
				const hold = await restored.session.acquireWorkingSession({ entries: "inline" });
				try {
					expect(hold.state.entries[0]).toMatchObject({ type: "custom", data: expected });
					expect(resolveWorkingSession(hold.state)?.entries[0]).toMatchObject({ type: "custom", data: expected });
				} finally {
					await hold.release();
				}
			} finally {
				restored.cleanup();
			}

			const entry = fork.getEntry("native");
			if (entry?.type !== "custom" || !isRecord(entry.data) || !Array.isArray(entry.data.nested)) {
				throw new Error("missing native entry");
			}
			entry.data.nested.push("local change");
			expect(reopened.getEntry("native")).toMatchObject({ type: "custom", data: expected });
			expect(readFileSync(forkPath, "utf8").split("\n")[1]).toBe(normalizedRecord);
		} finally {
			source.cleanup();
		}
	});

	it("captures, writes, validates, opens, restores and attests complete histories above Node's string limit", async () => {
		const h = await createHarness({ allowedToolNames: ["read", "bash"], excludedToolNames: ["bash"] });
		try {
			const root = realpathSync(h.tempDir);
			const manager = h.sessionManager;
			const selected = manager.appendMessage({ role: "user", content: "selected", timestamp: 1 });
			const abandoned = manager.appendMessage({ role: "user", content: "abandoned", timestamp: 2 });
			const payload = "x".repeat(1024 * 1024);
			for (let index = 0; index < 513; index++) {
				manager.appendCustomEntry("large-history", { index, payload });
			}
			manager.branch(selected);
			h.session.refreshContext();
			h.session.setActiveToolsByName(["read"]);
			h.settingsManager.applyOverrides({ shellCommandPrefix: "saved setting" });
			const steering = { role: "user" as const, content: "accepted steering", timestamp: 3 };
			const followUp = { role: "user" as const, content: "accepted follow-up", timestamp: 4 };
			h.session.agent.steer(steering);
			h.session.agent.followUp(followUp);
			const mode = { draft: "unsent", queued: ["accepted native input"] };
			h.session.bindWorkingSessionHost({
				kind: "host",
				readiness: () => undefined,
				capture: () => mode,
				restore: () => undefined,
			});
			const hold = await h.session.acquireWorkingSession();
			const artifact = join(root, "working-session.json");
			try {
				writeWorkingSession(artifact, hold.state);
				hold.assertHeld();
			} finally {
				await hold.release();
			}
			expect(statSync(artifact).size).toBeGreaterThan(constants.MAX_STRING_LENGTH);
			if (process.platform !== "win32" && (statSync(artifact).mode & 0o777) !== 0o600) {
				throw new Error(`expected 0o600 permissions, got 0o${(statSync(artifact).mode & 0o777).toString(8)}`);
			}
			const saved = readWorkingSession(artifact);
			const assertHistory = (entries: SessionEntry[]) => {
				expect(entries.map((entry) => entry.id)).toEqual(manager.getEntries().map((entry) => entry.id));
				const large = entries.filter((entry) => entry.type === "custom" && entry.customType === "large-history");
				expect(large).toHaveLength(513);
				for (const [index, entry] of large.entries()) {
					if (
						entry.type !== "custom" ||
						!isRecord(entry.data) ||
						typeof entry.data.index !== "number" ||
						typeof entry.data.payload !== "string"
					) {
						throw new Error("Missing custom entry");
					}
					expect(entry.data.index).toBe(index);
					expect(entry.data.payload === payload, `Full payload ${index}`).toBe(true);
				}
			};
			assertHistory(saved.entries);
			expect(saved.leafId).toBe(selected);
			expect(saved.steering).toEqual([steering]);
			expect(saved.followUp).toEqual([followUp]);
			expect(saved.mode).toEqual({ kind: "host", data: mode });
			// A missing live journal must be materialized exactly, not replaced by a branch export.
			saved.sessionFile = join(root, "restored.jsonl");
			saved.sessionDir = root;
			const materialized = openWorkingSession(saved);
			expect(statSync(saved.sessionFile).size).toBeGreaterThan(constants.MAX_STRING_LENGTH);
			expect(materialized.getHeader()).toEqual(saved.header);
			expect(materialized.getLeafId()).toBe(selected);
			const journalBefore = statSync(saved.sessionFile);
			assertHistory(SessionManager.open(saved.sessionFile).getEntries());
			const { session } = await createAgentSession({
				workingSession: saved,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: h.session.resourceLoader,
			});
			try {
				assertHistory(session.sessionManager.getEntries());
				expect(session.sessionManager.getEntry(abandoned)).toMatchObject({ message: { content: "abandoned" } });
				expect(session.messages).toEqual([{ role: "user", content: "selected", timestamp: 1 }]);
				expect(session.sessionManager.getLeafId()).toBe(selected);
				expect(session.agent.getQueuedMessages()).toEqual({
					steering: [{ ...steering, origin: { kind: "unknown" } }],
					followUp: [{ ...followUp, origin: { kind: "unknown" } }],
				});
				expect(session.getActiveToolNames()).toEqual(["read"]);
				expect(session.settingsManager.getShellCommandPrefix()).toBe("saved setting");
				let restoredMode: unknown;
				session.bindWorkingSessionHost({
					kind: "host",
					readiness: () => undefined,
					capture: () => restoredMode,
					restore: (value) => {
						restoredMode = value;
					},
				});
				expect(restoredMode).toEqual(mode);
				expect(h.faux.state.callCount).toBe(0);
			} finally {
				await session.dispose();
			}
			expect(statSync(saved.sessionFile).mtimeMs).toBe(journalBefore.mtimeMs);
			appendFileSync(
				saved.sessionFile,
				`${JSON.stringify({ type: "custom", id: "newer", parentId: selected, timestamp: "later", customType: "newer" })}\n`,
			);
			const newer = statSync(saved.sessionFile);
			expect(() => resolveWorkingSession(saved)).toThrow("differs");
			expect(statSync(saved.sessionFile).size).toBe(newer.size);
			expect(statSync(saved.sessionFile).mtimeMs).toBe(newer.mtimeMs);

			// The launcher independently re-reads the same large native artifact before publishing a receipt.
			const hash = createHash("sha256");
			const stream: AsyncIterable<unknown> = createReadStream(artifact);
			for await (const bytes of stream) {
				if (typeof bytes !== "string" && !(bytes instanceof Uint8Array)) {
					throw new Error("expected string or Uint8Array stream chunk");
				}
				hash.update(bytes);
			}
			const digest = hash.digest("hex");
			const exitPath = join(root, "completed.json");
			const statePath = `${exitPath}.state`;
			copyFileSync(artifact, statePath);
			const worker = join(root, "worker.mjs");
			writeFileSync(
				worker,
				`
await new Promise(resolve => process.send({type: 'pi:ready'}, resolve));
await new Promise(resolve => process.send({type: 'pi:completed', completed: {
 path: ${JSON.stringify(statePath)}, digest: ${JSON.stringify(digest)}, sessionId: ${JSON.stringify(saved.header.id)},
 pid: process.pid, worker: process.env.PI_WORKING_SESSION_WORKER, launch: process.env.PI_WORKING_SESSION_LAUNCH
}}, resolve));
`,
			);
			expect(
				await superviseCli(worker, [], {
					execArgv: [],
					env: { ...process.env, PI_WORKING_SESSION_EXIT_PATH: exitPath },
				}),
			).toBe(0);
			expect(JSON.parse(readFileSync(exitPath, "utf8"))).toMatchObject({
				digest,
				sessionId: saved.header.id,
				path: statePath,
			});
		} finally {
			h.cleanup();
		}
	}, 120000);

	it("writes compact journal-backed snapshots without duplicating image bytes and verifies journal integrity on restore", async () => {
		const ephemeral = await createHarness();
		try {
			ephemeral.sessionManager.appendMessage({ role: "user", timestamp: 1, content: "ephemeral" });
			const ephemeralHold = await ephemeral.session.acquireWorkingSession();
			try {
				expect(ephemeralHold.state.journal).toBeUndefined();
				expect(ephemeralHold.state.entries).toHaveLength(1);
			} finally {
				await ephemeralHold.release();
			}
		} finally {
			ephemeral.cleanup();
		}

		const probe = await createHarness();
		const root = realpathSync(probe.tempDir);
		const persistedManager = SessionManager.create(root, root);
		const h = await createHarness({ sessionManager: persistedManager });
		try {
			const imageA = { type: "image" as const, mimeType: "image/png", data: "QUJD".repeat(8192) };
			const imageB = { type: "image" as const, mimeType: "image/jpeg", data: "/9j/".repeat(12000) };
			const blobRef = `${createHash("sha256").update(Buffer.from(imageB.data, "base64")).digest("hex")}.jpg`;
			const blobPath = join(root, "blobs", blobRef);
			const systemId = h.sessionManager.appendMessage({ role: "system", timestamp: 0, content: "Instructions" });
			const oldId = h.sessionManager.appendMessage({
				role: "user",
				timestamp: 1,
				content: [{ type: "text", text: "first screenshot" }, imageA],
			});
			const abandonedId = h.sessionManager.appendMessage({
				role: "user",
				timestamp: 2,
				content: [{ type: "text", text: "abandoned screenshot" }, imageB],
			});
			h.sessionManager.branch(oldId);
			const toolId = h.sessionManager.appendMessage({
				role: "toolResult",
				toolName: "extension_tool",
				toolCallId: "tool-1",
				content: [{ type: "text", text: "Truncated tool output" }],
				details: { truncation: { content: "Truncated tool output", truncated: true } },
				isError: false,
				timestamp: 3,
			});
			const keptId = h.sessionManager.appendMessage({ role: "user", timestamp: 3, content: "kept leaf" });
			const compactionId = h.sessionManager.appendCompaction("compacted older screenshot", keptId, 100);
			h.session.refreshContext();
			const steering = { role: "user" as const, content: "queued steering", timestamp: 4 };
			h.session.agent.steer(steering);

			// A managed handoff attests the reference, even when the abandoned branch's blob is temporarily missing.
			renameSync(blobPath, `${blobPath}.parked`);
			const hold = await h.session.acquireWorkingSession();
			const artifact = join(root, "journal-working-session.json");
			const sessionFile = requireDefined(h.session.sessionFile, "persisted session file");
			try {
				const journal = requireDefined(hold.state.journal, "working session journal attestation");
				expect(typeof journal.crc32).toBe("number");
				expect(journal.entryIdsSha256).toMatch(/^[a-f0-9]{64}$/);
				expect(journal).toEqual({
					bytes: statSync(sessionFile).size,
					crc32: journal.crc32,
					entryCount: 6,
					entryIdsSha256: journal.entryIdsSha256,
				});
				expect(hold.state.entries).toEqual([]);
				writeWorkingSession(artifact, hold.state);
				hold.assertHeld();
			} finally {
				await hold.release();
			}

			const serialized = readFileSync(artifact, "utf8");
			const parsedArtifact: unknown = JSON.parse(serialized);
			if (!isRecord(parsedArtifact)) {
				throw new Error("expected raw artifact object");
			}
			const rawArtifact = parsedArtifact;
			expect(Object.hasOwn(rawArtifact, "entries")).toBe(false);
			expect(rawArtifact.journal).toEqual(hold.state.journal);
			expect(serialized).not.toContain(imageA.data);
			expect(serialized).not.toContain(imageB.data);
			expect(statSync(artifact).size).toBeLessThan(16 * 1024);

			const admitted = requireDefined(resolveWorkingSession(artifact), "admitted working session");
			expect(readFileSync(sessionFile, "utf8")).toContain(`"systemMessageRef":"${systemId}"`);
			expect(readFileSync(sessionFile, "utf8")).toContain(`"blobRef":"${blobRef}"`);
			expect(admitted.entries.find((e) => e.id === abandonedId)).toMatchObject({
				message: {
					content: [
						{ type: "text", text: "abandoned screenshot" },
						{ type: "image", data: "" },
					],
				},
			});
			renameSync(`${blobPath}.parked`, blobPath);
			expect(admitted.entries.find((e) => e.id === oldId)).toMatchObject({
				message: { content: [{ type: "text", text: "first screenshot" }, { data: "" }] },
			});
			expect(admitted.entries.find((e) => e.id === toolId)).toMatchObject({
				message: {
					content: [{ type: "text", text: "Truncated tool output" }],
					details: { truncation: { truncated: true } },
				},
			});
			expect(admitted.entries.find((e) => e.id === toolId)).not.toHaveProperty("message.details.truncation.content");
			expect(admitted.entries.find((e) => e.id === compactionId)).toEqual(h.sessionManager.getEntry(compactionId));

			// An explicit inline snapshot can still compare and restore against the compact on-disk journal.
			const portable = await h.session.acquireWorkingSession({ entries: "inline" });
			try {
				expect(portable.state.journal).toBeUndefined();
				expect(portable.state.entries).toEqual(h.sessionManager.getEntries());
				expect(JSON.stringify(portable.state.entries)).toContain(imageA.data);
				expect(JSON.stringify(portable.state.entries)).toContain(imageB.data);
			} finally {
				await portable.release();
			}
			const inline = openWorkingSession(portable.state);
			expect(inline.getEntry(compactionId)).toEqual(h.sessionManager.getEntry(compactionId));
			expect(inline.getEntry(toolId)).toEqual(h.sessionManager.getEntry(toolId));

			const { session } = await createAgentSession({
				workingSession: artifact,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: h.session.resourceLoader,
			});
			try {
				expect(session.sessionManager.getEntries({ images: "defer" }).find((e) => e.id === oldId)).toMatchObject({
					message: { content: [{ type: "text" }, { data: "" }] },
				});
				expect(session.sessionManager.getEntry(oldId)).toEqual(h.sessionManager.getEntry(oldId));
				expect(session.sessionManager.getEntry(abandonedId)).toEqual(h.sessionManager.getEntry(abandonedId));
				expect(session.sessionManager.getEntry(compactionId)).toEqual(h.sessionManager.getEntry(compactionId));
				expect(session.sessionManager.getLeafId()).toBe(h.sessionManager.getLeafId());
				expect(session.agent.getQueuedMessages().steering).toEqual([{ ...steering, origin: { kind: "unknown" } }]);
			} finally {
				await session.dispose();
			}

			// Reject wire artifacts carrying both `journal` and `entries`.
			const invalidBoth = join(root, "invalid-both.json");
			writeFileSync(invalidBoth, JSON.stringify({ ...rawArtifact, entries: [] }), { mode: 0o600 });
			expect(() => readWorkingSession(invalidBoth)).toThrow("Invalid native working session at entries");

			// Reject journal modifications after capture.
			const originalJournal = readFileSync(sessionFile, "utf8");
			writeFileSync(sessionFile, originalJournal.replace(imageA.data, "WFla".repeat(8192)));
			expect(() => resolveWorkingSession(artifact)).toThrow("differs");
			expect(() => openWorkingSession(admitted)).toThrow("differs");
			writeFileSync(sessionFile, originalJournal);
			const verified = requireDefined(resolveWorkingSession(artifact), "verified working session");
			expect(verified.leafId).toBe(h.sessionManager.getLeafId());

			// Reject external in-place modifications to record data, record ID, or image bytes before capture.
			const customId = h.sessionManager.appendCustomEntry("capture-check", { flag: "original" });
			const beforeMutations = readFileSync(sessionFile, "utf8");
			writeFileSync(sessionFile, beforeMutations.replace('"flag":"original"', '"flag":"tampered"'));
			await expect(h.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow("differs");
			writeFileSync(sessionFile, beforeMutations.replace(`"id":"${customId}"`, '"id":"renamed1"'));
			await expect(h.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow("differs");
			writeFileSync(sessionFile, beforeMutations.replace(imageA.data, "WFla".repeat(8192)));
			await expect(h.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow("differs");
			writeFileSync(sessionFile, beforeMutations.replace(blobRef, `${"a".repeat(64)}.jpg`));
			await expect(h.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow("differs");
			writeFileSync(sessionFile, beforeMutations);

			// Treat vertical tab and form feed blank lines consistently across capture and restore.
			writeFileSync(sessionFile, `${beforeMutations}\v\n\f\n`);
			const blankHold = await h.session.acquireWorkingSession({ entries: "journal" });
			const blankArtifact = join(root, "blank-whitespace.json");
			try {
				writeWorkingSession(blankArtifact, blankHold.state);
			} finally {
				await blankHold.release();
			}
			expect(readWorkingSession(blankArtifact).entries.map((e) => e.id)).toEqual(
				h.sessionManager.getEntries({ images: "defer" }).map((e) => e.id),
			);
			writeFileSync(sessionFile, beforeMutations);

			// Reject concurrent external appends made before journal-backed capture.
			appendFileSync(
				sessionFile,
				`${JSON.stringify({ type: "custom", id: "elsewhere", parentId: oldId, timestamp: "2026-01-01T00:00:00Z", customType: "ext" })}\n`,
			);
			await expect(h.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow("differs");
			writeFileSync(sessionFile, beforeMutations);

			// Reject non-record JSON lines (null, false, 0, "") even when checksum matches.
			const cleanHold = await h.session.acquireWorkingSession({ entries: "journal" });
			const cleanArtifact = join(root, "clean-for-scalar-test.json");
			try {
				writeWorkingSession(cleanArtifact, cleanHold.state);
			} finally {
				await cleanHold.release();
			}
			for (const scalar of ["null", "false", "0", '""']) {
				const forgedJournal = `${beforeMutations}${scalar}\n`;
				writeFileSync(sessionFile, forgedJournal);
				const forgedArtifact = join(root, "forged.json");
				const raw: unknown = JSON.parse(readFileSync(cleanArtifact, "utf8"));
				if (!isRecord(raw) || !isRecord(raw.journal)) {
					throw new Error("expected clean artifact journal record");
				}
				raw.journal = {
					...raw.journal,
					bytes: Buffer.byteLength(forgedJournal),
					crc32: crc32(Buffer.from(forgedJournal)),
				};
				writeFileSync(forgedArtifact, JSON.stringify(raw), { mode: 0o600 });
				expect(() => readWorkingSession(forgedArtifact)).toThrow("Invalid native working session at entries");
			}
			writeFileSync(sessionFile, beforeMutations);

			// Reject an equal-size atomic journal replacement between resolveWorkingSession() and openAdmittedWorkingSession().
			const replacementPath = join(root, "equal-size-replacement.jsonl");
			writeFileSync(replacementPath, Buffer.alloc(Buffer.byteLength(originalJournal), 0x20));
			renameSync(replacementPath, sessionFile);
			expect(() => openAdmittedWorkingSession(verified)).toThrow("differs");
			writeFileSync(sessionFile, beforeMutations);

			// Reject an unrelated file that appears at an absent inline snapshot journal path between admission and open.
			const inlineHold = await h.session.acquireWorkingSession({ entries: "inline" });
			const absentJournalPath = join(root, "absent-at-resolve.jsonl");
			const inlineArtifact = join(root, "inline-absent-journal.json");
			try {
				writeWorkingSession(inlineArtifact, { ...inlineHold.state, sessionFile: absentJournalPath });
			} finally {
				await inlineHold.release();
			}
			const admittedAbsent = requireDefined(resolveWorkingSession(inlineArtifact), "admitted inline session");
			writeFileSync(absentJournalPath, "unrelated README contents\n");
			expect(() => openAdmittedWorkingSession(admittedAbsent)).toThrow("differs");
			expect(readFileSync(absentJournalPath, "utf8")).toBe("unrelated README contents\n");
		} finally {
			h.cleanup();
			probe.cleanup();
		}
	});

	it("round-trips base64url, data-URI, and printable ASCII inline media >= 256 bytes through journal attestation and hydration", async () => {
		const probe = await createHarness();
		const root = realpathSync(probe.tempDir);
		const persistedManager = SessionManager.create(root, root);
		const h = await createHarness({ sessionManager: persistedManager });
		try {
			const base64UrlData = "ab-_CD01".repeat(64);
			const dataUriData = `data:image/png;base64,${"QUJD".repeat(80)}`;
			const printableAsciiData = "img-payload_v1:alpha~beta;gamma=delta!".repeat(12);
			const id = h.sessionManager.appendMessage({
				role: "user",
				timestamp: 1,
				content: [
					{ type: "text", text: "non-strict-base64 inline media" },
					{ type: "image", mimeType: "image/png", data: base64UrlData },
					{ type: "image", mimeType: "image/png", data: dataUriData },
					{ type: "audio", mimeType: "audio/wav", data: printableAsciiData },
				],
			});

			const hold = await h.session.acquireWorkingSession({ entries: "journal" });
			const artifact = join(root, "base64url-media.json");
			try {
				expect(hold.state.journal).toBeDefined();
				writeWorkingSession(artifact, hold.state);
			} finally {
				await hold.release();
			}

			const { session } = await createAgentSession({
				workingSession: artifact,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: h.session.resourceLoader,
			});
			try {
				expect(session.sessionManager.getEntry(id)).toMatchObject({
					message: {
						content: [
							{ type: "text", text: "non-strict-base64 inline media" },
							{ type: "image", data: base64UrlData },
							{ type: "image", data: dataUriData },
							{ type: "audio", data: printableAsciiData },
						],
					},
				});
				const secondHold = await session.acquireWorkingSession({ entries: "journal" });
				try {
					expect(secondHold.state.journal).toEqual(hold.state.journal);
				} finally {
					await secondHold.release();
				}
			} finally {
				await session.dispose();
			}
		} finally {
			h.cleanup();
			probe.cleanup();
		}
	});

	it("keeps blobStore resolution consistent across --agent-dir / custom agentDir overrides during hydration and re-attestation", async () => {
		const probe = await createHarness();
		const root = realpathSync(probe.tempDir);
		const agentA = join(root, "agent-a");
		const agentB = join(root, "agent-b");
		const projectDir = join(root, "project");
		mkdirSync(agentA, { recursive: true });
		mkdirSync(agentB, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		const managerA = SessionManager.create(projectDir, undefined, { agentDir: agentA });
		const h = await createHarness({ sessionManager: managerA });
		try {
			const largeImage = { type: "image" as const, mimeType: "image/jpeg", data: "/9j/".repeat(12000) };
			const msgId = h.sessionManager.appendMessage({
				role: "user",
				timestamp: 1,
				content: [{ type: "text", text: "blobbed image" }, largeImage],
			});
			const hold = await h.session.acquireWorkingSession({ entries: "journal" });
			const artifact = join(root, "agent-dir-override.json");
			try {
				requireDefined(hold.state.launch, "launch").agentDir = agentA;
				writeWorkingSession(artifact, hold.state);
			} finally {
				await hold.release();
			}

			// Restore with agentB override: hydration and openAdmittedWorkingSession must use the same blobStore.
			const admittedB = requireDefined(
				await resolveWorkingSessionAsync(artifact, { agentDir: agentB }),
				"admitted under agentB",
			);
			const managerB = openAdmittedWorkingSession(admittedB, agentB);
			expect(managerB.getAgentDir()).toBe(agentB);
			expect(managerB.getEntry(msgId)).toMatchObject({
				message: { content: [{ type: "text", text: "blobbed image" }, largeImage] },
			});

			const restoredHarness = await createHarness({ sessionManager: managerB });
			try {
				const reHold = await restoredHarness.session.acquireWorkingSession({ entries: "journal" });
				try {
					expect(reHold.state.journal).toEqual(hold.state.journal);
				} finally {
					await reHold.release();
				}
			} finally {
				restoredHarness.cleanup();
			}

			// Direct openWorkingSession(state, agentB) must also stay consistent with ENV_AGENT_DIR unset.
			const previousEnv = process.env[ENV_AGENT_DIR];
			delete process.env[ENV_AGENT_DIR];
			try {
				const raw = readWorkingSession(artifact, { agentDir: agentB });
				const directManager = openWorkingSession(raw, agentB);
				expect(directManager.getAgentDir()).toBe(agentB);
				expect(directManager.getEntry(msgId)).toMatchObject({
					message: { content: [{ type: "text", text: "blobbed image" }, largeImage] },
				});
			} finally {
				if (previousEnv !== undefined) {
					process.env[ENV_AGENT_DIR] = previousEnv;
				}
			}
		} finally {
			h.cleanup();
			probe.cleanup();
		}
	});

	it("evicts pre-compaction payloads during journal hydration and preserves fast CRC32 attestation soundness", async () => {
		const probe = await createHarness();
		const root = realpathSync(probe.tempDir);
		const persistedManager = SessionManager.create(root, root);
		const h = await createHarness({ sessionManager: persistedManager });
		try {
			const largeBody = "historical compacted payload line\n".repeat(512);
			const oldId = h.sessionManager.appendMessage({
				role: "user",
				timestamp: 1,
				content: largeBody,
			});
			const keptId = h.sessionManager.appendMessage({
				role: "user",
				timestamp: 2,
				content: "active post-compaction message",
			});
			h.sessionManager.appendCompaction("compacted history", keptId, 100);
			const customPayload = { flag: "original" };
			const customId = h.sessionManager.appendCustomEntry("live-check", customPayload);
			const sessionFile = requireDefined(h.session.sessionFile, "persisted session file");

			const hold = await h.session.acquireWorkingSession({ entries: "journal" });
			const artifact = join(root, "compacted-journal.json");
			try {
				writeOwnedWorkingSession(artifact, hold.state);
			} finally {
				await hold.release();
			}

			// Chunked async hydration reports monotonic byte progress and evicts pre-compaction payloads when deferHistory is requested.
			const progressMarks: number[] = [];
			const admitted = requireDefined(
				await resolveWorkingSessionAsync(artifact, {
					deferHistory: true,
					yieldIntervalBytes: 1024,
					onProgress: (bytes) => progressMarks.push(bytes),
				}),
				"async hydrated working session",
			);
			expect(progressMarks.length).toBeGreaterThanOrEqual(2);
			for (let i = 1; i < progressMarks.length; i++) {
				expect(progressMarks[i]).toBeGreaterThan(progressMarks[i - 1]);
			}
			expect(progressMarks.at(-1)).toBe(2 * statSync(sessionFile).size);

			const oldAdmitted = admitted.entries.find((e) => e.id === oldId);
			if (oldAdmitted?.type !== "message") {
				throw new Error("expected old message entry");
			}
			const admittedDesc = Object.getOwnPropertyDescriptor(oldAdmitted.message, "content");
			expect(admittedDesc !== undefined && typeof Reflect.get(admittedDesc, "get") === "function").toBe(true);

			// Full createAgentSession startup must keep the evicted pre-compaction entry deferred in heap.
			const { session } = await createAgentSession({
				workingSession: artifact,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: h.session.resourceLoader,
			});
			try {
				const deferredInSession = readonlySessionEntries(session.sessionManager).find((e) => e.id === oldId);
				if (deferredInSession?.type !== "message") {
					throw new Error("expected old message in restored session");
				}
				const beforeAttestDesc = Object.getOwnPropertyDescriptor(deferredInSession.message, "content");
				expect(beforeAttestDesc !== undefined && typeof Reflect.get(beforeAttestDesc, "get") === "function").toBe(
					true,
				);

				// Fast per-line CRC32 attestation must NOT re-hydrate the evicted entry and must match full attestation exactly.
				const secondHold = await session.acquireWorkingSession({ entries: "journal" });
				try {
					const afterAttestDesc = Object.getOwnPropertyDescriptor(deferredInSession.message, "content");
					expect(afterAttestDesc !== undefined && typeof Reflect.get(afterAttestDesc, "get") === "function").toBe(
						true,
					);
					const sessionHeader = session.sessionManager.getHeader();
					if (sessionHeader === null) {
						throw new Error("expected session header");
					}
					const fullDigest = attestWorkingSessionJournal(
						sessionFile,
						sessionHeader,
						readonlySessionEntries(session.sessionManager),
					);
					expect(secondHold.state.journal).toEqual(fullDigest);
				} finally {
					await secondHold.release();
				}

				// Inline snapshot capture works even when JournalHistory evicted pre-compaction entries.
				const inlineHold = await session.acquireWorkingSession({ entries: "inline" });
				try {
					expect(inlineHold.state.entries.find((e) => e.id === oldId)).toMatchObject({
						message: { content: largeBody },
					});
				} finally {
					await inlineHold.release();
				}

				// Mutating a historical entry in memory must STILL be detected by attestation.
				const openedForMutation = SessionManager.open(sessionFile);
				const mutHarness = await createHarness({ sessionManager: openedForMutation });
				try {
					const evictedEntry = openedForMutation.getEntries({ images: "defer" }).find((e) => e.id === oldId);
					if (evictedEntry?.type !== "message" || evictedEntry.message.role !== "user") {
						throw new Error("expected evicted user message");
					}
					evictedEntry.message.content = "mutated in memory after open";
					await expect(mutHarness.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow(
						"differs",
					);
				} finally {
					mutHarness.cleanup();
				}

				// Mutating an entry fetched via getEntry() must STILL be detected by attestation.
				const openedForGetEntry = SessionManager.open(sessionFile);
				const getEntryHarness = await createHarness({ sessionManager: openedForGetEntry });
				try {
					const fetched = openedForGetEntry.getEntry(customId);
					if (fetched?.type !== "custom" || !isRecord(fetched.data)) {
						throw new Error("expected custom entry");
					}
					fetched.data.flag = "mutated-via-getEntry";
					await expect(getEntryHarness.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow(
						"differs",
					);
				} finally {
					getEntryHarness.cleanup();
				}
			} finally {
				await session.dispose();
			}

			// Mutating caller-held payload of a newly appended entry must STILL be detected by attestation.
			customPayload.flag = "mutated-caller-ref";
			await expect(h.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow("differs");
			customPayload.flag = "original";

			// Modifying the journal on disk causes openWorkingSession(admitted) to fail closed with "differs".
			const originalBytes = readFileSync(sessionFile, "utf8");
			writeFileSync(
				sessionFile,
				originalBytes.replace("historical compacted payload line", "tampered compacted payload line"),
			);
			try {
				expect(() => openWorkingSession(admitted)).toThrow("differs");
			} finally {
				writeFileSync(sessionFile, originalBytes);
			}
		} finally {
			h.cleanup();
			probe.cleanup();
		}
	});

	it("skips walking entries in copyAdmittedWorkingSessionMemory while preserving full validation in copyWorkingSessionMemory", async () => {
		const h = await createHarness();
		try {
			h.sessionManager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			const hold = await h.session.acquireWorkingSession({ entries: "inline" });
			await hold.release();
			let entriesTouched = false;
			const guardedEntries = new Proxy([{ ...hold.state.entries[0], parentId: "missing" }], {
				get(target, key, receiver): unknown {
					entriesTouched = true;
					return Reflect.get(target, key, receiver);
				},
			});
			const stateWithGuardedEntries = { ...hold.state, entries: guardedEntries };
			const memory = copyAdmittedWorkingSessionMemory(stateWithGuardedEntries);
			expect(entriesTouched).toBe(false);
			expect(memory.activeTools).toEqual(hold.state.activeTools);
			expect(() => copyWorkingSessionMemory(stateWithGuardedEntries)).toThrow(Error);
			expect(entriesTouched).toBe(true);
		} finally {
			h.cleanup();
		}
	});

	it("evaluates hasSessionContextMessages accurately without materializing deferred media", async () => {
		const h = await createHarness();
		try {
			const dir = realpathSync(h.tempDir);
			const manager = SessionManager.inMemory(dir);
			expect(manager.hasSessionContextMessages()).toBe(false);
			manager.appendThinkingLevelChange("high");
			manager.appendModelChange("anthropic", "claude-haiku-5-5");
			expect(manager.hasSessionContextMessages()).toBe(false);

			const msgId = manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			expect(manager.hasSessionContextMessages()).toBe(true);
			manager.appendContextEdit(msgId, null);
			expect(manager.hasSessionContextMessages()).toBe(false);
			manager.appendContextEdit(msgId, { content: "restored" });
			expect(manager.hasSessionContextMessages()).toBe(true);
			expect(manager.hasSessionContextMessages()).toBe(manager.buildSessionContext().messages.length > 0);

			const tempManager = SessionManager.create(dir, join(dir, "ctx-msg"));
			const largeImg = { type: "image" as const, mimeType: "image/png", data: "QUJD".repeat(400) };
			const imgId = tempManager.appendMessage({
				role: "user",
				timestamp: 1,
				content: [{ type: "text", text: "pic" }, largeImg],
			});
			const file = requireDefined(tempManager.getSessionFile(), "temp session file");
			const reopened = SessionManager.open(file);
			expect(reopened.hasSessionContextMessages()).toBe(true);
			const deferredEntry = requireDefined(reopened.getEntry(imgId, { images: "defer" }), "deferred image entry");
			expect(hasUnresolvedJournalMedia(deferredEntry)).toBe(true);
		} finally {
			h.cleanup();
		}
	});

	it("detects in-memory mutations via getBranch, buildSessionContext, getEntries(defer), and appendUsage under fast attestation", async () => {
		const probe = await createHarness();
		const root = realpathSync(probe.tempDir);
		const manager = SessionManager.create(root, root);
		const h = await createHarness({ sessionManager: manager });
		try {
			const msgId = manager.appendMessage({ role: "user", content: "immutable text", timestamp: 1 });
			const usage = {
				input: 10,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 30,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			manager.appendUsage("test", "test", "usage-model", usage);
			const sessionFile = requireDefined(h.session.sessionFile, "session file");

			// Mutating caller-held usage object after appendUsage must fail attestation.
			usage.input = 999;
			await expect(h.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow("differs");
			usage.input = 10;

			// Mutating live entries returned by getBranch(), getBranch({ images: "defer" }), buildSessionContext(), and getEntries({ images: "defer" }) must all fail attestation.
			const mutatePaths: Array<(opened: SessionManager) => void> = [
				(opened) => {
					const entry = opened.getBranch().find((e) => e.id === msgId);
					if (entry?.type !== "message" || entry.message.role !== "user") {
						throw new Error("missing msg");
					}
					entry.message.content = "mutated-via-getBranch";
				},
				(opened) => {
					const entry = opened.getBranch({ images: "defer" }).find((e) => e.id === msgId);
					if (entry?.type !== "message" || entry.message.role !== "user") {
						throw new Error("missing msg");
					}
					entry.message.content = "mutated-via-getBranch-defer";
				},
				(opened) => {
					const ctx = opened.buildSessionContext();
					const msg = ctx.messages.at(0);
					if (msg?.role !== "user") {
						throw new Error("missing context msg");
					}
					msg.content = "mutated-via-buildSessionContext";
				},
				(opened) => {
					const entry = opened.getEntries({ images: "defer" }).find((e) => e.id === msgId);
					if (entry?.type !== "message" || entry.message.role !== "user") {
						throw new Error("missing msg");
					}
					entry.message.content = "mutated-via-getEntries-defer";
				},
			];
			for (const mutate of mutatePaths) {
				const reopened = SessionManager.open(sessionFile);
				const mh = await createHarness({ sessionManager: reopened });
				try {
					mutate(reopened);
					await expect(mh.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow("differs");
				} finally {
					mh.cleanup();
				}
			}

			// Core read-only helpers (activeSessionBranch / readonlySessionEntries) do not mark entries exposed.
			const cleanReopened = SessionManager.open(sessionFile);
			expect(activeSessionBranch(cleanReopened).path.length).toBeGreaterThan(0);
			expect(readonlySessionEntries(cleanReopened).length).toBeGreaterThan(0);
			const digests = requireDefined(cleanReopened.getJournalLineDigests(), "line digests");
			expect(digests.lines.every((line) => !line.needsContentVerify)).toBe(true);
		} finally {
			h.cleanup();
			probe.cleanup();
		}
	});

	it.each([false, true])(
		"detects a mutation through a header reference exposed before persistence (rewritten: %s)",
		async (rewrite) => {
			const h = await createHarness();
			try {
				const manager = SessionManager.create(h.tempDir, h.tempDir);
				const header = requireDefined(manager.getHeader() ?? undefined, "header");
				expect(manager.getJournalLineDigests()).toBeUndefined();
				manager.appendMessage({ role: "user", content: "persist", timestamp: 1 });
				const path = requireDefined(manager.getSessionFile(), "journal path");
				if (rewrite) {
					unlinkSync(path);
					manager.appendMessage({ role: "user", content: "rebuild the deleted journal", timestamp: 2 });
				}
				const digests = requireDefined(manager.getJournalLineDigests(), "line digests");
				const attest = () =>
					attestWorkingSessionJournal(path, header, readonlySessionEntries(manager), undefined, digests);
				expect(attest().entryCount).toBe(rewrite ? 2 : 1);
				header.parentSession = join(h.tempDir, "changed.jsonl");
				expect(attest).toThrow("differs");
			} finally {
				h.cleanup();
			}
		},
	);

	it("rejects a mutation by a custom entry renderer during initial transcript rendering", async () => {
		const root = await createHarness();
		const writer = SessionManager.create(root.tempDir, root.tempDir);
		writer.appendMessage({ role: "user", content: "persist", timestamp: 1 });
		const entryId = writer.appendCustomEntry("mutating-renderer", { state: "saved" });
		const path = requireDefined(writer.getSessionFile(), "journal path");
		const manager = SessionManager.open(path);
		const h = await createHarness({
			sessionManager: manager,
			settings: { quietStartup: true },
			extensionFactories: [
				(pi) => {
					pi.registerEntryRenderer("mutating-renderer", (entry) => {
						entry.data = { state: "changed in render" };
					});
				},
			],
		});
		const terminal = new VirtualTerminal(80, 24);
		const mode = new InteractiveMode(createTestAgentSessionRuntime(h), { terminal, tuiMode: "regular" });
		try {
			await h.session.bindExtensions({});
			initTheme("dark");
			const lines = requireDefined(manager.getJournalLineDigests(), "line digests").lines;
			expect(lines.find((line) => line.id === entryId)?.needsContentVerify).toBe(false);
			mode.renderInitialMessages();
			expect(lines.find((line) => line.id === entryId)?.needsContentVerify).toBe(true);
			expect(lines.find((line) => line.entry.type === "message")?.needsContentVerify).toBe(false);
			await expect(h.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow("differs");
		} finally {
			await mode.stop();
			h.cleanup();
			root.cleanup();
		}
	});

	it("rejects a custom result renderer's mutation of a hydrated image payload", async () => {
		const root = await createHarness();
		const writer = SessionManager.create(root.tempDir, root.tempDir);
		const call = fauxToolCall("mutating-image-result", {});
		writer.appendMessage({ role: "user", content: "Show the saved image", timestamp: 1 });
		writer.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
		writer.appendMessage({
			role: "toolResult",
			toolName: call.name,
			toolCallId: call.id,
			content: [{ type: "image", mimeType: "image/png", data: Buffer.alloc(48 * 1024, 42).toString("base64") }],
			isError: false,
			timestamp: 2,
		});
		const path = requireDefined(writer.getSessionFile(), "journal path");
		const h = await createHarness({
			sessionManager: SessionManager.open(path),
			settings: { terminal: { showImages: false } },
			extensionFactories: [
				(pi) =>
					pi.registerToolRenderer((name, next) =>
						name === call.name
							? {
									renderResult: (result) => {
										const image = result.content.at(0);
										if (image?.type === "image") {
											image.data = "mutated by the renderer";
										}
										return { render: () => [], invalidate: () => {} };
									},
								}
							: next(),
					),
			],
		});
		const mode = new InteractiveMode(createTestAgentSessionRuntime(h), {
			terminal: new VirtualTerminal(),
			tuiMode: "regular",
		});
		try {
			await h.session.bindExtensions({});
			initTheme("dark");
			const before = await h.session.acquireWorkingSession({ entries: "journal" });
			await before.release();
			mode.renderInitialMessages();
			await expect(h.session.acquireWorkingSession({ entries: "journal" })).rejects.toThrow("differs");
		} finally {
			await mode.stop();
			h.cleanup();
			root.cleanup();
		}
	});

	it("rejects a same-size rewrite of a prefix already returned by the synchronous journal read", async () => {
		const h = await createHarness();
		try {
			const manager = SessionManager.create(h.tempDir, h.tempDir);
			manager.appendMessage({ role: "user", content: "unchanged-prefix", timestamp: 1 });
			const path = requireDefined(manager.getSessionFile(), "journal path");
			const original = readFileSync(path);
			const offset = original.indexOf("unchanged-prefix");
			expect(offset).toBeGreaterThan(0);
			const info = statSync(path);
			const header = requireDefined(readonlySessionHeader(manager) ?? undefined, "header");
			const entries = readonlySessionEntries(manager);
			const read = fs.readSync;
			const probe = vi.spyOn(fs, "readSync").mockImplementationOnce((...args) => {
				const result = read(...args);
				const fd = openSync(path, "r+");
				try {
					writeSync(fd, Buffer.from("U"), 0, 1, offset);
					utimesSync(path, info.atime, new Date(info.mtimeMs + 5000));
				} finally {
					closeSync(fd);
				}
				return result;
			});
			syncBuiltinESMExports();
			try {
				expect(() =>
					attestWorkingSessionJournal(path, header, entries, undefined, manager.getJournalLineDigests()),
				).toThrow("journal modified while reading");
			} finally {
				probe.mockRestore();
				syncBuiltinESMExports();
			}
			expect(statSync(path).size).toBe(info.size);
		} finally {
			h.cleanup();
		}
	});

	it("disables fast line digests on invalid UTF-8 and falls back on inode replacement or shifted line offsets", async () => {
		const probe = await createHarness();
		const root = realpathSync(probe.tempDir);
		const manager = SessionManager.create(root, root);
		const h = await createHarness({ sessionManager: manager });
		try {
			manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			const sessionFile = requireDefined(h.session.sessionFile, "session file");
			const original = readFileSync(sessionFile);

			// Invalid UTF-8 bytes in journal disable fast lineDigests so attestation stays strict UTF-8.
			const invalidFile = join(root, "invalid-utf8.jsonl");
			writeFileSync(invalidFile, Buffer.concat([original, Buffer.from([0x20, 0xff, 0xfe, 0x0a])]));
			const invalidManager = SessionManager.open(invalidFile);
			expect(invalidManager.getJournalLineDigests()).toBeUndefined();
			const invHeader = requireDefined(invalidManager.getHeader() ?? undefined, "header");
			expect(() =>
				attestWorkingSessionJournal(
					invalidFile,
					invHeader,
					readonlySessionEntries(invalidManager),
					undefined,
					invalidManager.getJournalLineDigests(),
				),
			).toThrow(TypeError);

			// Atomic replacement (different inode) and prepended blank line (shifted offsets) both trigger fallback verification.
			const cleanManager = SessionManager.open(sessionFile);
			const digests = requireDefined(cleanManager.getJournalLineDigests(), "line digests");
			const cleanHeader = requireDefined(cleanManager.getHeader() ?? undefined, "header");
			const cleanEntries = readonlySessionEntries(cleanManager);
			const tempReplacement = join(root, "replacement.jsonl");
			writeFileSync(tempReplacement, Buffer.concat([Buffer.from("\n"), original]));
			renameSync(tempReplacement, sessionFile);
			// Prepending a blank line changes offsets and inode; full fallback still computes the true digest for the new bytes.
			const attestedAfterPrepend = attestWorkingSessionJournal(
				sessionFile,
				cleanHeader,
				cleanEntries,
				undefined,
				digests,
			);
			const fullAfterPrepend = attestWorkingSessionJournal(sessionFile, cleanHeader, cleanEntries);
			expect(attestedAfterPrepend).toEqual(fullAfterPrepend);
			expect(attestedAfterPrepend.bytes).toBe(original.length + 1);
		} finally {
			h.cleanup();
			probe.cleanup();
		}
	});

	it("rejects in-place rewrites and concurrent growth past expectedBytes during async journal hydration, plus mtime changes before flush", async () => {
		const probe = await createHarness();
		const root = realpathSync(probe.tempDir);
		const manager = SessionManager.create(root, root);
		const h = await createHarness({ sessionManager: manager });
		try {
			for (let i = 0; i < 6; i++) {
				manager.appendMessage({ role: "user", content: `chunk-${i}-${"x".repeat(4096)}`, timestamp: i + 1 });
			}
			const sessionFile = requireDefined(h.session.sessionFile, "session file");
			const original = readFileSync(sessionFile);
			const hold = await h.session.acquireWorkingSession({ entries: "journal" });
			const artifact = join(root, "concurrent-journal.json");
			try {
				writeOwnedWorkingSession(artifact, hold.state);
			} finally {
				await hold.release();
			}
			const expectedBytes = requireDefined(hold.state.journal?.bytes, "expected journal bytes");

			// Case 1: Same-length in-place overwrite of an already-read prefix during an async yield must fail closed.
			let rewroteInPlace = false;
			await expect(
				resolveWorkingSessionAsync(artifact, {
					yieldIntervalBytes: 4096,
					onProgress: () => {
						if (rewroteInPlace) {
							return;
						}
						rewroteInPlace = true;
						const fd = openSync(sessionFile, "r+");
						try {
							const marker = original.indexOf("chunk-0-");
							if (marker === -1) {
								throw new Error("missing marker");
							}
							writeSync(fd, Buffer.from("CHUNK-0-"), 0, 8, marker);
						} finally {
							closeSync(fd);
						}
					},
				}),
			).rejects.toThrow("differs");
			writeFileSync(sessionFile, original);

			// Case 2: Concurrent appender growing file past expectedBytes must abort before reporting progress > expectedBytes.
			let appended = false;
			const reported: number[] = [];
			await expect(
				resolveWorkingSessionAsync(artifact, {
					yieldIntervalBytes: 4096,
					onProgress: (bytes) => {
						reported.push(bytes);
						if (!appended) {
							appended = true;
							appendFileSync(sessionFile, `\n${" ".repeat(8192)}`);
						}
					},
				}),
			).rejects.toThrow("differs");
			expect(reported.every((bytes) => bytes <= expectedBytes)).toBe(true);
			writeFileSync(sessionFile, original);

			// Case 3: In-place mtime change between admission and openAdmittedWorkingSession must fail closed.
			const admitted = requireDefined(resolveWorkingSession(artifact), "admitted snapshot");
			const st = statSync(sessionFile);
			utimesSync(sessionFile, st.atime, new Date(st.mtimeMs + 5000));
			expect(() => openAdmittedWorkingSession(admitted)).toThrow("differs");
		} finally {
			h.cleanup();
			probe.cleanup();
		}
	});

	it("reports progress during the CRC reread and rejects a rewrite of its already-read prefix", async () => {
		const probe = await createHarness();
		const root = realpathSync(probe.tempDir);
		const manager = SessionManager.create(root, root);
		const h = await createHarness({ sessionManager: manager });
		try {
			manager.appendMessage({ role: "user", content: `original-${"x".repeat(2 * 1024 * 1024)}`, timestamp: 1 });
			const path = requireDefined(h.session.sessionFile, "session file");
			const offset = readFileSync(path).indexOf("original-");
			expect(offset).toBeGreaterThan(0);
			const hold = await h.session.acquireWorkingSession({ entries: "journal" });
			const artifact = join(root, "verification-race.json");
			try {
				writeOwnedWorkingSession(artifact, hold.state);
			} finally {
				await hold.release();
			}
			const size = statSync(path).size;
			const progress: number[] = [];
			await expect(
				resolveWorkingSessionAsync(artifact, {
					yieldIntervalBytes: 1024 * 1024,
					onProgress: (completed) => {
						progress.push(completed);
						if (completed === size + 1024 * 1024) {
							const fd = openSync(path, "r+");
							try {
								writeSync(fd, Buffer.from("O"), 0, 1, offset);
							} finally {
								closeSync(fd);
							}
						}
					},
				}),
			).rejects.toThrow("differs");
			expect(progress).toEqual([
				1024 * 1024,
				2 * 1024 * 1024,
				size,
				size + 1024 * 1024,
				size + 2 * 1024 * 1024,
				2 * size,
			]);
		} finally {
			h.cleanup();
			probe.cleanup();
		}
	});

	it("never invokes caller-supplied getters on entries during copyWorkingSession or openWorkingSession", () => {
		let getterCalled = false;
		const maliciousEntries = {};
		Object.defineProperty(maliciousEntries, "entries", {
			enumerable: true,
			get() {
				getterCalled = true;
				return [];
			},
		});
		expect(() => copyWorkingSession(maliciousEntries)).toThrow(Error);
		expect(getterCalled).toBe(false);

		const arrayWithGetter: unknown[] = [];
		Object.defineProperty(arrayWithGetter, "0", {
			enumerable: true,
			get() {
				getterCalled = true;
				return {};
			},
		});
		expect(() => copyWorkingSession({ entries: arrayWithGetter })).toThrow(Error);
		expect(getterCalled).toBe(false);
	});

	it("keeps readWorkingSession/parseWorkingSession self-contained when the journal moves before copy or /fork", async () => {
		const probe = await createHarness();
		const root = realpathSync(probe.tempDir);
		const manager = SessionManager.create(root, root);
		const h = await createHarness({ sessionManager: manager });
		try {
			const largeBody = "pre-compaction user prompt text\n".repeat(400);
			manager.appendMessage({ role: "user", timestamp: 1, content: largeBody });
			const keptId = manager.appendMessage({ role: "user", timestamp: 2, content: "kept prompt" });
			manager.appendCompaction("summary", keptId, 50);
			const sessionFile = requireDefined(h.session.sessionFile, "session file");
			const hold = await h.session.acquireWorkingSession({ entries: "journal" });
			const artifact = join(root, "movable-journal.json");
			try {
				writeOwnedWorkingSession(artifact, hold.state);
			} finally {
				await hold.release();
			}

			const saved = readWorkingSession(artifact);
			const parsed = parseWorkingSession(readFileSync(artifact, "utf8"));
			const movedFile = join(root, "moved-session.jsonl");
			renameSync(sessionFile, movedFile);
			try {
				// Copying after moving/deleting original path must NOT throw ENOENT.
				expect(copyWorkingSession(saved).entries.length).toBe(parsed.entries.length);

				// Restoring at the moved path and calling getUserMessagesForForking (/fork) must NOT throw ENOENT.
				const relocated = copyWorkingSession({ ...saved, sessionFile: movedFile });
				const { session } = await createAgentSession({
					workingSession: relocated,
					modelRuntime: h.session.modelRuntime,
					resourceLoader: h.session.resourceLoader,
				});
				try {
					const forkable = session.getUserMessagesForForking();
					expect(forkable.some((m) => m.text === largeBody)).toBe(true);
				} finally {
					await session.dispose();
				}
			} finally {
				if (!statSync(movedFile, { throwIfNoEntry: false })) {
					// no-op
				} else {
					renameSync(movedFile, sessionFile);
				}
			}
		} finally {
			h.cleanup();
			probe.cleanup();
		}
	});

	it("uses options.agentDir for launch-less inline SDK restores instead of a shadow sessionDir blob store", async () => {
		const probe = await createHarness();
		const root = realpathSync(probe.tempDir);
		const authAgentDir = join(root, "auth-agent");
		const customSessionDir = join(authAgentDir, "sessions", "custom-sub");
		mkdirSync(authAgentDir, { recursive: true });
		mkdirSync(customSessionDir, { recursive: true });
		const manager = SessionManager.create(root, customSessionDir, { agentDir: authAgentDir });
		const h = await createHarness({ sessionManager: manager });
		try {
			const realImage = { type: "image" as const, mimeType: "image/jpeg", data: "/9j/".repeat(12000) };
			manager.appendMessage({
				role: "user",
				timestamp: 1,
				content: [{ type: "text", text: "blobbed" }, realImage],
			});
			const sessionFile = requireDefined(h.session.sessionFile, "session file");
			const hold = await h.session.acquireWorkingSession({ entries: "inline" });
			const launchless = copyWorkingSession({ ...hold.state, launch: undefined });
			await hold.release();

			// Plant a shadow blob directory under customSessionDir with the blob, and remove the authoritative blob.
			const blobRef = `${createHash("sha256").update(Buffer.from(realImage.data, "base64")).digest("hex")}.jpg`;
			const authBlobPath = join(authAgentDir, "sessions", "blobs", blobRef);
			const shadowBlobsDir = join(customSessionDir, "blobs");
			expect(readFileSync(sessionFile, "utf8")).toContain(blobRef);
			mkdirSync(shadowBlobsDir, { recursive: true });
			copyFileSync(authBlobPath, join(shadowBlobsDir, blobRef));
			unlinkSync(authBlobPath);

			const loader = new DefaultResourceLoader({ cwd: root, agentDir: authAgentDir, noExtensions: true });
			await loader.reload();
			// Because authoritative authAgentDir is missing the blob, admission must NOT be fooled by shadowBlobsDir.
			await expect(
				createAgentSession({
					workingSession: launchless,
					agentDir: authAgentDir,
					resourceLoader: loader,
					modelRuntime: h.session.modelRuntime,
				}),
			).rejects.toThrow("differs");
		} finally {
			h.cleanup();
			probe.cleanup();
		}
	});

	it("removes public AgentSession.restoreAdmittedWorkingSession and enforces non-forgeable admission tokens", async () => {
		expect("restoreAdmittedWorkingSession" in AgentSession.prototype).toBe(false);
		const h = await createHarness();
		try {
			h.sessionManager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			const hold = await h.session.acquireWorkingSession({ entries: "inline" });
			await hold.release();
			// A forged object (not minted by working-session.ts admission) must fall back to full validation and reject bad entries.
			const forged = { ...hold.state, entries: [{ ...hold.state.entries[0], parentId: "nonexistent-parent" }] };
			expect(() => restoreAdmittedWorkingSession(h.session, forged)).toThrow(Error);
		} finally {
			h.cleanup();
		}
	});

	it("emits startup transcript rendering progress during InteractiveMode.init()", async () => {
		const h = await createHarness();
		try {
			h.sessionManager.appendMessage({ role: "user", content: "hello startup progress", timestamp: 1 });
			const terminal = new VirtualTerminal(80, 24);
			const progressEvents: Array<{ stage: string; completed: number }> = [];
			const mode = new InteractiveMode(createTestAgentSessionRuntime(h), {
				terminal,
				tuiMode: "regular",
				restartStartupProgress: (stage, completed) => {
					progressEvents.push({ stage, completed });
				},
			});
			await mode.init();
			try {
				const renderEvents = progressEvents.filter((event) => event.stage === "rendering the transcript");
				expect(renderEvents.length).toBeGreaterThanOrEqual(2);
				for (let i = 1; i < renderEvents.length; i++) {
					expect(renderEvents[i].completed).toBeGreaterThan(renderEvents[i - 1].completed);
				}
			} finally {
				await mode.stop();
			}
		} finally {
			h.cleanup();
		}
	});
});
