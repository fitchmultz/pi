import { afterEach, describe, expect, it, vi } from "vitest";
import { openaiChatGPTOAuth } from "../src/auth/oauth/openai-chatgpt.ts";
import { openaiCodexOAuth } from "../src/auth/oauth/openai-codex.ts";
import type { OAuthCredential, ProviderAuthInteraction } from "../src/auth/types.ts";
import { jsonResponse, neverAbortedSignal, requestUrl, withListeningServer } from "./oauth-test-helpers.ts";

const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const REQUIRED_SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const DEVICE_ID = "e61bbe28-07ef-466d-8e5d-a344f94ab305";
const nativeFetch = globalThis.fetch;

function tokenResponse(scope = REQUIRED_SCOPE) {
	return {
		access_token: "access-token",
		refresh_token: "refresh-token",
		expires_in: 3600,
		id_token: "id-token",
		scope,
	};
}

function stubTokenEndpoint(response: unknown, inspect?: (body: URLSearchParams) => void) {
	const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		expect(requestUrl(input)).toBe(TOKEN_URL);
		inspect?.(new URLSearchParams(String(init?.body)));
		return jsonResponse(response);
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function loginInteraction(options?: {
	callbackClientId?: string;
	onAuthorize?: (url: URL) => void;
}): ProviderAuthInteraction {
	let authorizeUrl: URL | undefined;
	return {
		signal: neverAbortedSignal,
		notify: (event) => {
			if (event.type !== "auth_url") return;
			authorizeUrl = new URL(event.url);
			options?.onAuthorize?.(authorizeUrl);
		},
		prompt: async (prompt) => {
			if (prompt.type !== "manual_code") throw new Error(`Unexpected prompt: ${prompt.type}`);
			if (!authorizeUrl) throw new Error("Authorization URL was not emitted before the callback prompt");
			const callback = new URL(authorizeUrl.searchParams.get("redirect_uri") ?? "");
			callback.searchParams.set("code", "authorization-code");
			callback.searchParams.set("state", authorizeUrl.searchParams.get("state") ?? "");
			if (options?.callbackClientId) callback.searchParams.set("client_id", options.callbackClientId);
			return callback.toString();
		},
	};
}

function connectedCredential(): OAuthCredential {
	return {
		type: "oauth",
		access: "old-access",
		refresh: "old-refresh",
		expires: 0,
		clientId: "oaiapp_existing",
		scopes: REQUIRED_SCOPE.split(" "),
	};
}

describe("OpenAI ChatGPT OAuth", { concurrent: false }, () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("registers a user-owned client and stores its issued ID and granted scopes", async () => {
		let authorizeUrl: URL | undefined;
		let exchangeBody: URLSearchParams | undefined;
		const getDeviceIdAsync = vi.fn(async () => DEVICE_ID);
		const getDeviceId = vi.fn(() => "invalid-fallback-id");
		stubTokenEndpoint(tokenResponse(), (body) => {
			exchangeBody = body;
		});

		const credential = await openaiChatGPTOAuth.login(
			loginInteraction({
				callbackClientId: "oaiapp_issued",
				onAuthorize: (url) => {
					authorizeUrl = url;
				},
			}),
			{ getDeviceId, getDeviceIdAsync },
		);

		expect(getDeviceIdAsync).toHaveBeenCalledExactlyOnceWith(neverAbortedSignal);
		expect(getDeviceId).not.toHaveBeenCalled();
		expect(authorizeUrl?.searchParams.get("client_id")).toBe("dynamic_agent_client");
		expect(authorizeUrl?.searchParams.get("agent_name_hint")).toBe("Pi");
		expect(authorizeUrl?.searchParams.get("ext_agent_host_id")).toBe(`urn:uuid:${DEVICE_ID}`);
		expect(authorizeUrl?.searchParams.get("scope")).toBe(REQUIRED_SCOPE);
		expect(authorizeUrl?.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");
		expect(authorizeUrl?.searchParams.get("resource")).toBe("https://api.openai.com/v1");
		expect(authorizeUrl?.searchParams.get("code_challenge_method")).toBe("S256");
		expect(exchangeBody?.get("client_id")).toBe("oaiapp_issued");
		expect(exchangeBody?.get("code")).toBe("authorization-code");
		expect(exchangeBody?.get("resource")).toBe("https://api.openai.com/v1");
		expect(exchangeBody?.get("code_verifier")).toBeTruthy();
		expect(credential).toMatchObject({
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			clientId: "oaiapp_issued",
			scopes: REQUIRED_SCOPE.split(" "),
		});
	});

	it("ignores unrelated error callbacks before accepting the matching authorization", async () => {
		stubTokenEndpoint(tokenResponse());
		const interaction = loginInteraction({ callbackClientId: "oaiapp_issued" });
		const prompt = interaction.prompt;
		interaction.prompt = async (options) => {
			const correct = await prompt(options);
			const stray = new URL(correct);
			stray.search = "error=access_denied&state=unrelated";
			expect((await nativeFetch(stray)).status).toBe(400);
			expect((await nativeFetch(correct)).status).toBe(200);
			return correct;
		};
		await expect(openaiChatGPTOAuth.login(interaction, { getDeviceId: () => DEVICE_ID })).resolves.toMatchObject({
			clientId: "oaiapp_issued",
		});
	});

	it("fails before exposing authorization when the callback port is occupied", async () => {
		await withListeningServer(1455, "127.0.0.1", async () => {
			const interaction = loginInteraction({ callbackClientId: "oaiapp_issued" });
			const notify = vi.spyOn(interaction, "notify");
			const prompt = vi.spyOn(interaction, "prompt");
			const fetch = stubTokenEndpoint(tokenResponse());
			await expect(openaiChatGPTOAuth.login(interaction, { getDeviceId: () => DEVICE_ID })).rejects.toThrow(
				"Port 1455 is in use",
			);
			expect(notify).not.toHaveBeenCalled();
			expect(prompt).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();
		});
	});

	it.each(["notify", "prompt"] as const)("closes the listener when %s throws", async (method) => {
		const interaction = loginInteraction();
		interaction[method] = () => {
			throw new Error("UI failed");
		};
		await expect(openaiChatGPTOAuth.login(interaction, { getDeviceId: () => DEVICE_ID })).rejects.toThrow(
			"UI failed",
		);
		await withListeningServer(1455, "127.0.0.1", async () => {});
	});

	it("cancels a login when manual input ignores its signal", async () => {
		const controller = new AbortController();
		const interaction = loginInteraction();
		interaction.signal = controller.signal;
		interaction.prompt = () => {
			controller.abort();
			return new Promise(() => {});
		};
		await expect(openaiChatGPTOAuth.login(interaction, { getDeviceId: () => DEVICE_ID })).rejects.toThrow(
			"Login cancelled",
		);
	});

	it("uses the app's agent name as the name hint", async () => {
		let authorizeUrl: URL | undefined;
		stubTokenEndpoint(tokenResponse());

		await openaiChatGPTOAuth.login(
			loginInteraction({
				callbackClientId: "oaiapp_issued",
				onAuthorize: (url) => {
					authorizeUrl = url;
				},
			}),
			{ getDeviceId: () => DEVICE_ID, agentName: "my-app" },
		);

		expect(authorizeUrl?.searchParams.get("agent_name_hint")).toBe("my-app");
	});

	it("rejects registration without an issued client ID", async () => {
		const fetchMock = stubTokenEndpoint(tokenResponse());

		await expect(openaiChatGPTOAuth.login(loginInteraction(), { getDeviceId: () => DEVICE_ID })).rejects.toThrow(
			"registration callback did not contain an issued client ID",
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("rejects a token response that did not grant direct token use", async () => {
		stubTokenEndpoint(tokenResponse("openid profile email offline_access resource.invoke"));

		await expect(
			openaiChatGPTOAuth.login(loginInteraction({ callbackClientId: "oaiapp_issued" }), {
				getDeviceId: () => DEVICE_ID,
			}),
		).rejects.toThrow("grant did not include chatgpt.tokens.use.direct");
	});

	it("requires a device ID before starting authorization", async () => {
		let authorizationStarted = false;
		const interaction = loginInteraction({
			onAuthorize: () => {
				authorizationStarted = true;
			},
		});

		await expect(openaiChatGPTOAuth.login(interaction)).rejects.toThrow("requires a device ID");
		await expect(openaiChatGPTOAuth.login(interaction, { getDeviceId: () => "not-a-uuid" })).rejects.toThrow(
			"requires a device ID",
		);
		expect(authorizationStarted).toBe(false);
	});

	it("requires refresh responses to rotate the refresh token", async () => {
		const { refresh_token: _refreshToken, ...responseWithoutRefresh } = tokenResponse();
		stubTokenEndpoint(responseWithoutRefresh);

		await expect(openaiChatGPTOAuth.refresh(connectedCredential(), neverAbortedSignal)).rejects.toThrow(
			"token response has invalid refresh_token",
		);
	});

	it("refreshes with the credential's issued client ID and stores replacement scopes", async () => {
		let refreshBody: URLSearchParams | undefined;
		stubTokenEndpoint({ ...tokenResponse(), access_token: "new-access", refresh_token: "new-refresh" }, (body) => {
			refreshBody = body;
		});

		const before = Date.now();
		const credential = await openaiChatGPTOAuth.refresh(connectedCredential(), neverAbortedSignal);

		// expires_in is 3600 seconds; the credential expires 3 minutes early so it is refreshed in time.
		expect(credential.expires).toBeGreaterThanOrEqual(before + (3600 - 180) * 1000);
		expect(credential.expires).toBeLessThanOrEqual(Date.now() + (3600 - 180) * 1000);

		expect(refreshBody?.get("grant_type")).toBe("refresh_token");
		expect(refreshBody?.get("client_id")).toBe("oaiapp_existing");
		expect(refreshBody?.get("refresh_token")).toBe("old-refresh");
		expect(refreshBody?.get("resource")).toBe("https://api.openai.com/v1");
		expect(refreshBody?.has("scope")).toBe(false);
		expect(credential).toMatchObject({
			access: "new-access",
			refresh: "new-refresh",
			clientId: "oaiapp_existing",
			scopes: REQUIRED_SCOPE.split(" "),
		});
	});

	it("rejects non-GET callback requests, sets cache-control no-store, and blocks post-settlement replays", async () => {
		const tokenExchangeGate = Promise.withResolvers<Response>();
		let exchangeStarted = false;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				exchangeStarted = true;
				return tokenExchangeGate.promise;
			}),
		);

		let authorizeUrl: URL | undefined;
		const callbackChecks = Promise.withResolvers<void>();
		const loginPromise = openaiChatGPTOAuth.login(
			{
				signal: neverAbortedSignal,
				notify: (event) => {
					if (event.type !== "auth_url") return;
					authorizeUrl = new URL(event.url);
					const redirectUri = authorizeUrl.searchParams.get("redirect_uri") ?? "";
					const state = authorizeUrl.searchParams.get("state") ?? "";
					const validUrl = new URL(redirectUri);
					validUrl.searchParams.set("code", "authorization-code");
					validUrl.searchParams.set("state", state);
					validUrl.searchParams.set("client_id", "oaiapp_issued");

					const wrongStateUrl = new URL(redirectUri);
					wrongStateUrl.searchParams.set("code", "authorization-code");
					wrongStateUrl.searchParams.set("state", "wrong-state");
					wrongStateUrl.searchParams.set("client_id", "oaiapp_issued");

					void (async () => {
						const post = await nativeFetch(validUrl, { method: "POST" });
						expect(post.status).toBe(404);
						expect(post.headers.get("cache-control")).toBe("no-store");

						const badState = await nativeFetch(wrongStateUrl);
						expect(badState.status).toBe(400);
						expect(badState.headers.get("cache-control")).toBe("no-store");

						const first = await nativeFetch(validUrl);
						expect(first.status).toBe(200);
						expect(first.headers.get("cache-control")).toBe("no-store");

						await vi.waitFor(() => expect(exchangeStarted).toBe(true));

						const replay = await nativeFetch(validUrl);
						expect(replay.status).toBe(409);
						expect(replay.headers.get("cache-control")).toBe("no-store");

						tokenExchangeGate.resolve(jsonResponse(tokenResponse()));
					})().then(callbackChecks.resolve, callbackChecks.reject);
				},
				prompt: (prompt) =>
					new Promise((_, reject) => {
						prompt.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					}),
			},
			{ getDeviceId: () => DEVICE_ID },
		);

		try {
			const [credential] = await Promise.all([loginPromise, callbackChecks.promise]);
			expect(credential.clientId).toBe("oaiapp_issued");
		} finally {
			tokenExchangeGate.resolve(jsonResponse(tokenResponse()));
			await loginPromise.catch(() => undefined);
		}
	});
});

// Both browser flows bind port 1455; keep their tests in one sequential file.
describe("OpenAI Codex browser OAuth", { concurrent: false }, () => {
	const accessToken = `e30.${Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }),
	).toString("base64")}.signature`;

	function codexBrowserInteraction(code: string): {
		interaction: ProviderAuthInteraction;
		getAuthUrl: () => string;
	} {
		let authUrl = "";
		return {
			getAuthUrl: () => authUrl,
			interaction: {
				signal: neverAbortedSignal,
				notify: (event) => {
					if (event.type === "auth_url") authUrl = event.url;
				},
				prompt: async (prompt) => {
					if (prompt.type === "select") return "browser";
					if (prompt.type !== "manual_code") throw new Error(`Unexpected prompt: ${prompt.type}`);
					const state = new URL(authUrl).searchParams.get("state");
					return `http://localhost:1455/auth/callback?code=${code}&state=${state}`;
				},
			},
		};
	}

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("uses the app's agent name as the browser login originator", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ access_token: accessToken, refresh_token: "refresh", expires_in: 3600 })),
		);

		const { interaction, getAuthUrl } = codexBrowserInteraction("pasted-code");
		await openaiCodexOAuth.login(interaction, { agentName: "my-app" });

		expect(new URL(getAuthUrl()).searchParams.get("originator")).toBe("my-app");
	});

	it("falls back to the pasted redirect URL when the fixed callback port is taken", async () => {
		await withListeningServer(1455, "127.0.0.1", async () => {
			let exchangeBody: URLSearchParams | undefined;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
					expect(requestUrl(input)).toBe("https://auth.openai.com/oauth/token");
					exchangeBody = new URLSearchParams(String(init?.body));
					return jsonResponse({
						access_token: accessToken,
						refresh_token: "refresh",
						expires_in: 3600,
					});
				}),
			);

			const { interaction } = codexBrowserInteraction("pasted-code");
			const credential = await openaiCodexOAuth.login(interaction);

			expect(credential.accountId).toBe("acct");
			expect(exchangeBody?.get("code")).toBe("pasted-code");
			expect(exchangeBody?.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
		});
	});

	it("generates browser OAuth state synchronously with Web Crypto getRandomValues", async () => {
		const originalGetRandomValues = crypto.getRandomValues.bind(crypto);
		vi.spyOn(crypto, "getRandomValues").mockImplementation(((array: ArrayBufferView<ArrayBuffer>) => {
			if (array instanceof Uint8Array && array.length === 16) {
				for (let i = 0; i < array.length; i++) array[i] = i;
				return array;
			}
			return originalGetRandomValues(array);
		}) as typeof crypto.getRandomValues);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				jsonResponse({
					access_token: accessToken,
					refresh_token: "refresh",
					expires_in: 3600,
				}),
			),
		);

		const { interaction, getAuthUrl } = codexBrowserInteraction("code");
		await openaiCodexOAuth.login(interaction);

		expect(new URL(getAuthUrl()).searchParams.get("state")).toBe("000102030405060708090a0b0c0d0e0f");
	});
});
