import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import * as transport from "../../src/core/http-dispatcher.ts";
import { createHarness } from "./harness.ts";
import { createTestInteractiveView } from "./ui-harness.ts";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

it("only starts warming when the editor enters ordinary prompt text", async () => {
	const harness = await createHarness();
	onTestFinished(() => harness.cleanup());
	const { view } = await createTestInteractiveView(harness);
	const warm = vi.spyOn(harness.session, "prewarmForInput").mockResolvedValue();
	const editor = view.defaultEditor;
	for (const text of ["   ", "  /model", "", " !pwd", "!!ls", ""]) {
		editor.setText(text);
	}
	expect(warm).not.toHaveBeenCalled();
	editor.handleInput("h");
	editor.handleInput("i");
	expect(warm).toHaveBeenCalledTimes(1);
	editor.setText("");
	editor.handleInput("a");
	expect(warm).toHaveBeenCalledTimes(2);
});

it("coalesces concurrent auth work and only warms the resolved HTTPS route while idle and online", async () => {
	const harness = await createHarness({ models: [{ id: "one" }, { id: "two" }] });
	onTestFinished(() => harness.cleanup());
	const { session } = harness;
	const runtime = session.modelRuntime;
	const connect = vi.spyOn(transport, "preconnectSessionHttp").mockImplementation(() => undefined);
	const auth = vi.spyOn(runtime, "getAuth");
	vi.stubEnv("PI_OFFLINE", "1");
	runtime.setOffline(false);
	await session.prewarmForInput();
	vi.stubEnv("PI_OFFLINE", undefined);
	const idle = vi.spyOn(session, "isIdle", "get").mockReturnValue(false);
	await session.prewarmForInput();
	idle.mockRestore();
	expect(auth).not.toHaveBeenCalled();

	const resolution = { auth: { apiKey: "faux", baseUrl: "https://routed.invalid" }, source: "test" };
	const pending = Promise.withResolvers<typeof resolution>();
	auth.mockReturnValueOnce(pending.promise);
	const warming = session.prewarmForInput();
	await session.prewarmForInput();
	pending.resolve(resolution);
	await warming;
	expect(auth).toHaveBeenCalledTimes(1);
	expect(connect).toHaveBeenCalledWith(
		{ httpIdleTimeoutMs: session.settingsManager.getHttpIdleTimeoutMs(), httpProxy: undefined },
		resolution.auth.baseUrl,
	);
	const two = harness.getModel("two");
	if (!two) {
		throw new Error("Expected model two");
	}
	await session.setModel(two);
	auth.mockRejectedValueOnce(new Error("defer to real request"));
	await session.prewarmForInput();
	expect(auth).toHaveBeenCalledTimes(2);
	expect(connect).toHaveBeenCalledTimes(1);
	await session.prewarmForInput();
	expect(auth).toHaveBeenCalledTimes(3);
	expect(connect).toHaveBeenCalledTimes(2);
});

it("refreshes an expiring stored OAuth login once before the request", async () => {
	const harness = await createHarness();
	onTestFinished(() => harness.cleanup());
	const model = harness.getModel();
	const runtime = harness.session.modelRuntime;
	const old = { access: "old", refresh: "old-refresh", expires: Date.now() + 30_000 };
	const refreshToken = vi.fn<() => Promise<typeof old>>(async () => ({
		access: "fresh",
		refresh: "rotated",
		expires: Date.now() + 3_600_000,
	}));
	await harness.authStorage.modify(model.provider, async () => ({ type: "oauth", ...old }));
	runtime.registerProvider(model.provider, {
		...runtime.getRegisteredProviderConfig(model.provider),
		oauth: {
			name: "Test",
			login: async () => old,
			refreshToken,
			getApiKey: (credential) => credential.access,
		},
	});
	vi.stubEnv("PI_OFFLINE", undefined);
	runtime.setOffline(false);
	vi.spyOn(transport, "preconnectSessionHttp").mockImplementation(() => undefined);
	await harness.session.prewarmForInput();
	expect(refreshToken).toHaveBeenCalledTimes(1);
	expect((await runtime.getAuth(model))?.auth.apiKey).toBe("fresh");
	expect(refreshToken).toHaveBeenCalledTimes(1);
});

it("leaves uncached request-time shell commands for the actual submission", async () => {
	const harness = await createHarness();
	onTestFinished(() => harness.cleanup());
	const { session } = harness;
	const runtime = session.modelRuntime;
	const model = harness.getModel();
	vi.stubEnv("PI_OFFLINE", undefined);
	runtime.setOffline(false);
	runtime.registerProvider(model.provider, {
		...runtime.getRegisteredProviderConfig(model.provider),
		headers: { "X-Dynamic": "!echo request-time" },
	});
	const auth = vi.spyOn(runtime, "getAuth");
	await session.prewarmForInput();
	expect(auth).not.toHaveBeenCalled();
	expect((await runtime.getAuth(model))?.auth.headers).toMatchObject({ "X-Dynamic": "request-time" });
});
