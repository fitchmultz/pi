import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { stream as streamCompletions, streamSimple as streamSimpleCompletions } from "../src/api/openai-completions.ts";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { envApiKeyAuth } from "../src/auth/helpers.ts";
import { createModels, createProvider, type ModelsSimpleStreamOptions } from "../src/models.ts";
import type { Api, FetchFunction, Model, ProviderHeaders, SimpleStreamOptions } from "../src/types.ts";
import {
	type ClientIdentity,
	formatUserAgent,
	getAttributionHeaders,
	getIdentityHeaders,
	mergeClientIdentity,
	PI_ATTRIBUTION,
	withClientIdentity,
} from "../src/utils/identity.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { PI_AI_VERSION } from "../src/utils/version.ts";

const ACME = { name: "acme", url: "https://acme.example" };

const runtime = process.versions.bun ? `bun/${process.versions.bun}` : `node/${process.version}`;

function target(provider: string, baseUrl: string) {
	return { provider, baseUrl };
}

function completionsModel(provider: string, baseUrl: string, headers?: Record<string, string>) {
	return {
		id: "test-model",
		name: "Test Model",
		api: "openai-completions",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
		...(headers ? { headers } : {}),
	} satisfies Model<"openai-completions">;
}

function capturingFetch(): { fetch: FetchFunction; headers: () => Headers } {
	let captured: Headers | undefined;
	const fetch: FetchFunction = async (input, init) => {
		captured = new Request(input, init).headers;
		const chunks = [
			{ id: "chatcmpl-identity", choices: [{ delta: { content: "ok" }, finish_reason: null, index: 0 }] },
			{
				id: "chatcmpl-identity",
				choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
				usage: { prompt_tokens: 1, completion_tokens: 1 },
			},
		];
		const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
	};
	return {
		fetch,
		headers: () => {
			if (!captured) throw new Error("no request was sent");
			return captured;
		},
	};
}

const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });

