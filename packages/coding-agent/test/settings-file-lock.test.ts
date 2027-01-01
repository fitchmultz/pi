import { spawnSync } from "node:child_process";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileSettingsStorage } from "../src/core/settings-manager.ts";

const settingsModule = new URL("../src/core/settings-manager.ts", import.meta.url).href;
const atomicFileModule = new URL("../src/utils/atomic-file.ts", import.meta.url).href;
const writer = `
import lockfile from "proper-lockfile";
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { FileSettingsStorage } from ${JSON.stringify(settingsModule)};
import { atomicWriteFileSync } from ${JSON.stringify(atomicFileModule)};

const [cwd, agentDir, destination, version] = process.argv.slice(1);
const edit = (current) => JSON.stringify({ ...JSON.parse(current ?? "{}"), skills: ["concurrent.ts"] });
if (version === "current") {
  const result = new FileSettingsStorage(cwd, agentDir).tryWithLock("global", edit);
  console.log(result.kind);
} else if (version === "fail-unpublish") {
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (path) => {
    if (path === destination + ".lock") throw Object.assign(new Error("unlink denied"), { code: "EPERM" });
    return unlink(path);
  };
  syncBuiltinESMExports();
  const storage = new FileSettingsStorage(cwd, agentDir);
  assert.throws(() => storage.tryWithLock("global", edit), { code: "EPERM" });
  console.log("unpublish blocked");
} else {
  let release;
  try {
    release = lockfile.lockSync(destination, { realpath: false, stale: 10_000 });
  } catch {
    console.log("locked");
  }
  if (release) {
    try {
      atomicWriteFileSync(destination, edit(readFileSync(destination, "utf8")));
      console.log("complete");
    } finally {
      release();
    }
  }
}
`;

// PIF-492
describe("settings lock interoperability", () => {
	let cwd: string;
	let agentDir: string;
	let path: string;
	let otherHome: string;
	let storage: FileSettingsStorage;

	beforeEach(() => {
		cwd = mkdtempSync(join(realpathSync.native(tmpdir()), "pi-settings-lock-"));
		agentDir = join(cwd, "agent");
		otherHome = join(cwd, "other-home");
		mkdirSync(agentDir);
		mkdirSync(otherHome);
		path = join(agentDir, "settings.json");
		writeFileSync(path, '{"theme":"dark"}');
		storage = new FileSettingsStorage(cwd, agentDir);
	});

	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	function writeSkills(version: "legacy" | "current" | "fail-unpublish") {
		const result = spawnSync(
			process.execPath,
			["--input-type=module", "--eval", writer, "--", cwd, agentDir, path, version],
			{ env: { ...process.env, HOME: otherHome, USERPROFILE: otherHome }, encoding: "utf8", timeout: 5000 },
		);
		expect(result.error).toBeUndefined();
		expect(result.status, result.stderr).toBe(0);
		return result.stdout.trim();
	}

	function editTheme(current: string | undefined) {
		return JSON.stringify({ ...JSON.parse(current ?? "{}"), theme: "light" });
	}

	it.each(["legacy", "current"] as const)(
		"excludes a %s writer in a different home during the read/modify/write",
		(version) => {
			expect(
				storage.tryWithLock("global", (current) => {
					expect(writeSkills(version)).toBe("locked");
					return editTheme(current);
				}).kind,
			).toBe("complete");
			expect(writeSkills(version)).toBe("complete");
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ theme: "light", skills: ["concurrent.ts"] });
		},
	);

	it("excludes the current writer while a legacy writer holds the directory", () => {
		const release = lockfile.lockSync(path, { realpath: false, stale: 10_000 });
		try {
			const initial = readFileSync(path, "utf8");
			expect(writeSkills("current")).toBe("locked");
			writeFileSync(path, editTheme(initial));
		} finally {
			release();
		}
		expect(writeSkills("current")).toBe("complete");
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ theme: "light", skills: ["concurrent.ts"] });
	});

	it("does not take an aged legacy directory from a still-live writer", () => {
		const release = lockfile.lockSync(path, { realpath: false, stale: 10_000 });
		try {
			const stale = new Date(Date.now() - 20_000);
			utimesSync(`${path}.lock`, stale, stale);
			expect(writeSkills("current")).toBe("locked");
		} finally {
			release();
		}
	});

	it("keeps the current lock and both edits when legacy tries its stale rmdir", () => {
		expect(
			storage.tryWithLock("global", (current) => {
				const marker = `${path}.lock`;
				const stale = new Date(Date.now() - 20_000);
				utimesSync(marker, stale, stale);
				expect(writeSkills("legacy")).toBe("locked");
				expect(lstatSync(marker).isDirectory()).toBe(false);
				expect(writeSkills("current")).toBe("locked");
				return editTheme(current);
			}).kind,
		).toBe("complete");
		expect(writeSkills("legacy")).toBe("complete");
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ theme: "light", skills: ["concurrent.ts"] });
		expect(readdirSync(agentDir)).toEqual(["settings.json"]);
	});

	it("reads without a claim and leaves an unrelated marker alone", () => {
		storage.withLock(
			"global",
			(current): undefined => {
				expect(current).toBe('{"theme":"dark"}');
				expect(readdirSync(agentDir)).toEqual(["settings.json"]);
			},
			{ readOnly: true },
		);
		const marker = `${path}.lock`;
		writeFileSync(marker, "unrelated file");
		expect(writeSkills("current")).toBe("locked");
		expect(readFileSync(marker, "utf8")).toBe("unrelated file");
	});

	it("retains a recoverable claim when unpublication is denied", () => {
		expect(writeSkills("fail-unpublish")).toBe("unpublish blocked");
		expect(lstatSync(`${path}.lock`).isDirectory()).toBe(false);
		expect(storage.tryWithLock("global", editTheme).kind).toBe("complete");
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ theme: "light", skills: ["concurrent.ts"] });
		expect(readdirSync(agentDir)).toEqual(["settings.json"]);
	});
});
