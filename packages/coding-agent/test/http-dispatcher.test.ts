// vitest: isolated (restoring Undici's global dispatcher leaves Pi's module-level active dispatcher set)
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import * as undici from "undici";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	applyHttpProxySettings,
	configureHttpDispatcher,
	formatHttpIdleTimeoutMs,
	getSessionHttpFetch,
	HTTP_IDLE_TIMEOUT_CHOICES,
	preconnectSessionHttp,
} from "../src/core/http-dispatcher.ts";

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY"] as const;
const DISPATCHER_PROXY_ENV_KEYS = [...PROXY_ENV_KEYS, "http_proxy", "https_proxy", "NO_PROXY", "no_proxy"] as const;

async function startOriginAndConnectProxy(requireConnectLine = false): Promise<{
	originPort: number;
	proxyPort: number;
	proxyRequestLines: string[];
}> {
	const origin = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("origin");
	});
	await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
	const originAddress = origin.address();
	if (!originAddress || typeof originAddress === "string") {
		throw new Error("Origin did not bind to a TCP port");
	}

	const proxyRequestLines: string[] = [];
	const proxySockets = new Set<net.Socket>();
	const proxy = net.createServer((client) => {
		proxySockets.add(client);
		client.on("close", () => proxySockets.delete(client));
		client.once("data", (data) => {
			const [requestLine = ""] = data.toString().split("\r\n");
			proxyRequestLines.push(requestLine);
			if (requireConnectLine && !requestLine.startsWith("CONNECT ")) {
				client.end("HTTP/1.1 501 Not Implemented\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
				return;
			}
			const upstream = net.connect(originAddress.port, "127.0.0.1", () => {
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				client.pipe(upstream).pipe(client);
			});
			proxySockets.add(upstream);
			upstream.on("close", () => proxySockets.delete(upstream));
			upstream.on("error", () => client.destroy());
			client.on("error", () => upstream.destroy());
		});
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	const proxyAddress = proxy.address();
	if (!proxyAddress || typeof proxyAddress === "string") {
		throw new Error("Proxy did not bind to a TCP port");
	}

	onTestFinished(async () => {
		for (const socket of proxySockets) {
			socket.destroy();
		}
		origin.closeAllConnections();
		await Promise.all([
			new Promise<void>((resolve) => proxy.close(() => resolve())),
			new Promise<void>((resolve) => origin.close(() => resolve())),
		]);
	});
	return { originPort: originAddress.port, proxyPort: proxyAddress.port, proxyRequestLines };
}

async function tlsOrigin(SNICallback?: tls.TlsOptions["SNICallback"]) {
	const dir = mkdtempSync(join(tmpdir(), "pi-preconnect-"));
	const defaults = tls.getCACertificates();
	onTestFinished(() => {
		tls.setDefaultCACertificates(defaults);
		rmSync(dir, { recursive: true, force: true });
	});
	const result = spawnSync("openssl", [
		"req",
		"-x509",
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:P-256",
		"-nodes",
		"-subj",
		"/CN=localhost",
		"-addext",
		"subjectAltName=IP:127.0.0.1,DNS:localhost",
		"-days",
		"1",
		"-keyout",
		join(dir, "key"),
		"-out",
		join(dir, "cert"),
	]);
	if (result.status !== 0) {
		throw result.error ?? new Error(result.stderr.toString());
	}
	const cert = readFileSync(join(dir, "cert"), "utf8");
	tls.setDefaultCACertificates([cert]);
	const requests: http.IncomingMessage[] = [];
	const connections: tls.TLSSocket[] = [];
	const server = https.createServer(
		{ key: readFileSync(join(dir, "key")), cert, minVersion: "TLSv1.3", SNICallback },
		(req, res) => {
			requests.push(req);
			res.end("ok");
		},
	);
	server.on("secureConnection", (socket) => connections.push(socket));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(() => {
		server.close();
		server.closeAllConnections();
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Expected TCP listener");
	}
	return { server, connections, requests, url: `https://127.0.0.1:${address.port}/v1` };
}

describe("http proxy settings", () => {
	beforeEach(() => {
		for (const key of PROXY_ENV_KEYS) {
			vi.stubEnv(key, undefined);
		}
	});

	it("applies httpProxy to HTTP_PROXY and HTTPS_PROXY and ignores empty values", () => {
		applyHttpProxySettings("   ");
		expect(process.env.HTTP_PROXY).toBeUndefined();
		expect(process.env.HTTPS_PROXY).toBeUndefined();

		applyHttpProxySettings("http://127.0.0.1:7890");
		expect(process.env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
		expect(process.env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
	});

	it("updates and clears setting-owned proxy env vars without overriding caller-provided ones", () => {
		vi.stubEnv("HTTP_PROXY", "http://caller-http:8080");

		applyHttpProxySettings("http://settings-a:7890");
		expect(process.env.HTTP_PROXY).toBe("http://caller-http:8080");
		expect(process.env.HTTPS_PROXY).toBe("http://settings-a:7890");

		applyHttpProxySettings("http://settings-b:7890");
		expect(process.env.HTTP_PROXY).toBe("http://caller-http:8080");
		expect(process.env.HTTPS_PROXY).toBe("http://settings-b:7890");

		applyHttpProxySettings(undefined);
		expect(process.env.HTTP_PROXY).toBe("http://caller-http:8080");
		expect(process.env.HTTPS_PROXY).toBeUndefined();

		vi.stubEnv("HTTPS_PROXY", "http://env-https:8080");
		applyHttpProxySettings("http://settings:7890");
		expect(process.env.HTTPS_PROXY).toBe("http://env-https:8080");
	});
});

describe("http dispatcher", () => {
	const originalDispatcher = undici.getGlobalDispatcher();

	beforeEach(() => {
		for (const key of DISPATCHER_PROXY_ENV_KEYS) {
			vi.stubEnv(key, undefined);
		}
	});

	afterEach(async () => {
		const dispatcher = undici.getGlobalDispatcher();
		if (dispatcher !== originalDispatcher) {
			await dispatcher.close();
			undici.setGlobalDispatcher(originalDispatcher);
		}
		vi.restoreAllMocks();
	});

	it.each([1000, 0])(
		"hands one silent TLS connection to the selected dispatcher (timeout %i)",
		async (httpIdleTimeoutMs) => {
			const { server, connections, requests, url } = await tlsOrigin();
			configureHttpDispatcher(1000);
			const settings = { httpIdleTimeoutMs };
			const connected = once(server, "secureConnection");
			preconnectSessionHttp(settings, url);
			preconnectSessionHttp(settings, `${url}/chat`);
			await connected;
			expect(requests).toHaveLength(0);
			const send = getSessionHttpFetch(settings) ?? fetch;
			const response = await send(`${url}/chat`, { method: "POST", body: "hello" });
			expect(await response.text()).toBe("ok");
			expect(requests).toHaveLength(1);
			expect(requests[0].method).toBe("POST");
			expect(connections).toHaveLength(1);
			expect(requests[0].socket).toBe(connections[0]);
		},
	);

	it("joins a pending TLS handshake on immediate submit instead of aborting and redialing", async () => {
		const hello = Promise.withResolvers<() => void>();
		const { connections, requests, url } = await tlsOrigin((_name, done) => hello.resolve(() => done(null)));
		const target = url.replace("127.0.0.1", "localhost");
		configureHttpDispatcher(1000);
		const dial = vi.spyOn(tls, "connect");
		preconnectSessionHttp({ httpIdleTimeoutMs: 1000 }, target);
		const response = fetch(target, { method: "POST", body: "pasted" });
		const finishHandshake = await hello.promise;
		expect(connections).toHaveLength(0);
		finishHandshake();
		expect(await (await response).text()).toBe("ok");
		// Counting completed handshakes alone would miss an aborted first dial.
		expect(dial).toHaveBeenCalledTimes(1);
		expect(connections).toHaveLength(1);
		expect(requests).toHaveLength(1);
	});

	it.each(["idle timeout", "replacement", "close", "destroy", "origin change"])(
		"releases unused TLS sockets on %s",
		async (reason) => {
			const { server, connections, requests, url } = await tlsOrigin();
			const httpIdleTimeoutMs = reason === "idle timeout" ? 100 : 0;
			configureHttpDispatcher(httpIdleTimeoutMs);
			const connected = once(server, "secureConnection");
			preconnectSessionHttp({ httpIdleTimeoutMs }, url);
			await connected;
			// Destroying before the server's TLS tickets drain can reset the peer.
			const closed = new Promise<void>((resolve) => connections[0].once("close", () => resolve()));
			if (reason === "origin change") {
				const next = await tlsOrigin();
				const ready = once(next.server, "secureConnection");
				preconnectSessionHttp({ httpIdleTimeoutMs }, next.url);
				await ready;
				await closed;
				expect(await fetch(next.url).then((response) => response.text())).toBe("ok");
				expect(next.connections).toHaveLength(1);
			} else if (reason === "replacement") {
				configureHttpDispatcher(2000);
			} else if (reason === "close" || reason === "destroy") {
				const dispatcher = undici.getGlobalDispatcher();
				if (reason === "close") {
					await dispatcher.close();
				} else {
					await dispatcher.destroy();
				}
				undici.setGlobalDispatcher(originalDispatcher);
			}
			await closed;
			expect(requests).toHaveLength(0);
		},
	);

	it("never opens direct connections for proxied, non-HTTPS or host-managed transports", async () => {
		const tcp = vi.spyOn(net, "connect").mockImplementation(() => {
			throw new Error("Unexpected direct TCP connection");
		});
		const connect = vi.spyOn(tls, "connect").mockImplementation(() => {
			throw new Error("Unexpected direct connection");
		});
		const settings = { httpIdleTimeoutMs: 1000 };
		const url = "https://example.invalid/v1";
		vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:1");
		vi.stubEnv("NO_PROXY", "*");
		configureHttpDispatcher(1000);
		preconnectSessionHttp(settings, url);
		vi.stubEnv("HTTPS_PROXY", undefined);
		configureHttpDispatcher(1000);
		preconnectSessionHttp({ ...settings, httpProxy: "http://127.0.0.1:1" }, url);
		preconnectSessionHttp(settings, "http://example.invalid");
		const dispatcher = undici.getGlobalDispatcher();
		const custom = new undici.Agent();
		try {
			undici.setGlobalDispatcher(custom);
			preconnectSessionHttp(settings, url);
		} finally {
			undici.setGlobalDispatcher(dispatcher);
			await custom.close();
		}
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			throw new Error("Unexpected host fetch");
		});
		preconnectSessionHttp(settings, url);
		expect(tcp).not.toHaveBeenCalled();
		expect(connect).not.toHaveBeenCalled();
	});

	// #247: a caught request rejection must not leave a stream error that terminates Node.
	it("rejects malformed encoded responses without terminating the process", () => {
		const result = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`
import assert from "node:assert/strict";
import net from "node:net";
import { getGlobalDispatcher } from "undici";
import { configureHttpDispatcher } from ${JSON.stringify(new URL("../src/core/http-dispatcher.ts", import.meta.url).href)};

for (const key of ${JSON.stringify(DISPATCHER_PROXY_ENV_KEYS)}) delete process.env[key];
configureHttpDispatcher();
const server = net.createServer((socket) => {
	socket.on("error", () => {});
	socket.once("data", () => socket.end(
		"HTTP/1.1 200 OK\\r\\nContent-Encoding: gzip, gzip, gzip, gzip, gzip, gzip\\r\\nContent-Length: 10\\r\\nConnection: close\\r\\n\\r\\n",
	));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
	await assert.rejects(async () => {
		const response = await fetch("http://127.0.0.1:" + server.address().port);
		await response.arrayBuffer();
	});
} finally {
	await Promise.all([getGlobalDispatcher().close(), new Promise((resolve) => server.close(resolve))]);
}
console.log("process survived");
`,
			],
			{ cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 10_000 },
		);

		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("process survived");
	});

	it("tunnels proxied HTTP origins", async () => {
		const { originPort, proxyPort, proxyRequestLines } = await startOriginAndConnectProxy(true);
		vi.stubEnv("HTTP_PROXY", `http://127.0.0.1:${proxyPort}`);
		configureHttpDispatcher();
		const originUrl = `http://127.0.0.1:${originPort}/v1/chat/completions`;
		await expect(undici.fetch(originUrl).then((response) => response.text())).resolves.toBe("origin");
		await expect(undici.fetch(originUrl).then((response) => response.text())).resolves.toBe("origin");
		expect(proxyRequestLines).toEqual(
			expect.arrayContaining([expect.stringMatching(`^CONNECT 127\\.0\\.0\\.1:${originPort} HTTP/1\\.1$`)]),
		);
	});

	it("allows two seconds for HTTPS connection attempts without changing the Node default", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("Unexpected global fetch");
		});
		const originalAttemptTimeoutMs = net.getDefaultAutoSelectFamilyAttemptTimeout();
		const connectSpy = vi.spyOn(tls, "connect").mockImplementation(() => {
			throw new Error("Connection captured");
		});

		configureHttpDispatcher();
		await expect(undici.fetch("https://example.invalid")).rejects.toThrow();

		expect(connectSpy).toHaveBeenCalledWith(expect.objectContaining({ autoSelectFamilyAttemptTimeout: 2_000 }));
		expect(connectSpy.mock.calls[0]?.[0]).not.toHaveProperty("autoSelectFamily");
		expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(originalAttemptTimeoutMs);
	});

	it("exposes a 20 min HTTP idle timeout choice for long reasoning requests", () => {
		expect(HTTP_IDLE_TIMEOUT_CHOICES.map((choice) => choice.timeoutMs)).toEqual([
			30_000, 60_000, 120_000, 300_000, 1_200_000, 0,
		]);
		expect(formatHttpIdleTimeoutMs(1_200_000)).toBe("20 min");
	});

	it("isolates per-session httpIdleTimeoutMs without mutating the global dispatcher or host overrides", async () => {
		const server = http.createServer((_request, response) => {
			setTimeout(() => response.end("delayed-ok"), 1_250);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("Server did not bind to a TCP port");
		}
		onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const url = `http://127.0.0.1:${address.port}/interactions`;

		configureHttpDispatcher(100);
		expect(getSessionHttpFetch({ httpIdleTimeoutMs: 100 })).toBeUndefined();

		// When HTTP_PROXY is set and HTTPS_PROXY is unset, settings.httpProxy must not split HTTPS
		// onto a separate proxy or break reuse of the matching global CLI dispatcher.
		vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:8111");
		vi.stubEnv("HTTPS_PROXY", undefined);
		vi.stubEnv("https_proxy", undefined);
		configureHttpDispatcher(100);
		expect(getSessionHttpFetch({ httpIdleTimeoutMs: 100, httpProxy: "http://127.0.0.1:8222" })).toBeUndefined();
		vi.stubEnv("HTTP_PROXY", undefined);
		configureHttpDispatcher(100);

		const globalBefore = undici.getGlobalDispatcher();
		const longFetch = getSessionHttpFetch({ httpIdleTimeoutMs: 5_000 });
		expect(longFetch).toBeDefined();
		expect(undici.getGlobalDispatcher()).toBe(globalBefore);

		await expect(longFetch!(url).then((response) => response.text())).resolves.toBe("delayed-ok");
		await expect(undici.fetch(url)).rejects.toThrow();
		expect(getSessionHttpFetch({ httpIdleTimeoutMs: 5_000 })).toBe(longFetch);

		configureHttpDispatcher(5_000);
		const shortFetch = getSessionHttpFetch({ httpIdleTimeoutMs: 100 });
		expect(shortFetch).toBeDefined();
		await expect(shortFetch!(url)).rejects.toThrow();
		await expect(undici.fetch(url).then((response) => response.text())).resolves.toBe("delayed-ok");

		const activeBeforeCustom = undici.getGlobalDispatcher();
		const customAgent = new undici.Agent();
		try {
			undici.setGlobalDispatcher(customAgent);
			expect(getSessionHttpFetch({ httpIdleTimeoutMs: 1_200_000 })).toBeUndefined();
		} finally {
			undici.setGlobalDispatcher(activeBeforeCustom);
			if (typeof customAgent.close === "function") {
				await customAgent.close();
			}
		}
		vi.stubGlobal("fetch", async () => {
			throw new Error("Host fetch override");
		});
		expect(getSessionHttpFetch({ httpIdleTimeoutMs: 1_200_000 })).toBeUndefined();
	});

	it("does not replace host WebSocket or EventSource globals from getSessionHttpFetch", () => {
		const moduleUrl = new URL("../src/core/http-dispatcher.ts", import.meta.url).href;
		const script = `
			import { getSessionHttpFetch } from ${JSON.stringify(moduleUrl)};
			const customWebSocket = class CustomWebSocket {};
			const customEventSource = class CustomEventSource {};
			globalThis.WebSocket = customWebSocket;
			globalThis.EventSource = customEventSource;
			const originalFetch = globalThis.fetch;
			const sessionFetch = getSessionHttpFetch({ httpIdleTimeoutMs: 1_200_000 });
			if (typeof sessionFetch !== "function") throw new Error("expected sessionFetch");
			if (globalThis.WebSocket !== customWebSocket) throw new Error("WebSocket replaced");
			if (globalThis.EventSource !== customEventSource) throw new Error("EventSource replaced");
			if (globalThis.fetch !== originalFetch) throw new Error("global fetch replaced");
		`;
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: new URL("..", import.meta.url),
			encoding: "utf8",
		});
		expect(result.status, result.stderr).toBe(0);
	});

	it("prefers lowercase http_proxy/https_proxy over uppercase env vars, matching Undici EnvHttpProxyAgent", async () => {
		const { originPort, proxyPort, proxyRequestLines } = await startOriginAndConnectProxy();
		vi.stubEnv("http_proxy", `http://127.0.0.1:${proxyPort}`);
		vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:1");
		const sessionFetch = getSessionHttpFetch({ httpIdleTimeoutMs: 5_000 });
		expect(sessionFetch).toBeDefined();
		await expect(
			sessionFetch!(`http://127.0.0.1:${originPort}/check`).then((response) => response.text()),
		).resolves.toBe("origin");
		expect(proxyRequestLines).not.toHaveLength(0);
	});
});
