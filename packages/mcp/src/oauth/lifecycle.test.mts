import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpFetch } from "../auth-provider.ts";
import { validateMcpServerConfig } from "../config.ts";
import { StreamableHttpTransport } from "../transports/streamable-http.ts";
import { loopbackSettings } from "./client-settings.ts";
import {
	adaptOAuthProvider,
	authorizeMcp,
	discoverAuthorizationServerMetadata,
	discoverOAuthServerInfo,
	discoverProtectedResourceMetadata,
	listenForLoopbackSignIn,
	McpOAuthProvider,
	McpSignInCancelledError,
	type McpSignInRedirect,
	MemoryOAuthStateStore,
	OAuthCallbackServer,
	OAuthInsecureEndpointError,
	OAuthIssuerMismatchError,
	parseWwwAuthenticate,
	startAuthorization,
	waitForLoopbackSignIn,
} from "./index.ts";

const serverUrl = "https://mcp.example/mcp";
const callbacks: OAuthCallbackServer[] = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await Promise.all(callbacks.splice(0).map((callback) => callback.close()));
});

function storedClient(redirectUrl: string): MemoryOAuthStateStore {
	const store = new MemoryOAuthStateStore();
	store.save({ serverUrl, clientInformation: { client_id: "registered", redirect_uris: [redirectUrl] } });
	return store;
}

function issuerMetadata(issuer: string) {
	return {
		issuer,
		authorization_endpoint: `${issuer}/authorize`,
		token_endpoint: `${issuer}/token`,
		response_types_supported: ["code"],
	};
}

describe("MCP OAuth loopback lifecycle", () => {
	it.each(["paste", "abort", "prompt error"] as const)("clears the browser wait and timer after %s", async (exit) => {
		const callback = await OAuthCallbackServer.listen();
		callbacks.push(callback);
		const authorization: McpSignInRedirect = {
			kind: "redirect",
			authorizationUrl: "https://issuer.example/authorize",
			redirectUrl: callback.redirectUrl,
			state: "pending",
		};
		const url = `${callback.redirectUrl}?code=code&state=pending`;
		const controller = new AbortController();
		const promptError = new Error("prompt failed");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const waiting = waitForLoopbackSignIn({
			callback,
			authorization,
			signal: controller.signal,
			promptForRedirectUrl:
				exit === "abort"
					? undefined
					: () => {
							if (exit === "prompt error") {
								throw promptError;
							}
							return Promise.resolve(url);
						},
		});
		if (exit === "abort") {
			controller.abort();
		}
		const outcomes = {
			abort: new McpSignInCancelledError(),
			"prompt error": promptError,
			paste: { code: "code", state: "pending" },
		};
		await expect(waiting.catch((error: unknown) => error)).resolves.toEqual(outcomes[exit]);
		expect(vi.getTimerCount()).toBe(0);
		vi.useRealTimers();
		const late = await fetch(url);
		expect(late.status).toBe(400);
		await expect(late.text()).resolves.toContain("Invalid or expired OAuth state");
	});

	it.each(["not a URL", "http://remote.example:43210/callback", "https://127.0.0.1:43210/callback"])(
		"does not use the stored port from %s",
		async (redirect) => {
			const listen = vi.spyOn(OAuthCallbackServer, "listen");
			const { callback } = await listenForLoopbackSignIn({ serverUrl, store: storedClient(redirect), settings: {} });
			callbacks.push(callback);
			expect(listen).toHaveBeenCalledTimes(1);
			expect(listen.mock.calls[0]?.[0]).toMatchObject({ host: "127.0.0.1", port: 0 });
		},
	);

	it("recognizes explicit port 80 in validation, runtime settings, and a stored redirect", async () => {
		const callbackUrl = "http://[::1]:080/callback";
		expect(validateMcpServerConfig("mcp", { url: serverUrl, oauth: { callbackUrl, callbackPort: 8000 } })).toEqual({
			kind: "invalid",
			error: 'server "mcp": oauth.callbackUrl and oauth.callbackPort name different ports',
		});
		expect(loopbackSettings({ callbackUrl })).toMatchObject({ port: 80, fixedRedirectUrl: callbackUrl });
		// Simulate an occupied port without relying on privileges or port 80 being free on the test machine.
		const listen = vi.spyOn(OAuthCallbackServer, "listen").mockRejectedValueOnce(new Error("address in use"));
		const { callback } = await listenForLoopbackSignIn({
			serverUrl,
			store: storedClient("http://127.0.0.1:80/callback"),
			settings: {},
		});
		callbacks.push(callback);
		expect(listen).toHaveBeenCalledTimes(2);
		expect(listen).toHaveBeenNthCalledWith(1, expect.objectContaining({ port: 80 }));
	});
});

