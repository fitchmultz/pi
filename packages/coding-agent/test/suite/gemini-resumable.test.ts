import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { expect, it } from "vitest";
import googleApiExtension from "../../src/extensions/google-api/index.ts";
import { createHarness, createTestUiContext } from "./harness.ts";

const helium = getBuiltinModel("google", "gemini-helium");
const neon = getBuiltinModel("google", "gemini-4-neon");
const payload = { model: helium.id, input: "hello", service_tier: "flex" };

it("opts in only the current session and follows the routed Gemini API on every request", async () => {
	const { session, cleanup } = await createHarness({ extensionFactories: [googleApiExtension] });
	try {
		const notices: string[] = [];
		await session.bindExtensions({ uiContext: createTestUiContext({ notify: (text) => notices.push(text) }) });
		const runner = session.extensionRunner;
		expect(runner.hasHandlers("before_provider_request")).toBe(false);
		await session.prompt("/gemini-resumable status");
		expect(notices).toEqual(["Gemini resumable mode: off"]);
		await session.prompt("/gemini-resumable on");
		await session.prompt("/gemini-resumable status");
		expect(notices.at(-1)).toBe("Gemini resumable mode: on");

		const gateway = {
			...helium,
			baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta",
		};
		for (const model of [gateway, neon]) {
			const request = { ...payload, model: model.id };
			expect(await runner.emitBeforeProviderRequest(request, model)).toEqual({
				...request,
				background: true,
				stream: true,
			});
		}
		for (const model of [
			{ ...helium, api: "google-generative-ai" },
			{ ...helium, provider: "google-ai-ultra" },
			{ ...helium, id: "gemini-3.8-flash" },
			session.model,
		]) {
			expect(await runner.emitBeforeProviderRequest(payload, model)).toBe(payload);
		}
		for (const optOut of [{ store: false }, { background: false }, { background: true }, { stream: false }]) {
			const request = { ...payload, ...optOut };
			expect(await runner.emitBeforeProviderRequest(request, helium)).toBe(request);
		}
		expect(notices).toHaveLength(3);
		await session.prompt("/gemini-resumable off");
		expect(runner.hasHandlers("before_provider_request")).toBe(false);
		expect(await runner.emitBeforeProviderRequest(payload, helium)).toBe(payload);
	} finally {
		cleanup();
	}
});

it("consumes --gemini-resumable at startup without saving it for another session", async () => {
	const { session, cleanup } = await createHarness({ extensionFactories: [googleApiExtension] });
	try {
		const runner = session.extensionRunner;
		expect(runner.getFlags().get("gemini-resumable")?.type).toBe("boolean");
		runner.setFlagValue("gemini-resumable", true);
		await session.bindExtensions({ uiContext: createTestUiContext() });
		expect(runner.getFlagValues().has("gemini-resumable")).toBe(false);
		expect(await runner.emitBeforeProviderRequest(payload, helium)).toMatchObject({ background: true, stream: true });
		await session.prompt("/gemini-resumable");
		expect(await runner.emitBeforeProviderRequest(payload, helium)).toBe(payload);
	} finally {
		cleanup();
	}
});
