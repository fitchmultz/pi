import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	clearConfigValueCache,
	refreshConfigValueCache,
	refreshConfigValueCacheAsync,
	resolveConfigValue,
	resolveConfigValueAsync,
	resolveConfigValueUncached,
} from "../src/core/resolve-config-value.ts";
import * as shellModule from "../src/utils/shell.ts";

describe("resolveConfigValue", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-config-value-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		clearConfigValueCache();
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
		clearConfigValueCache();
		vi.restoreAllMocks();
	});

	test("resolves literals, environment templates, and escapes", () => {
		process.env.TEST_CONFIG_LEFT = "left";
		process.env.TEST_CONFIG_RIGHT = "right";
		try {
			expect(resolveConfigValue("literal-key")).toBe("literal-key");
			expect(resolveConfigValue("$TEST_CONFIG_LEFT")).toBe("left");
			expect(resolveConfigValue("$" + "{TEST_CONFIG_LEFT}_$TEST_CONFIG_RIGHT")).toBe("left_right");
			expect(resolveConfigValue("$$TEST_CONFIG_LEFT")).toBe("$TEST_CONFIG_LEFT");
			expect(resolveConfigValue("$!literal-$TEST_CONFIG_RIGHT")).toBe("!literal-right");
		} finally {
			delete process.env.TEST_CONFIG_LEFT;
			delete process.env.TEST_CONFIG_RIGHT;
		}
	});

	test("uses credential-scoped environment before process.env", () => {
		process.env.TEST_CONFIG_SCOPED = "process";
		try {
			expect(resolveConfigValue("$TEST_CONFIG_SCOPED", { TEST_CONFIG_SCOPED: "credential" })).toBe("credential");
		} finally {
			delete process.env.TEST_CONFIG_SCOPED;
		}
	});

	test("executes shell commands and trims their output", () => {
		expect(resolveConfigValue("!echo '  spaced-key  '")).toBe("spaced-key");
		expect(resolveConfigValue("!printf 'line1\\nline2'")).toBe("line1\nline2");
		expect(resolveConfigValue("!echo 'hello world' | tr ' ' '-'")).toBe("hello-world");
	});

	test.each(["!exit 1", "!nonexistent-command-12345", "!printf ''"])(
		"returns undefined when command resolution fails: %s",
		(command) => {
			expect(resolveConfigValue(command)).toBeUndefined();
		},
	);

	test("caches successful and failed commands until explicitly cleared", () => {
		const counterFile = join(tempDir, "counter");
		writeFileSync(counterFile, "0");
		const escapedPath = counterFile.replace(/\\/g, "/").replace(/"/g, '\\"');
		const success = `!sh -c 'count=$(cat "${escapedPath}"); echo $((count + 1)) > "${escapedPath}"; echo value'`;

		expect(resolveConfigValue(success)).toBe("value");
		expect(resolveConfigValue(success)).toBe("value");
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("1");

		clearConfigValueCache();
		expect(resolveConfigValue(success)).toBe("value");
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("2");

		const failure = `!sh -c 'count=$(cat "${escapedPath}"); echo $((count + 1)) > "${escapedPath}"; exit 1'`;
		expect(resolveConfigValue(failure)).toBeUndefined();
		expect(resolveConfigValue(failure)).toBeUndefined();
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("3");

		const keyFile = join(tempDir, "key");
		writeFileSync(keyFile, "initial");
		const escapedKeyPath = keyFile.replace(/\\/g, "/").replace(/"/g, '\\"');
		const refreshable = `!sh -c 'cat "${escapedKeyPath}"'`;
		expect(resolveConfigValue(refreshable)).toBe("initial");
		writeFileSync(keyFile, "");
		expect(refreshConfigValueCache(refreshable)).toBeUndefined();
		expect(resolveConfigValue(refreshable)).toBe("initial");
		writeFileSync(keyFile, "rotated");
		expect(refreshConfigValueCache(refreshable)).toBe("rotated");
		expect(resolveConfigValue(refreshable)).toBe("rotated");
	});

	test("does not cache environment values", () => {
		process.env.TEST_CONFIG_DYNAMIC = "first";
		try {
			expect(resolveConfigValue("$TEST_CONFIG_DYNAMIC")).toBe("first");
			process.env.TEST_CONFIG_DYNAMIC = "second";
			expect(resolveConfigValue("$TEST_CONFIG_DYNAMIC")).toBe("second");
		} finally {
			delete process.env.TEST_CONFIG_DYNAMIC;
		}
	});

	test("uncached resolution executes a command on every call", () => {
		const counterFile = join(tempDir, "uncached-counter");
		writeFileSync(counterFile, "0");
		const escapedPath = counterFile.replace(/\\/g, "/").replace(/"/g, '\\"');
		const command = `!sh -c 'count=$(cat "${escapedPath}"); echo $((count + 1)) > "${escapedPath}"; echo value'`;
		expect(resolveConfigValueUncached(command)).toBe("value");
		expect(resolveConfigValueUncached(command)).toBe("value");
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("2");
	});

	test("uses stdin when the configured Windows shell requires it", () => {
		if (process.platform === "win32") return;
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		vi.spyOn(shellModule, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-s"],
			commandTransport: "stdin",
		});
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			const expansion = "$" + "{name}";
			expect(resolveConfigValueUncached(`!name='World'; echo "Hello, ${expansion}!"`)).toBe("Hello, World!");
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}
	});

	// #12340: Git Bash cuts quoted arguments after about 8 KB and splits unquoted ones at newlines.
	const hostBash = process.platform === "win32" ? `${process.env.ProgramFiles}\\Git\\bin\\bash.exe` : "/bin/bash";
	test.skipIf(!existsSync(hostBash))("passes the command in an environment variable to Windows bash", () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		const config = shellModule.getShellConfig(hostBash);
		if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		expect(config.commandTransport).toBe("env");
		vi.spyOn(shellModule, "getShellConfig").mockReturnValue(config);

		expect(resolveConfigValueUncached(`!# ${"a ".repeat(10_000)}\necho value`)).toBe("value");
		expect(resolveConfigValueUncached("!true\nfalse")).toBeUndefined();
	});

	test("resolveConfigValueAsync ignores large stderr output when resolving a command credential", async () => {
		const cmd = `!node -e "process.stderr.write('x'.repeat(2 * 1024 * 1024)); process.stdout.write('secret-key')"`;
		await expect(resolveConfigValueAsync(cmd)).resolves.toBe("secret-key");
	});

	test("resolveConfigValueAsync falls back to the default shell when Windows bash discovery throws", async () => {
		if (process.platform === "win32") return;
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		const getShellConfigSpy = vi.spyOn(shellModule, "getShellConfig").mockImplementation(() => {
			// Restore host platform once the win32 branch enters getShellConfig so the fallback
			// default shell spawns `/bin/sh` instead of `cmd.exe` on POSIX test hosts.
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
			throw new Error("No bash shell found");
		});
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			await expect(resolveConfigValueAsync("!echo fallback-key")).resolves.toBe("fallback-key");
			expect(getShellConfigSpy).toHaveBeenCalledTimes(1);
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}
	});

	test("resolveConfigValueAsync settles immediately on failure even if a grandchild holds stdout open", async () => {
		if (process.platform === "win32") return;
		const start = performance.now();
		await expect(resolveConfigValueAsync("!(sleep 5 &) && exit 1")).resolves.toBeUndefined();
		expect(performance.now() - start).toBeLessThan(2000);
	});

	test("resolveConfigValueAsync settles at the deadline even if a grandchild holds stdout open after exit 0", async () => {
		if (process.platform === "win32") return;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const start = performance.now();
			const pending = resolveConfigValueAsync("!printf key; sleep 5 &");
			await vi.advanceTimersByTimeAsync(10_000);
			await expect(pending).resolves.toBeUndefined();
			expect(performance.now() - start).toBeLessThan(1500);
		} finally {
			vi.useRealTimers();
		}
	});

	test.each([refreshConfigValueCache, refreshConfigValueCacheAsync])(
		"in-flight resolveConfigValueAsync cannot overwrite a newer %s result",
		async (refresh) => {
			const startedFile = join(tempDir, "started");
			const releaseFile = join(tempDir, "release");
			// First invocation (async) signals startup and waits for releaseFile before printing "stale";
			// subsequent invocation (forced refresh) sees startedFile and prints "rotated" immediately.
			const script = [
				"const fs=require('fs');",
				`const s=${JSON.stringify(startedFile)},r=${JSON.stringify(releaseFile)};`,
				"if(!fs.existsSync(s)){fs.writeFileSync(s,'1');const t=setInterval(()=>{if(fs.existsSync(r)){clearInterval(t);process.stdout.write('stale');}},10);}",
				"else{process.stdout.write('rotated');}",
			].join("");
			const cmd = `!node -e ${JSON.stringify(script)}`;

			const inFlight = resolveConfigValueAsync(cmd);
			await vi.waitFor(() => expect(existsSync(startedFile)).toBe(true));
			expect(await refresh(cmd)).toBe("rotated");
			writeFileSync(releaseFile, "go", "utf8");
			await expect(inFlight).resolves.toBe("stale");
			expect(resolveConfigValue(cmd)).toBe("rotated");
			await expect(resolveConfigValueAsync(cmd)).resolves.toBe("rotated");
		},
	);
});