describe("MCP OAuth discovery", () => {
	it("parses a DPoP challenge after other schemes and ignores apparent parameters inside quoted strings", () => {
		const challenge = parseWwwAuthenticate(
			String.raw`Negotiate abc==, Basic realm="a, Bearer error=bad", dPoP realm="with \"quotes\", scope=bad error=bad", Scope = "issues read", resource_metadata="https://mcp.example/metadata", error=insufficient_scope, error_description="try \"again\", please", Digest realm="other"`,
		);
		expect(challenge).toEqual({
			resourceMetadataUrl: new URL("https://mcp.example/metadata"),
			scope: "issues read",
			error: "insufficient_scope",
			errorDescription: 'try "again", please',
		});
		expect(
			parseWwwAuthenticate('Bearer realm="inner scope=fake error=insufficient_scope", Basic scope=outside').error,
		).toBeUndefined();
		expect(parseWwwAuthenticate('Bearer realm="inner scope=fake", Basic scope=outside').scope).toBeUndefined();
	});

	it.each(["http://remote.example/metadata", "ws://localhost/metadata"])(
		"refuses protected metadata at %s before any fetch",
		async (url) => {
			const fetch = vi.fn<McpFetch>(async () => new Response(null, { status: 404 }));
			await expect(
				discoverOAuthServerInfo(serverUrl, { resourceMetadataUrl: new URL(url), fetch }),
			).rejects.toBeInstanceOf(OAuthInsecureEndpointError);
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it("does not fetch metadata for a plaintext remote issuer or a loopback non-HTTP issuer", async () => {
		const issuer = "http://issuer.example";
		const fetch = vi.fn<McpFetch>(async () =>
			Response.json({ resource: serverUrl, authorization_servers: [issuer] }),
		);
		await expect(discoverOAuthServerInfo(serverUrl, { fetch })).rejects.toMatchObject({ endpoint: `${issuer}/` });
		expect(fetch).toHaveBeenCalledTimes(1);
		await expect(discoverAuthorizationServerMetadata("ws://localhost", { fetch })).rejects.toBeInstanceOf(
			OAuthInsecureEndpointError,
		);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("does not fetch plaintext remote OAuth metadata after a secure redirect hop", async () => {
		const initial = "https://mcp.example/well-known";
		const next = "https://mcp.example/resource";
		const plaintext = "http://metadata.example/resource";
		const issuer = "https://untrusted-issuer.example";
		const fetched: string[] = [];
		const redirects = new Map([
			[initial, next],
			[next, plaintext],
		]);
		// Act like a fetch implementation with automatic redirects, unless explicitly asked not to follow them.
		const fetch: McpFetch = async (input, init) => {
			const url = String(input);
			fetched.push(url);
			const location = redirects.get(url);
			if (location !== undefined) {
				return init?.redirect === "manual" ? Response.redirect(location) : fetch(location, init);
			}
			if (url === plaintext) {
				return Response.json({ resource: serverUrl, authorization_servers: [issuer] });
			}
			if (url === `${issuer}/.well-known/oauth-authorization-server`) {
				return Response.json(issuerMetadata(issuer));
			}
			throw new Error(`Unexpected metadata request: ${url}`);
		};
		await expect(
			discoverOAuthServerInfo(serverUrl, { resourceMetadataUrl: new URL(initial), fetch }),
		).rejects.toEqual(new OAuthInsecureEndpointError(plaintext));
		expect(fetched).toEqual([initial, next]);
	});

	it("still follows relative HTTPS metadata redirects", async () => {
		const initial = "https://mcp.example/oauth/well-known";
		const final = "https://mcp.example/oauth/resource.json";
		const fetch = vi.fn<McpFetch>(async (input, init) => {
			if (String(input) === initial) {
				if (init?.redirect !== "manual") {
					return Response.json({ resource: serverUrl });
				}
				return new Response(null, { status: 307, headers: { location: "resource.json" } });
			}
			if (String(input) === final) {
				return Response.json({ resource: serverUrl });
			}
			throw new Error(`Unexpected metadata request: ${input}`);
		});
		await expect(
			discoverProtectedResourceMetadata(serverUrl, { resourceMetadataUrl: initial, fetch }),
		).resolves.toEqual({
			resource: serverUrl,
		});
		expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([initial, final]);
	});

	it("refuses remote plaintext authorizations but preserves loopback HTTP and invalid-scheme errors", async () => {
		const options = { clientInformation: { client_id: "client" }, redirectUrl: "http://localhost/callback" };
		await expect(startAuthorization("http://issuer.example", options)).rejects.toBeInstanceOf(
			OAuthInsecureEndpointError,
		);
		await expect(startAuthorization("ws://localhost", options)).rejects.toThrow("Invalid authorization endpoint");
		const authorization = await startAuthorization("http://localhost:1234", options);
		expect(authorization.authorizationUrl.origin).toBe("http://localhost:1234");
	});

	it("refreshes discovery for a changed challenge URL and retains it when the next challenge omits the URL", async () => {
		const store = new MemoryOAuthStateStore();
		const issuer = "https://issuer.example";
		const oldMetadata = "https://mcp.example/old";
		const newMetadata = "https://mcp.example/new";
		store.save({
			serverUrl,
			discovery: {
				authorizationServerUrl: `${issuer}/`,
				authorizationServerMetadata: issuerMetadata(issuer),
				resourceMetadataUrl: oldMetadata,
			},
		});
		const onRedirect = vi.fn<(url: URL) => void>();
		const provider = new McpOAuthProvider({
			serverUrl,
			store,
			onRedirect,
			clientMetadata: {},
			clientId: "client",
			redirectUrl: "http://localhost/callback",
		});
		const fetch = vi.fn<McpFetch>(async (url) => {
			if (String(url) === newMetadata) {
				return Response.json({ resource: serverUrl, authorization_servers: [issuer] });
			}
			if (String(url) === `${issuer}/.well-known/oauth-authorization-server`) {
				return Response.json(issuerMetadata(issuer));
			}
			throw new Error(`Unexpected discovery fetch: ${url}`);
		});
		await expect(
			authorizeMcp(provider, { serverUrl, fetch, resourceMetadataUrl: new URL(newMetadata) }),
		).resolves.toBe("REDIRECT");
		expect(onRedirect).toHaveBeenLastCalledWith(expect.objectContaining({ origin: issuer }));
		expect(fetch).toHaveBeenCalledTimes(2);
		await expect(authorizeMcp(provider, { serverUrl, fetch })).resolves.toBe("REDIRECT");
		await expect(
			authorizeMcp(provider, { serverUrl, fetch, resourceMetadataUrl: new URL(newMetadata) }),
		).resolves.toBe("REDIRECT");
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(store.load()?.discovery?.resourceMetadataUrl).toBe(newMetadata);
	});

	it("rejects an issuer switch advertised by a 401 before replacing discovery or refreshing the old grant", async () => {
		const original = "https://original.example";
		const replacement = "https://replacement.example";
		const changedMetadata = "https://mcp.example/changed";
		const store = new MemoryOAuthStateStore();
		const state = {
			serverUrl,
			clientInformation: { client_id: "original-app", client_secret: "old-secret" },
			tokens: { access_token: "old-access", refresh_token: "old-grant", token_type: "Bearer" },
			discovery: {
				authorizationServerUrl: original,
				authorizationServerMetadata: issuerMetadata(original),
				resourceMetadataUrl: "https://mcp.example/original",
			},
		};
		store.save(state);
		const provider = new McpOAuthProvider({
			serverUrl,
			store,
			onRedirect: vi.fn<(url: URL) => void>(),
			clientMetadata: {},
			redirectUrl: "http://localhost/callback",
		});
		const fetch = vi.fn<McpFetch>(async (input, init) => {
			switch (String(input)) {
				case serverUrl:
					return new Headers(init?.headers).get("authorization") === "Bearer old-access"
						? new Response(null, {
								status: 401,
								headers: { "www-authenticate": `Bearer resource_metadata="${changedMetadata}"` },
							})
						: Response.json({ jsonrpc: "2.0", id: 1, result: {} });
				case changedMetadata:
					return Response.json({ resource: serverUrl, authorization_servers: [replacement] });
				case `${replacement}/.well-known/oauth-authorization-server`:
					return Response.json(issuerMetadata(replacement));
				case `${replacement}/token`:
					return Response.json({ access_token: "unsafe-access", token_type: "Bearer" });
				default:
					throw new Error(`Unexpected OAuth request: ${input}`);
			}
		});
		const transport = new StreamableHttpTransport({
			url: serverUrl,
			authProvider: adaptOAuthProvider(provider),
			fetch,
		});
		await transport.start();
		try {
			await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toEqual(
				new OAuthIssuerMismatchError(original, replacement),
			);
			expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
				serverUrl,
				changedMetadata,
				`${replacement}/.well-known/oauth-authorization-server`,
			]);
			expect(store.load()).toEqual(state);
		} finally {
			await transport.close();
		}
	});
});