describe("client identity", () => {
	it("keeps the version constant in sync with package.json", () => {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
		expect(PI_AI_VERSION).toBe(pkg.version);
	});

	it("formats user agents", () => {
		expect(formatUserAgent()).toBe(`pi/${PI_AI_VERSION} (${process.platform}; ${runtime}; ${process.arch}) pi-ai`);
		expect(formatUserAgent({ version: "9.9.9" })).toBe(
			`pi/9.9.9 (${process.platform}; ${runtime}; ${process.arch}) pi-ai`,
		);
		expect(formatUserAgent({ version: "9.9.9", client: "pi-coding-agent" })).toBe(
			`pi/9.9.9 (${process.platform}; ${runtime}; ${process.arch}) pi-coding-agent`,
		);
		expect(formatUserAgent({ userAgent: "short", version: "9.9.9" })).toBe("pi pi-ai");
		expect(formatUserAgent({ userAgent: "short", client: "pi-durable" })).toBe("pi pi-durable");
		expect(formatUserAgent({ version: "9.9.9", client: "" })).toBe(
			`pi/9.9.9 (${process.platform}; ${runtime}; ${process.arch})`,
		);
		expect(formatUserAgent({ userAgent: "short", client: "" })).toBe("pi");
		expect(formatUserAgent({ userAgent: { custom: "acme/1.0" } })).toBe("acme/1.0");
		expect(formatUserAgent({ userAgent: { custom: "acme/1.0" }, client: "pi-coding-agent" })).toBe("acme/1.0");
	});

	it("merges identities field by field", () => {
		expect(mergeClientIdentity(undefined, undefined)).toBeUndefined();
		expect(
			mergeClientIdentity(
				{ attribution: PI_ATTRIBUTION, userAgent: "short", client: "pi-agent-core" },
				{ attribution: undefined, version: "1.0.0" },
			),
		).toEqual({ attribution: PI_ATTRIBUTION, userAgent: "short", client: "pi-agent-core", version: "1.0.0" });
		expect(mergeClientIdentity({ client: "pi-agent-core" }, { client: "pi-coding-agent" })).toEqual({
			client: "pi-coding-agent",
		});
		expect(mergeClientIdentity({ attribution: PI_ATTRIBUTION }, { attribution: null })).toEqual({
			attribution: null,
		});
	});

	it("sends no attribution unless enabled", () => {
		const openRouter = target("openrouter", "https://openrouter.ai/api/v1");
		expect(getAttributionHeaders(openRouter)).toEqual({});
		expect(getAttributionHeaders(openRouter, { attribution: null })).toEqual({});
		expect(getIdentityHeaders(openRouter)).toEqual({ "User-Agent": formatUserAgent({ client: "" }) });
	});

	it("adds the client token only to first-party requests: pi.dev and its subdomains", () => {
		const userAgent = (baseUrl: string, identity?: ClientIdentity) =>
			getIdentityHeaders(target("custom", baseUrl), { userAgent: "short", ...identity })["User-Agent"];
		expect(userAgent("https://pi.dev/api")).toBe("pi pi-ai");
		expect(userAgent("https://radius.pi.dev/v1", { client: "pi-coding-agent" })).toBe("pi pi-coding-agent");
		expect(userAgent("https://radius.pi.dev/v1", { client: "" })).toBe("pi");
		expect(userAgent("https://openrouter.ai/api/v1", { client: "pi-coding-agent" })).toBe("pi");
		expect(userAgent("https://notpi.dev/v1", { client: "pi-coding-agent" })).toBe("pi");
		expect(userAgent("https://pi.dev.example.com/v1", { client: "pi-coding-agent" })).toBe("pi");
		expect(userAgent("not a url", { client: "pi-coding-agent" })).toBe("pi");
	});

	it("attributes OpenRouter requests", () => {
		const openRouter = target("openrouter", "https://openrouter.ai/api/v1");
		expect(getAttributionHeaders(openRouter, { attribution: PI_ATTRIBUTION })).toEqual({
			"HTTP-Referer": "https://pi.dev",
			"X-OpenRouter-Title": "pi",
			"X-OpenRouter-Categories": "cli-agent",
		});
		expect(
			getAttributionHeaders(openRouter, {
				attribution: { ...ACME, categories: ["cli-agent", "cloud-agent"] },
			}),
		).toEqual({
			"HTTP-Referer": "https://acme.example",
			"X-OpenRouter-Title": "acme",
			"X-OpenRouter-Categories": "cli-agent,cloud-agent",
		});
		expect(getAttributionHeaders(openRouter, { attribution: { ...ACME, categories: [] } })).toEqual({
			"HTTP-Referer": "https://acme.example",
			"X-OpenRouter-Title": "acme",
		});
		// Custom providers routed through OpenRouter, including legacy base URLs that are not valid URLs.
		expect(
			getAttributionHeaders(target("custom", "not-a-url-openrouter.ai"), { attribution: PI_ATTRIBUTION }),
		).toMatchObject({ "X-OpenRouter-Title": "pi" });
	});

	it("attributes NVIDIA NIM requests with a capitalized name and OpenCode requests with the name", () => {
		expect(
			getAttributionHeaders(target("nvidia", "https://example.test/v1"), { attribution: PI_ATTRIBUTION }),
		).toEqual({
			"X-BILLING-INVOKE-ORIGIN": "Pi",
		});
		expect(
			getAttributionHeaders(target("custom-nim", "https://integrate.api.nvidia.com/v1"), { attribution: ACME }),
		).toEqual({ "X-BILLING-INVOKE-ORIGIN": "Acme" });
		expect(
			getAttributionHeaders(target("opencode", "https://opencode.ai/zen/v1"), { attribution: PI_ATTRIBUTION }),
		).toEqual({
			"x-opencode-client": "pi",
		});
		expect(getAttributionHeaders(target("custom", "https://opencode.ai/zen/v1"), { attribution: ACME })).toEqual({
			"x-opencode-client": "acme",
		});
	});

	it("does not attribute NVIDIA models routed through gateways to NVIDIA", () => {
		expect(
			getAttributionHeaders(target("openrouter", "https://openrouter.ai/api/v1"), { attribution: PI_ATTRIBUTION }),
		).not.toHaveProperty("X-BILLING-INVOKE-ORIGIN");
		expect(
			getAttributionHeaders(target("vercel-ai-gateway", "https://ai-gateway.vercel.sh/v1"), {
				attribution: PI_ATTRIBUTION,
			}),
		).toEqual({});
	});
});

