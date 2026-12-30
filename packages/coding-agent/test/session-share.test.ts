import type { ExecFileException } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const childProcessMocks = vi.hoisted(() => ({
	spawn: vi.fn(),
	execFile: vi.fn(),
}));

vi.mock("node:child_process", () => childProcessMocks);

import { initTheme } from "../src/core/theme/theme.ts";
import { shareSession } from "../src/modes/interactive/session-share.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("shareSession", () => {
	beforeAll(() => initTheme("dark"));
	beforeEach(() => {
		vi.clearAllMocks();
		childProcessMocks.execFile.mockImplementation((_command, _args, done: (error: null) => void) => {
			queueMicrotask(() => done(null));
		});
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	it("keeps concurrent session exports isolated", async () => {
		const uploads: string[] = [];
		childProcessMocks.spawn.mockImplementation((_command, args: string[]) => {
			uploads.push(readFileSync(args.at(-1)!, "utf8"));
			const child = Object.assign(new EventEmitter(), {
				stdout: new PassThrough(),
				stderr: new PassThrough(),
				kill: vi.fn(),
			});
			queueMicrotask(() => {
				child.stdout.end(`https://gist.github.com/test/${uploads.length}\n`);
				child.stderr.end();
				child.emit("close", 0);
			});
			return child;
		});

		const aWritten = deferred();
		const bWritten = deferred();
		const releaseB = deferred();
		const errors: string[] = [];
		const context = (name: "A" | "B") => ({
			session: {
				sessionManager: {
					getSessionId: () => name,
					getCwd: () => "/tmp",
					getBranch: () => [],
					getNormalizedBranch: () => [],
					getHeader: () => null,
					getSessionFile: () => undefined,
				},
				state: { systemPrompt: name, tools: [] },
				settingsManager: { getSessionShareDestination: () => "auto" },
				modelRuntime: { getProvider: () => undefined },
				exportToHtml: async (filePath: string) => {
					writeFileSync(filePath, name);
					if (name === "A") {
						aWritten.resolve();
						await bWritten.promise;
					} else {
						bWritten.resolve();
						await releaseB.promise;
					}
				},
			},
			ui: { setFocus() {}, requestRender() {} },
			editorContainer: { clear() {}, addChild() {} },
			editor: {},
			showStatus() {},
			showError(message: string) {
				errors.push(message);
			},
		});

		const shareA = shareSession(context("A") as never);
		await aWritten.promise;
		const shareB = shareSession(context("B") as never);
		await bWritten.promise;
		await shareA;
		releaseB.resolve();
		await shareB;

		expect(uploads).toEqual(["A", "B"]);
		expect(errors).toEqual([]);
	});

	// #10870: users need persistent gist shares even when Radius authentication is configured.
	it("forces gist sharing without checking Radius authentication", async () => {
		const getProvider = vi.fn(() => ({ id: "radius" }));
		childProcessMocks.spawn.mockImplementation((_command, args: string[]) => {
			const child = Object.assign(new EventEmitter(), {
				stdout: new PassThrough(),
				stderr: new PassThrough(),
				kill: vi.fn(),
			});
			queueMicrotask(() => {
				child.stdout.end("https://gist.github.com/test/forced-gist\n");
				child.stderr.end();
				child.emit("close", 0);
			});
			expect(readFileSync(args.at(-1)!, "utf8")).toBe("html");
			return child;
		});
		const statuses: string[] = [];

		await shareSession({
			session: {
				sessionManager: {
					getSessionId: () => "gist",
					getCwd: () => "/tmp",
					getBranch: () => [],
					getNormalizedBranch: () => [],
					getHeader: () => null,
					getSessionFile: () => undefined,
				},
				state: { systemPrompt: "", tools: [] },
				settingsManager: { getSessionShareDestination: () => "gist" },
				modelRuntime: { getProvider },
				exportToHtml: async (filePath: string) => writeFileSync(filePath, "html"),
			},
			ui: { setFocus() {}, requestRender() {} },
			editorContainer: { clear() {}, addChild() {} },
			editor: {},
			showStatus: (message: string) => statuses.push(message),
			showError: vi.fn(),
		} as never);

		expect(getProvider).not.toHaveBeenCalled();
		expect(childProcessMocks.spawn).toHaveBeenCalledWith("gh", [
			"gist",
			"create",
			"--public=false",
			expect.any(String),
		]);
		expect(statuses[0]).toContain("https://pi.dev/session/#forced-gist");
	});

	// #10585: /share runs from the editor's submit handler, so a full or unwritable temp dir must not throw.
	it("reports a temp dir it cannot write to", async () => {
		const missing = join(tmpdir(), `pi-share-missing-${process.pid}`, "tmp");
		for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, missing);
		const errors: string[] = [];

		await shareSession({
			session: {},
			ui: {},
			editorContainer: {},
			editor: {},
			showStatus: vi.fn(),
			showError: (message: string) => errors.push(message),
		} as never);

		expect(errors).toEqual([expect.stringMatching(/^Failed to export session: ENOENT/)]);
		expect(childProcessMocks.spawn).not.toHaveBeenCalled();
	});

	it("reports missing Radius authentication when Radius is forced", async () => {
		const errors: string[] = [];

		await shareSession({
			session: {
				sessionManager: {
					getSessionId: () => "radius",
					getCwd: () => "/tmp",
					getBranch: () => [],
					getNormalizedBranch: () => [],
					getHeader: () => null,
					getSessionFile: () => undefined,
				},
				state: { systemPrompt: "", tools: [] },
				settingsManager: { getSessionShareDestination: () => "radius" },
				modelRuntime: { getProvider: () => undefined },
			},
			ui: { setFocus() {}, requestRender() {} },
			editorContainer: { clear() {}, addChild() {} },
			editor: {},
			showStatus: vi.fn(),
			showError: (message: string) => errors.push(message),
		} as never);

		expect(errors).toEqual(["Radius authentication is not configured. Run '/login radius' first."]);
		expect(childProcessMocks.execFile).not.toHaveBeenCalled();
		expect(childProcessMocks.spawn).not.toHaveBeenCalled();
	});

	it.each([
		{ code: "ENOENT", message: "GitHub CLI (gh) is not installed. Install it from https://cli.github.com/" },
		{ code: 1, message: "GitHub CLI is not logged in. Run 'gh auth login' first." },
	])("reports GitHub auth check failure $code after the async check returns", async ({ code, message }) => {
		const authChecked = Promise.withResolvers<(error: ExecFileException) => void>();
		childProcessMocks.execFile.mockImplementationOnce((_command, _args, done: (error: ExecFileException) => void) =>
			authChecked.resolve(done),
		);
		const context = shareContext();
		const sharing = shareSession(context as never);
		const finish = await authChecked.promise;
		expect(childProcessMocks.execFile).toHaveBeenCalledWith("gh", ["auth", "status"], expect.any(Function));
		expect(context.showError).not.toHaveBeenCalled();
		finish(Object.assign(new Error("check failed"), { code }));
		await sharing;
		expect(context.showError).toHaveBeenCalledExactlyOnceWith(message);
		expect(childProcessMocks.spawn).not.toHaveBeenCalled();
	});

	it.each([
		["https://credential.example/v1", "https://provider.example/v1", "https://credential.example"],
		[undefined, "provider.example/v1", "https://provider.example"],
		[undefined, undefined, "https://fallback.example"],
	])("uploads to the resolved Radius gateway (credential %s, provider %s)", async (credential, provider, origin) => {
		vi.stubEnv("PI_RADIUS_GATEWAY", "fallback.example");
		const context = shareContext("radius", {
			getProvider: vi.fn(() => ({ baseUrl: provider })),
			getAuth: vi.fn(async () => ({ auth: { baseUrl: credential, apiKey: "fixture-token" } })),
		});
		const upload = vi.fn<typeof fetch>(async () =>
			Response.json({ artifact: { canonical_url: `${origin}/result` } }),
		);
		vi.stubGlobal("fetch", upload);
		await shareSession(context as never);
		expect(upload).toHaveBeenCalledExactlyOnceWith(
			new URL(`${origin}/v1/artifacts?visibility=organization&title=Pi+session`),
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({ Authorization: "Bearer fixture-token" }),
			}),
		);
		expect(context.showStatus).toHaveBeenCalledWith(expect.stringContaining(`${origin}/result`));
		expect(context.showError).not.toHaveBeenCalled();
		expect(childProcessMocks.execFile).not.toHaveBeenCalled();
	});
});

function shareContext(
	destination: "gist" | "radius" = "gist",
	modelRuntime: { getProvider: () => unknown; getAuth: () => Promise<unknown> } = {
		getProvider: () => undefined,
		getAuth: async () => undefined,
	},
) {
	return {
		session: {
			sessionManager: {
				getSessionId: () => "share",
				getCwd: () => "/tmp",
				getBranch: () => [],
				getNormalizedBranch: () => [],
				getHeader: () => null,
				getSessionFile: () => undefined,
			},
			state: { systemPrompt: "", tools: [] },
			settingsManager: { getSessionShareDestination: () => destination },
			modelRuntime,
		},
		ui: { setFocus() {}, requestRender() {} },
		editorContainer: { clear() {}, addChild() {} },
		editor: {},
		showStatus: vi.fn<(message: string) => void>(),
		showError: vi.fn<(message: string) => void>(),
	};
}