describe("client identity in requests", () => {
	it("observes prepared requests through Models and its identity wrapper without changing replay options", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("openrouter", async () => ({
			type: "api_key",
			key: "stored",
			env: { PI_CACHE_RETENTION: "short" },
		}));
		const read = vi.spyOn(credentials, "read");
		const model = completionsModel("openrouter", "https://openrouter.ai/api/v1");
		const models = createModels({ credentials });
		models.setProvider(
			createProvider({
				id: "openrouter",
				auth: { apiKey: envApiKeyAuth("Test", []) },
				models: [model],
				api: { stream: streamCompletions, streamSimple: streamSimpleCompletions },
			}),
		);
		for (const target of [models, withClientIdentity(models, { attribution: ACME })]) {
			const order: string[] = [];
			const capture = capturingFetch();
			const options: ModelsSimpleStreamOptions = {
				fetch: async (input, init) => {
					order.push("fetch");
					return capture.fetch(input, init);
				},
				transformHeaders: async (headers) => {
					order.push("headers");
					return { ...headers, "X-Prepared": "yes" };
				},
			};
			const onPrepared = vi.fn((_model: Model<Api>, _options: SimpleStreamOptions) => {
				order.push("prepared");
			});
			const result = await target.streamSimple(model, context, options, onPrepared).result();
			expect(result.stopReason).toBe("stop");
			expect(onPrepared).toHaveBeenCalledOnce();
			const [preparedModel, preparedOptions] = onPrepared.mock.calls[0]!;
			expect(preparedModel).toBe(model);
			expect(preparedOptions).toMatchObject({
				apiKey: "stored",
				env: { PI_CACHE_RETENTION: "short" },
				headers: { "X-Prepared": "yes" },
			});
			expect(preparedOptions).not.toHaveProperty("transformHeaders");
			expect(capture.headers().get("authorization")).toBe("Bearer stored");
			expect(capture.headers().get("x-prepared")).toBe("yes");
			expect(order).toEqual(["headers", "prepared", "fetch"]);
			expect(options.apiKey).toBeUndefined();
			expect(options.env).toBeUndefined();
			expect(options.transformHeaders).toBeDefined();
			const controller = new AbortController();
			const fetch = vi.fn<FetchFunction>();
			const cancelled = await target
				.streamSimple(model, context, { signal: controller.signal, fetch }, () => controller.abort())
				.result();
			expect(cancelled.stopReason).toBe("aborted");
			expect(fetch).not.toHaveBeenCalled();
		}
		expect(read).toHaveBeenCalledTimes(4);
	});

	it("delegates mutable availability with provider-local auth diagnostics unchanged", async () => {
		const models = createModels();
		const healthy = completionsModel("healthy", "https://example.test/v1");
		models.setProvider(
			createProvider({
				id: "healthy",
				models: [healthy],
				auth: { apiKey: { name: "Test", resolve: async () => ({ auth: { apiKey: "key" } }) } },
				api: { stream: streamCompletions, streamSimple: streamSimpleCompletions },
			}),
		);
		models.setProvider(
			createProvider({
				id: "broken",
				models: [completionsModel("broken", "https://example.test/v1")],
				auth: {
					apiKey: {
						name: "Broken",
						check: async () => {
							throw new Error("auth unavailable");
						},
						resolve: async () => undefined,
					},
				},
				api: { stream: streamCompletions, streamSimple: streamSimpleCompletions },
			}),
		);
		const getAvailability = vi.spyOn(models, "getAvailability");
		const wrapped = withClientIdentity(models, { attribution: PI_ATTRIBUTION });
		const options = { signal: new AbortController().signal };
		const pending = wrapped.getAvailability(options);
		expect(getAvailability).toHaveBeenCalledExactlyOnceWith(options);
		expect(pending).toBe(getAvailability.mock.results[0].value);
		const result = await pending;
		expect(result.available).toEqual([healthy]);
		expect(result.auth.has("healthy")).toBe(true);
		expect([...result.errors.keys()]).toEqual(["broken"]);
		expect(result.errors.get("broken")?.message).toContain("auth unavailable");
	});

	it("applies the identity below model and request headers", async () => {
		const capture = capturingFetch();
		const model = completionsModel("openrouter", "https://openrouter.ai/api/v1", {
			"X-OpenRouter-Title": "model-title",
		});
		await streamCompletions(model, context, {
			apiKey: "key",
			fetch: capture.fetch,
			identity: { attribution: PI_ATTRIBUTION, userAgent: "short" },
			headers: { "HTTP-Referer": null } as ProviderHeaders,
		}).result();

		const headers = capture.headers();
		expect(headers.get("user-agent")).toBe("pi");
		expect(headers.get("x-openrouter-title")).toBe("model-title");
		expect(headers.has("http-referer")).toBe(false);
	});

	it("keeps impersonating model headers over the identity User-Agent", async () => {
		const capture = capturingFetch();
		const model = completionsModel("github-copilot", "https://api.githubcopilot.com", {
			"User-Agent": "GitHubCopilotChat/0.35.0",
		});
		await streamCompletions(model, context, {
			apiKey: "key",
			fetch: capture.fetch,
			identity: { userAgent: { custom: "acme" } },
		}).result();

		expect(capture.headers().get("user-agent")).toBe("GitHubCopilotChat/0.35.0");
	});

	it("merges request identity over the Models and wrapper identities", async () => {
		// The provider id selects OpenRouter attribution; the pi.dev host shows the client token.
		const model = completionsModel("openrouter", "https://radius.pi.dev/v1");
		const attribution = (name: string) => ({ name, url: "https://acme.example" });
		const models = createModels({ identity: { attribution: attribution("models"), userAgent: "short" } });
		models.setProvider(
			createProvider({
				id: "openrouter",
				auth: { apiKey: { name: "Test", resolve: async () => ({ auth: { apiKey: "key" } }) } },
				models: [model],
				api: { stream: streamCompletions, streamSimple: streamSimpleCompletions },
			}),
		);
		const send = async (target: typeof models, identity?: ClientIdentity) => {
			const capture = capturingFetch();
			await target.streamSimple(model, context, { fetch: capture.fetch, identity }).result();
			return capture.headers();
		};

		const fromModels = await send(models);
		expect(fromModels.get("user-agent")).toBe("pi pi-ai");
		expect(fromModels.get("x-openrouter-title")).toBe("models");

		const wrapped = withClientIdentity(models, { attribution: attribution("wrapper"), client: "pi-durable" });
		const fromWrapper = await send(wrapped);
		expect(fromWrapper.get("user-agent")).toBe("pi pi-durable");
		expect(fromWrapper.get("x-openrouter-title")).toBe("wrapper");
		expect(wrapped.getModel("openrouter", "test-model")).toBe(model);
		// A MutableModels stays mutable.
		wrapped.deleteProvider("openrouter");
		expect(models.getProvider("openrouter")).toBeUndefined();
		models.setProvider(
			createProvider({
				id: "openrouter",
				auth: { apiKey: { name: "Test", resolve: async () => ({ auth: { apiKey: "key" } }) } },
				models: [model],
				api: { stream: streamCompletions, streamSimple: streamSimpleCompletions },
			}),
		);

		const fromRequest = await send(wrapped, { attribution: null, client: "pi-coding-agent" });
		expect(fromRequest.has("x-openrouter-title")).toBe(false);
		expect(fromRequest.get("user-agent")).toBe("pi pi-coding-agent");
	});

	it("sends the OpenCode session header to custom providers pointing at OpenCode", async () => {
		const model = completionsModel("custom-opencode", "https://opencode.ai/zen/v1");
		const models = createModels();
		models.setProvider(
			createProvider({
				id: "custom-opencode",
				auth: { apiKey: { name: "Test", resolve: async () => ({ auth: { apiKey: "key" } }) } },
				models: [model],
				api: { stream: streamCompletions, streamSimple: streamSimpleCompletions },
			}),
		);
		const send = async (headers?: ProviderHeaders) => {
			const capture = capturingFetch();
			await models.streamSimple(model, context, { fetch: capture.fetch, sessionId: "session-1", headers }).result();
			return capture.headers();
		};

		expect((await send()).get("x-opencode-session")).toBe("session-1");
		expect((await send({ "X-OpenCode-Session": "configured" })).get("x-opencode-session")).toBe("configured");
	});
});
