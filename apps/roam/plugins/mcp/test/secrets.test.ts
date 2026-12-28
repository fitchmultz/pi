// MCP Secrets-backed `headers` and `env`: boundary validation (including schema-level prototype-segment rejection),
// round-trip persistence of `SecretReference`s without storing plaintext, crash-atomic secret updates, per-connection
// resolution/caching/refresh on secret update and reconnect, explicit header precedence over defaults, debug/telemetry/
// error redaction (including lone UTF-16 surrogates, HTTP-trimmed values, and live HTTP/stdio error leaks), and
// Pi-file import/export.

import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	checkValue,
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	openStore,
	type PiRoamPrincipal,
	Server,
	sqliteBackend,
	until,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import {
	callerKey,
	fetchWithEndpointHeaders,
	makeThing,
	OneThing,
	openNodeSqliteDatabase,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { ids, type TestServer, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { RUNTIME, THINGS } from "../../../test/things/world.ts";
import { eventually } from "../../../test/until.ts";
import { McpConnection } from "../connection.ts";
import { McpSignInSources } from "../contract.server.ts";
import {
	isValidSecretKey,
	isValidSecretName,
	type McpConfigValue,
	type McpServerId,
	McpServerKind,
	type McpStatus,
	type McpTransportInput,
	SecretKey,
	SecretName,
	SecretReference,
	validateMcpEnv,
	validateMcpHeaders,
	validateSecretReference,
} from "../contract.ts";
import { exportPiFileConfig, layerEntriesOf } from "../pi-file-config.ts";
import { mcpPlugin } from "../plugin.ts";
import {
	REDACTED,
	RedactingStderrBuffer,
	redactMcpError,
	redactMcpSecretValues,
	resolveMcpTransportConfig,
} from "../secret-config.ts";
import { McpSignIns, serveSignIns } from "../sign-ins.ts";
import {
	LEGACY_LIFE,
	McpSecretError,
	McpSecretResolver,
	McpStore,
	type StoredServer,
	StoredServerSchema,
} from "../store.ts";
import { FIRST_TOOLS, respond } from "./fake-tools.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Extracts the text of the first content block from a `tools/call` result using runtime checks. */
function firstToolText(result: unknown): string {
	if (typeof result !== "object" || result === null || !("content" in result)) {
		throw new Error("expected tool call result with content");
	}
	const { content } = result;
	if (!Array.isArray(content) || content.length === 0) {
		throw new Error("expected non-empty content array");
	}
	const first: unknown = content[0];
	if (typeof first !== "object" || first === null || !("text" in first) || typeof first.text !== "string") {
		throw new Error("expected text content item");
	}
	return first.text;
}

/** Parses a JSON string as a flat string record for test assertions. */
function parseStringMap(text: string): Record<string, string> {
	const parsed: unknown = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("expected JSON object");
	}
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value === "string") {
			out[key] = value;
		}
	}
	return out;
}

/** Parses an untrusted JSON-RPC request body for the fake HTTP MCP server. */
function parseRpcMessage(text: string): Parameters<typeof respond>[0] {
	const parsed: unknown = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return {};
	}
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(parsed)) {
		out[key] = value;
	}
	const method = typeof out.method === "string" ? out.method : undefined;
	return {
		...(out.id === undefined ? {} : { id: out.id }),
		...(method === undefined ? {} : { method }),
	};
}

/** Starts a lightweight HTTP MCP server recording every request's headers and optionally returning a custom 500 body. */
async function startHeaderCaptureServer() {
	const received: IncomingHttpHeaders[] = [];
	let failBody: ((headers: IncomingHttpHeaders) => string | undefined) | undefined;
	const state = { tools: [...FIRST_TOOLS], resources: [] };
	const server = createServer((req, res) => {
		received.push({ ...req.headers });
		const body = failBody?.(req.headers);
		if (body !== undefined) {
			res.writeHead(500, { "content-type": "text/plain" }).end(body);
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const msg = parseRpcMessage(Buffer.concat(chunks).toString("utf8"));
			if (msg.method === "resources/list" || msg.method === "resources/read") {
				const message = `${msg.method} rejected ${req.headers.authorization ?? ""} at https://user:password@host.invalid`;
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message } }),
				);
				return;
			}
			const { reply } = respond(msg, state);
			if (reply === undefined) {
				res.writeHead(202).end();
			} else {
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
			}
		});
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (typeof address !== "object" || address === null) {
		throw new Error("expected bound TCP address");
	}
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		received: () => received,
		setFailBody: (fn: ((headers: IncomingHttpHeaders) => string | undefined) | undefined) => {
			failBody = fn;
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

/** Writes a small stdio MCP server script that exposes `read_env` or echoes stderr on `--leak`. */
async function writeEnvStdioScript(dir: string): Promise<string> {
	const script = join(dir, "env-stdio.mjs");
	await writeFile(
		script,
		`import { createInterface } from "node:readline";
if (process.argv.includes("--leak")) {
	process.stderr.write("fatal env leak: " + (process.env.SECRET_ENV ?? "") + "\\n");
	process.exit(2);
}
const tools = [{
	name: "read_env",
	description: "Reads env vars",
	inputSchema: { type: "object", properties: {} },
}];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "env-fake", version: "1" } } });
	} else if (msg.method === "tools/list") {
		send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
	} else if (msg.method === "tools/call") {
		send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ secret: process.env.SECRET_ENV ?? "", plain: process.env.PLAIN_ENV ?? "" }) }] } });
	}
}
`,
	);
	return script;
}

await test("MCP secrets-backed headers and env", async (root) => {
	await root.test("boundary validation and redaction", async (t) => {
		await t.test("removes URL credentials from upstream errors without secret bindings", () => {
			const url = "https://alice:pw@example.org/mcp";
			const sanitized = redactMcpError(new Error(`failed: ${url}`, { cause: { url } }), []);
			assert.ok(sanitized instanceof Error);
			assert.equal(sanitized.message, "failed: https://example.org/mcp");
			assert.doesNotMatch(sanitized.stack ?? "", /alice:pw/);
			assert.deepEqual(sanitized.cause, { url: "https://example.org/mcp" });
		});

		await t.test("clones errors with configurable read-only fields or accessors", () => {
			const secret = "private-value";
			for (const key of ["message", "stack", "cause"] as const) {
				for (const descriptor of [{ value: secret, writable: false }, { get: () => secret }]) {
					const error = new Error("failed");
					Object.defineProperty(error, "stack", { value: "trace", writable: true, configurable: true });
					Object.defineProperty(error, key, { ...descriptor, configurable: true });
					const sanitized = redactMcpError(error, [secret]);
					assert.ok(sanitized instanceof Error);
					assert.notEqual(sanitized, error);
					assert.equal(sanitized[key], REDACTED);
					assert.equal(error[key], secret);
				}
			}
		});

		await t.test("strips URL userinfo through the final @, including across stderr chunks", () => {
			const url = "https://alice:p@ssword@example.org/mcp";
			const expected = "https://example.org/mcp";
			assert.equal(redactMcpSecretValues(url, []), expected);
			for (const parts of [[url], ["https://alice:p@", "ssword@example.org/mcp"]]) {
				const stderr = new RedactingStderrBuffer(64, ["session_key"]);
				for (const part of parts) {
					stderr.push(part);
				}
				assert.equal(stderr.text(), expected);
			}
		});
		await t.test("removes URL credentials before truncating stderr", () => {
			const buffer = new RedactingStderrBuffer(24, ["token"]);
			buffer.push("https://user:password@example.org/mcp");
			assert.equal(buffer.text(), "https://example.org/mcp");
			const url = `https://demo-username:${"p".repeat(40)}@host.io`;
			for (const cap of [16, 24]) {
				for (const chunks of [[url], url.split("")]) {
					const split = new RedactingStderrBuffer(cap, ["s".repeat(33)]);
					for (const chunk of chunks) {
						split.push(chunk);
					}
					assert.equal(split.text(), "https://host.io".slice(-cap));
				}
			}
		});
		await t.test("matches the longest overlapping secret across stderr chunks before truncation", () => {
			for (const split of [1, 5, 7, 9]) {
				const buffer = new RedactingStderrBuffer(32, ["tok_1", "tok_12345"]);
				const value = "tok_12345";
				buffer.push("x".repeat(80) + value.slice(0, split));
				buffer.push(`${value.slice(split)}: done`);
				assert.equal(buffer.text(), `${"x".repeat(16)}${REDACTED}: done`);
			}
		});

		await t.test(
			"validates SecretName, SecretKey, and SecretReference consistently in both schema and runtime checks",
			() => {
				for (const valid of ["api_token", "team/linear-key", "prod:mcp.token", "constructor_key"]) {
					assert.equal(isValidSecretName(valid), true, valid);
					assert.equal(checkValue(SecretName, valid), undefined, valid);
					assert.equal(checkValue(SecretReference, { secret: valid }), undefined, valid);
				}
				for (const bad of [
					"",
					"bad name",
					"../escape",
					"team/../key",
					"a..b",
					"/leading",
					"trailing/",
					"__proto__",
					"constructor",
					"prototype",
					"team/__proto__",
					"team/constructor",
					"team/prototype/token",
					`\${VAR}`,
					"bad\nname",
				]) {
					assert.equal(isValidSecretName(bad), false, bad);
					assert.notEqual(checkValue(SecretName, bad), undefined, `schema must reject ${bad}`);
					assert.notEqual(
						checkValue(SecretReference, { secret: bad }),
						undefined,
						`ref schema must reject ${bad}`,
					);
					assert.notEqual(validateSecretReference({ secret: bad }), undefined, `validator must reject ${bad}`);
				}
				for (const badKey of ["", "__proto__", "constructor", "prototype", "bad key", "a..b"]) {
					assert.equal(isValidSecretKey(badKey), false, badKey);
					assert.notEqual(checkValue(SecretKey, badKey), undefined, `key schema must reject ${badKey}`);
					assert.notEqual(validateSecretReference({ secret: "valid", key: badKey }), undefined, badKey);
				}
				assert.notEqual(validateSecretReference({ secret: "valid", extra: "nope" }), undefined);
				assert.notEqual(validateMcpHeaders({ "Bad Header": "ok" }), undefined);
				assert.notEqual(validateMcpHeaders({ Authorization: "ok\r\nInjected: 1" }), undefined);
				const protoHeader: Record<string, McpConfigValue> = {};
				Object.defineProperty(protoHeader, "__proto__", {
					value: "nope",
					enumerable: true,
					writable: true,
					configurable: true,
				});
				assert.notEqual(validateMcpHeaders(protoHeader), undefined);
				assert.notEqual(validateMcpEnv({ "1BAD": "ok" }), undefined);
				assert.notEqual(validateMcpEnv({ GOOD: "bad\0value" }), undefined);
				assert.notEqual(validateMcpEnv({ constructor: "nope" }), undefined);
			},
		);

		await t.test(
			"preserves case-insensitive precedence of resolved explicit headers over defaults and strips them on cross-origin redirects",
			async () => {
				// Same-origin redirect retains injected secret headers; cross-origin redirect strips injected AND standard credential headers.
				const hops: Array<{
					url: string;
					apiKey: string | null;
					auth: string | null;
					cookie: string | null;
					proxyAuth: string | null;
					keep: string | null;
				}> = [];
				const wrapped = fetchWithEndpointHeaders(
					"https://api.example.com/start",
					{ "X-API-Key": "top-secret-key" },
					async (input, init) => {
						const url = input instanceof URL ? input.href : input;
						const hdrs = new Headers(init?.headers);
						hops.push({
							url,
							apiKey: hdrs.get("x-api-key"),
							auth: hdrs.get("authorization"),
							cookie: hdrs.get("cookie"),
							proxyAuth: hdrs.get("proxy-authorization"),
							keep: hdrs.get("x-public"),
						});
						if (url === "https://api.example.com/start") {
							assert.equal(init?.redirect, "manual");
							return new Response(null, { status: 307, headers: { location: "/same-origin" } });
						}
						if (url === "https://api.example.com/same-origin") {
							assert.equal(init?.redirect, "manual");
							return new Response(null, {
								status: 307,
								headers: { location: "https://other.example.net/final" },
							});
						}
						return new Response("ok", { status: 200 });
					},
				);
				// OAuth refresh/discovery requests on another origin or non-endpoint path never receive injected MCP headers.
				await wrapped("https://auth.example.org/oauth/token", {
					method: "POST",
					headers: { "X-Public": "oauth" },
				});
				await wrapped("https://api.example.com/.well-known/oauth-authorization-server", {
					method: "GET",
					headers: { "X-Public": "discovery" },
				});
				const res = await wrapped("https://api.example.com/start", {
					method: "POST",
					headers: {
						"X-Public": "yes",
						"x-api-key": "transport-default",
						Authorization: "Bearer oauth-tok",
						Cookie: "sid=secret",
						"Proxy-Authorization": "Basic proxy",
					},
					body: "{}",
				});
				assert.equal(res.status, 200);
				assert.deepEqual(hops, [
					{
						url: "https://auth.example.org/oauth/token",
						apiKey: null,
						auth: null,
						cookie: null,
						proxyAuth: null,
						keep: "oauth",
					},
					{
						url: "https://api.example.com/.well-known/oauth-authorization-server",
						apiKey: null,
						auth: null,
						cookie: null,
						proxyAuth: null,
						keep: "discovery",
					},
					{
						url: "https://api.example.com/start",
						apiKey: "top-secret-key",
						auth: "Bearer oauth-tok",
						cookie: "sid=secret",
						proxyAuth: "Basic proxy",
						keep: "yes",
					},
					{
						url: "https://api.example.com/same-origin",
						apiKey: "top-secret-key",
						auth: "Bearer oauth-tok",
						cookie: "sid=secret",
						proxyAuth: "Basic proxy",
						keep: "yes",
					},
					{
						url: "https://other.example.net/final",
						apiKey: null,
						auth: null,
						cookie: null,
						proxyAuth: null,
						keep: "yes",
					},
				]);

				// 303 preserves HEAD method, and non-http(s) redirect protocols are rejected.
				const methods: string[] = [];
				const headFetch = fetchWithEndpointHeaders(
					"https://api.example.com/head",
					{ "X-API-Key": "k" },
					async (input, init) => {
						const url = input instanceof URL ? input.href : input;
						methods.push(init?.method ?? "GET");
						if (url === "https://api.example.com/head") {
							return new Response(null, { status: 303, headers: { location: "/head-done" } });
						}
						return new Response(null, { status: 200 });
					},
				);
				await headFetch("https://api.example.com/head", { method: "HEAD" });
				assert.deepEqual(methods, ["HEAD", "HEAD"]);
				const badProtoFetch = fetchWithEndpointHeaders(
					"https://api.example.com/bad-proto",
					{ "X-API-Key": "k" },
					async () => new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } }),
				);
				await assert.rejects(badProtoFetch("https://api.example.com/bad-proto"), /fetch failed/);
			},
		);

		await t.test(
			"redacts raw, URL-encoded, Base64, HTTP-trimmed, and lone-surrogate secrets without throwing",
			() => {
				const secret = "s3cr3t/val+123";
				const padded = "  \ttrimmed-secret-token\t ";
				const loneSurrogate = `\uD800lone-secret`;
				const text = [
					`raw=${secret}`,
					`url=${encodeURIComponent(secret)}`,
					`b64=${Buffer.from(secret, "utf8").toString("base64")}`,
					`trimmed=trimmed-secret-token`,
					`lone=${loneSurrogate}`,
					"userinfo=https://alice:pw@example.com/mcp",
				].join(" ");
				const redacted = redactMcpSecretValues(text, [secret, padded, loneSurrogate]);
				assert.doesNotMatch(redacted, /s3cr3t/);
				assert.doesNotMatch(redacted, /trimmed-secret-token/);
				assert.doesNotMatch(redacted, /lone-secret/);
				assert.doesNotMatch(redacted, /alice:pw/);
				assert.ok(redacted.includes(REDACTED));

				// Incremental stderr buffer redacts secrets split across chunk boundaries and truncation boundaries.
				const stderrBuf = new RedactingStderrBuffer(64, [secret]);
				stderrBuf.push("x".repeat(55));
				stderrBuf.push(secret.slice(0, 6));
				stderrBuf.push(secret.slice(6));
				stderrBuf.push("-tail");
				const stderrOut = stderrBuf.text();
				assert.doesNotMatch(stderrOut, /s3cr3t/);
				assert.ok(stderrOut.includes(REDACTED));
				assert.ok(stderrOut.endsWith("-tail"));

				// Recursive error redaction covers message, stack, cyclic cause, shared refs, secret keys, and frozen errors.
				const sharedObj: Record<string, unknown> = { detail: `shared-${secret}` };
				Object.defineProperty(sharedObj, `key-${secret}`, {
					value: `val-${secret}`,
					writable: true,
					enumerable: true,
					configurable: true,
				});
				// V8's default stack is an accessor. Use writable data properties to exercise in-place redaction.
				const inner = new Error(`inner cause leaked ${secret}`);
				Object.defineProperty(inner, "stack", {
					value: `Error: inner cause leaked ${secret}\n    at fn`,
					writable: true,
				});
				const outer: Error & { data?: unknown } = new Error(`outer leaked ${secret}`, { cause: inner });
				Object.defineProperty(outer, "stack", {
					value: `Error: outer leaked ${secret}\n    at top`,
					writable: true,
				});
				outer.data = { first: sharedObj, second: sharedObj, nested: [`item-${secret}`] };
				inner.cause = outer;
				const redactedOuter = redactMcpError(outer, [secret]);
				assert.ok(redactedOuter instanceof Error);
				assert.equal(redactedOuter, outer);
				assert.doesNotMatch(redactedOuter.message, /s3cr3t/);
				assert.doesNotMatch(redactedOuter.stack ?? "", /s3cr3t/);
				assert.doesNotMatch(inner.message, /s3cr3t/);
				assert.equal(inner.stack, `Error: inner cause leaked ${REDACTED}\n    at fn`);
				const serializedData = JSON.stringify(outer.data);
				assert.doesNotMatch(serializedData, /s3cr3t/);
				assert.ok(redactedOuter.message.includes(REDACTED));

				// Shared references resolve to the SAME sanitized object (never the original unsanitized `sharedObj`).
				assert.ok(
					typeof outer.data === "object" && outer.data !== null && "first" in outer.data && "second" in outer.data,
				);
				assert.equal(outer.data.first, outer.data.second);
				assert.notEqual(outer.data.first, sharedObj);

				// Frozen Error (including frozen cause and secret-bearing property keys) produces a fresh sanitized Error.
				const frozenCause = Object.freeze(new Error(`frozen cause ${secret}`));
				const frozenErr: Error & { data?: unknown } = new Error(`frozen outer ${secret}`, { cause: frozenCause });
				frozenErr.stack = `Error: frozen outer ${secret}\n    at frozen`;
				frozenErr.data = Object.freeze({ [`hdr-${secret}`]: `body-${secret}` });
				Object.freeze(frozenErr);
				const sanitizedFrozen = redactMcpError(frozenErr, [secret]);
				assert.ok(sanitizedFrozen instanceof Error);
				assert.notEqual(sanitizedFrozen, frozenErr);
				assert.doesNotMatch(sanitizedFrozen.message, /s3cr3t/);
				assert.doesNotMatch(sanitizedFrozen.stack ?? "", /s3cr3t/);
				assert.ok(sanitizedFrozen.cause instanceof Error);
				assert.notEqual(sanitizedFrozen.cause, frozenCause);
				assert.doesNotMatch(sanitizedFrozen.cause.message, /s3cr3t/);
				assert.doesNotMatch(JSON.stringify(sanitizedFrozen), /s3cr3t/);

				// Inherited or custom Error.name containing a secret produces a fresh sanitized Error with redacted name.
				class InheritedSecretError extends Error {}
				InheritedSecretError.prototype.name = `Inherited-${secret}`;
				const inheritedErr = new InheritedSecretError("boom");
				const sanitizedInherited = redactMcpError(inheritedErr, [secret]);
				assert.ok(sanitizedInherited instanceof Error);
				assert.notEqual(sanitizedInherited, inheritedErr);
				assert.doesNotMatch(sanitizedInherited.name, /s3cr3t/);
				assert.ok(sanitizedInherited.name.includes(REDACTED));
				assert.doesNotMatch(sanitizedInherited.stack ?? "", /s3cr3t/);
			},
		);

		await t.test(
			"caches resolved secrets by (token, revision) and refreshes on change or invalidate without leaking values in errors",
			async () => {
				const serverId = ids.thing("cache-test", McpServerKind);
				let reads = 0;
				const backing = new Map<string, string>([
					["tok-1", "first-secret-val"],
					["tok-2", JSON.stringify({ token: "json-secret-val" })],
					["tok-bad-json", "not-json-super-secret-payload"],
				]);
				const resolver = new McpSecretResolver(serverId, {
					get: async ({ token }) => {
						reads++;
						const raw = backing.get(token);
						if (raw === undefined) {
							throw new Error("missing");
						}
						return encoder.encode(raw);
					},
				});
				const bindings = {
					api_key: { token: "tok-1", revision: "r1" },
					bundle: { token: "tok-2", revision: "r1" },
					bad_json: { token: "tok-bad-json", revision: "r1" },
				};
				const first = await resolveMcpTransportConfig({
					transport: {
						kind: "http",
						url: "https://example.com/mcp",
						headers: {
							Authorization: { secret: "api_key" },
							"X-Json": { secret: "bundle", key: "token" },
						},
					},
					secrets: bindings,
					resolver,
					context,
				});
				assert.equal(reads, 2);
				assert.equal(first.kind, "http");
				assert.deepEqual(first.headers, {
					Authorization: "first-secret-val",
					"X-Json": "json-secret-val",
				});

				// Same (token, revision) hits cache (zero extra reads).
				await resolver.resolveHeaders({ Authorization: { secret: "api_key" } }, bindings, context);
				assert.equal(reads, 2);

				// Revision bump triggers refresh.
				backing.set("tok-1b", "rotated-secret-val");
				const updated = await resolver.resolveHeaders(
					{ Authorization: { secret: "api_key" } },
					{ ...bindings, api_key: { token: "tok-1b", revision: "r2" } },
					context,
				);
				assert.equal(reads, 3);
				assert.equal(updated.resolved.Authorization, "rotated-secret-val");

				// Explicit invalidate forces re-read even with same revision.
				resolver.invalidate();
				await resolver.resolveHeaders(
					{ Authorization: { secret: "api_key" } },
					{ ...bindings, api_key: { token: "tok-1b", revision: "r2" } },
					context,
				);
				assert.equal(reads, 4);

				// Missing secret error names ONLY the secret name.
				for (const prefix of ["sk-proj-", "ghp_", "AIza", "AKIA", "ASIA"]) {
					const raw = prefix + "A".repeat(16);
					await assert.rejects(resolver.resolveValue({ secret: raw }, bindings, context), (err: unknown) => {
						assert.ok(err instanceof McpSecretError);
						assert.equal(err.secret, REDACTED);
						assert.ok(!err.message.includes(raw));
						return true;
					});
				}
				await assert.rejects(
					resolver.resolveHeaders({ Authorization: { secret: "absent_secret" } }, bindings, context),
					(err: unknown) => {
						assert.ok(err instanceof McpSecretError);
						assert.equal(err.code, "missing");
						assert.match(err.message, /absent_secret/);
						return true;
					},
				);

				// Invalid JSON payload error names ONLY secret & key, NEVER the raw secret payload.
				await assert.rejects(
					resolver.resolveHeaders({ Authorization: { secret: "bad_json", key: "token" } }, bindings, context),
					(err: unknown) => {
						assert.ok(err instanceof McpSecretError);
						assert.equal(err.code, "invalid_payload");
						assert.match(err.message, /bad_json/);
						assert.match(err.message, /token/);
						assert.doesNotMatch(err.message, /super-secret-payload/);
						return true;
					},
				);
			},
		);

		await t.test(
			"keeps prior secret token, revision, and encrypted bytes intact when store commit fails after secrets.put",
			async () => {
				const server = ids.thing("atomic-crash", McpServerKind);
				let nextToken = 0;
				let replaceCalls = 0;
				const removedTokens: string[] = [];
				const vaultValues = new Map<string, Uint8Array>();
				const docs = new Map<McpServerId, StoredServer>([
					[
						server,
						{
							transport: {
								kind: "http",
								url: "https://example.com/mcp",
								headers: { Authorization: { secret: "atomic_key" } },
							},
							alias: "",
							source: "",
							token: "",
							secrets: {},
							retired: [],
							life: LEGACY_LIFE,
						},
					],
				]);
				let failNextCommit = false;
				const dbStore = await openStore(sqliteBackend(await openNodeSqliteDatabase(":memory:")), context);
				const host = createHost<PiRoamPrincipal>({
					address: Server(),
					principal: { kind: "server" },
					principalKey: callerKey,
					store: dbStore,
					onError: (error) => assert.fail(error.kind),
				});
				const testFacet = defineFacet((h) => {
					h.serve(McpSignInSources, { compose: () => new Map() });
					h.serve(Secrets, () => ({
						put: async ({ value }) => {
							const token = `tok-${++nextToken}`;
							vaultValues.set(token, new Uint8Array(value));
							return token;
						},
						get: async ({ token }) => {
							const found = vaultValues.get(token);
							if (found === undefined) {
								throw new Error("missing");
							}
							return new Uint8Array(found);
						},
						replace: async () => {
							replaceCalls++;
							throw new Error("putSecret must never mutate an existing token in place");
						},
						remove: async ({ token }) => {
							removedTokens.push(token);
							vaultValues.delete(token);
							return null;
						},
						keepOnly: async () => null,
						seal: async () => {
							throw new Error("unused");
						},
						unseal: async () => {
							throw new Error("unused");
						},
						stageRecoveryKey: async () => null,
						unstageRecoveryKey: async () => null,
					}));
					const AtomicTestServers = mcpPlugin.document("atomic-test-servers", {
						schema: StoredServerSchema,
						version: 1,
						keyed: true,
						persist: true,
						initial: (): StoredServer => ({
							transport: null,
							alias: "",
							source: "",
							token: "",
							secrets: {},
							retired: [],
							life: LEGACY_LIFE,
						}),
						checkpointWhen: () => true,
					});
					h.serve(McpStore, (_params, self) => {
						const keyed = self.document(AtomicTestServers);
						return {
							servers: keyed,
							make: async () => null,
							setTransport: async () => "unchanged" as const,
							recover: async () => null,
							setAlias: async () => null,
							setToken: async () => false,
							dropToken: async () => null,
							setSecretToken: async ({ server: id, name, token, revision }, ctx) => {
								if (failNextCommit) {
									throw new Error("simulated store commit failure after secrets.put");
								}
								const current = docs.get(id);
								if (current === undefined) {
									throw new Error("missing server doc");
								}
								const prev = Object.hasOwn(current.secrets, name) ? current.secrets[name] : undefined;
								if (prev !== undefined && prev.token !== token) {
									current.retired.push(prev.token);
								}
								current.secrets[name] = { token, revision };
								await keyed.change(
									id,
									(draft) => {
										draft.secrets[name] = { token, revision };
									},
									ctx,
								);
								return null;
							},
							dropSecretToken: async () => null,
							forget: async () => null,
							clear: async () => null,
							ids: async () => [],
						};
					});
					serveSignIns(h);
				});
				try {
					await host.load([RUNTIME, THINGS, { name: mcpPlugin.name, facet: testFacet }], context);
					const signIns = await host.get(McpSignIns, {}, context);
					const secrets = await host.get(Secrets, {}, context);
					try {
						await signIns.putSecret(
							{ server, name: "atomic_key", value: encoder.encode("original-value") },
							context,
						);
						const initialBinding = docs.get(server)?.secrets.atomic_key;
						assert.ok(initialBinding !== undefined);
						const priorBinding = { ...initialBinding };
						assert.equal(priorBinding.token, "tok-1");

						// Inject failure inside `store.setSecretToken` AFTER `secrets.put` writes `tok-2`.
						failNextCommit = true;
						await assert.rejects(
							signIns.putSecret(
								{ server, name: "atomic_key", value: encoder.encode("uncommitted-value") },
								context,
							),
							/simulated store commit failure/,
						);

						assert.equal(nextToken, 2, "secrets.put ran and allocated a fresh token before store commit failed");
						assert.equal(replaceCalls, 0, "putSecret never mutated the prior token in place");
						assert.deepEqual(removedTokens, ["tok-2"], "uncommitted new token was cleaned up from Secrets");
						assert.deepEqual(
							docs.get(server)?.secrets.atomic_key,
							priorBinding,
							"prior token and revision remain intact",
						);
						const preserved = await withSecret(
							secrets,
							{ thing: server, token: priorBinding.token },
							(b) => decoder.decode(b),
							context,
						);
						assert.equal(preserved, "original-value", "prior secret bytes remain completely intact");
					} finally {
						signIns.release();
						secrets.release();
					}
				} finally {
					await host.close(context);
					await dbStore.close(context);
				}
			},
		);
	});

	await root.test("MCP server with Roam Secrets-backed headers and env", async (t) => {
		const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-mcp-secrets-")));
		const server: TestServer = await testServer({}, context);
		const http = await startHeaderCaptureServer();
		let seq = 0;
		try {
			const vault = await server.host.get(OneThing, { kind: FileVaultKind.name }, context);
			await until(vault.thing, (thing) => thing !== "", within("the file vault", context));
			vault.release();
			const pi: WorkspaceId = await (await server.host.get(Things, {}, context)).pi({}, context);

			const makeServer = async (transport: McpTransportInput): Promise<McpServerId> => {
				const things = await server.host.get(Things, {}, context);
				const owner = await things.owner({}, context);
				const { thing } = await makeThing(
					things,
					McpServerKind,
					{
						workspace: pi,
						name: `SecretMcp-${++seq}`,
						input: { transport },
						by: { kind: "person", person: owner },
					},
					context,
				);
				return thing;
			};

			await t.test(
				"never echoes a credential pasted into a missing secret reference in connection status",
				async () => {
					const raw = `sk-proj-${"x".repeat(24)}`;
					const id = await makeServer({
						kind: "http",
						url: http.url,
						headers: { Authorization: { secret: raw } },
					});
					const connection = await server.host.get(McpConnection, { server: id }, context);
					try {
						const status = await until(
							connection.status,
							(s: McpStatus) => s.kind === "failed",
							within("missing reference", context),
						);
						assert.equal(status.kind, "failed");
						assert.ok(!status.problem.details.includes(raw));
						assert.ok(status.problem.details.includes(REDACTED));
					} finally {
						connection.release();
					}
				},
			);

			await t.test(
				"fails on missing secret, connects once provisioned, refreshes on secret update & reconnect, preserves header precedence, and never persists plaintext",
				async () => {
					http.setFailBody(undefined);
					const transport: McpTransportInput = {
						kind: "http",
						url: http.url,
						headers: {
							Authorization: { secret: "api_auth" },
							"X-Bundle": { secret: "bundle", key: "token" },
							Accept: "application/json, text/event-stream;q=0.9",
							"X-Plain": "static-val",
						},
					};
					const id = await makeServer(transport);
					const store = await server.host.get(McpStore, {}, context);
					const signIns = await server.host.get(McpSignIns, {}, context);
					const things = await server.host.get(Things, {}, context);
					const owner = await things.owner({}, context);
					const principal: PiRoamPrincipal = { kind: "person", person: owner, name: "Owner" };

					// Persisted transport holds ONLY secret references, never resolved values.
					assert.deepEqual((await store.servers.get(id, context))?.transport, transport);

					const beforeMissing = http.received().length;
					await server.host.root(
						async (ctx) => {
							const ref = await ctx.get(McpServerKind.contract, { workspace: pi, thing: id });
							const edit = withTicks(ref, "edit");
							assert.ok(edit !== undefined);

							// Missing secret fails BEFORE any HTTP request is made, naming only the secret name.
							const failed = await until(
								edit.status,
								(s: McpStatus) => s.kind === "failed",
								within("missing secret", ctx),
							);
							assert.equal(failed.kind, "failed");
							assert.match(failed.problem.details, /api_auth/);
							assert.equal(http.received().length, beforeMissing, "no HTTP request sent when secret is missing");

							// Provision secrets -> connection refreshes automatically and sends resolved headers.
							await signIns.putSecret(
								{ server: id, name: "api_auth", value: encoder.encode("Bearer secret-v1") },
								ctx,
							);
							await signIns.putSecret(
								{ server: id, name: "bundle", value: encoder.encode(JSON.stringify({ token: "sub-v1" })) },
								ctx,
							);
							await until(
								edit.status,
								(s: McpStatus) => s.kind === "connected",
								within("connected with v1", ctx),
							);
							const firstReq = http.received().at(-1);
							assert.ok(firstReq !== undefined);
							assert.equal(firstReq.authorization, "Bearer secret-v1");
							assert.equal(firstReq["x-bundle"], "sub-v1");
							assert.equal(firstReq["x-plain"], "static-val");
							const connection = await ctx.get(McpConnection, { server: id });
							for (const request of [
								() => connection.listResources({ all: true }, ctx),
								() => connection.listResources({ cursor: "next" }, ctx),
								() => connection.readResource({ uri: "file:///report" }, ctx),
							]) {
								await assert.rejects(request, (error: Error) => {
									assert.match(error.message, /resources\/(list|read) rejected/);
									assert.ok(error.message.includes(REDACTED));
									assert.doesNotMatch(error.message, /secret-v1|user:password/);
									return true;
								});
							}
							assert.equal(
								firstReq.accept,
								"application/json, text/event-stream;q=0.9",
								"explicit Accept wins over default",
							);

							// Stored document still holds ONLY references and opaque tokens (never plaintext).
							const persisted = JSON.stringify(await store.servers.get(id, ctx));
							assert.doesNotMatch(persisted, /secret-v1/);
							assert.doesNotMatch(persisted, /sub-v1/);

							// Update secret -> connection automatically refreshes and sends the rotated header.
							const beforeRotate = http.received().length;
							await signIns.putSecret(
								{ server: id, name: "api_auth", value: encoder.encode("Bearer secret-v2") },
								ctx,
							);
							await eventually(
								() =>
									http
										.received()
										.slice(beforeRotate)
										.find((h) => h.authorization === "Bearer secret-v2"),
								(found) => found !== undefined,
							);
							await until(
								edit.status,
								(s: McpStatus) => s.kind === "connected",
								within("connected with v2", ctx),
							);

							// Explicit reconnect refreshes from Roam Secrets even if the underlying secret bytes were rotated directly.
							const storedAfter = await store.servers.get(id, ctx);
							const binding = storedAfter?.secrets.api_auth;
							assert.ok(binding !== undefined);
							const secrets = await server.host.get(Secrets, {}, ctx);
							await secrets.replace(
								{ thing: id, token: binding.token, value: encoder.encode("Bearer secret-v3") },
								ctx,
							);
							const beforeReconnect = http.received().length;
							await edit.reconnect(ctx);
							await eventually(
								() =>
									http
										.received()
										.slice(beforeReconnect)
										.find((h) => h.authorization === "Bearer secret-v3"),
								(found) => found !== undefined,
							);

							// Export back to Pi mcp.json keeps ONLY references and never writes resolved secrets.
							const currentTransport = edit.transport.value;
							assert.ok(currentTransport !== null);
							const exported = exportPiFileConfig({ secretMcp: currentTransport });
							const exportedJson = JSON.stringify(exported);
							assert.doesNotMatch(exportedJson, /secret-v1|secret-v2|secret-v3|sub-v1/);
							const entry = exported.mcpServers.secretMcp;
							assert.deepEqual(entry.headers, {
								Authorization: { secret: "api_auth" },
								"X-Bundle": { secret: "bundle", key: "token" },
								Accept: "application/json, text/event-stream;q=0.9",
								"X-Plain": "static-val",
							});
							const reimported = layerEntriesOf(exported.mcpServers).get("secretMcp");
							assert.equal(reimported?.kind, "server");
							assert.deepEqual(reimported.input.transport, transport);
						},
						context,
						{ principal },
					);
				},
			);

			await t.test(
				"redacts resolved HTTP secret values (including HTTP-trimmed echoes) when the remote server echoes them in an error response",
				async () => {
					const leaked = "ultra-sensitive-http-token-999";
					http.setFailBody((headers) => `upstream rejected header ${headers.authorization ?? ""}`);
					const id = await makeServer({
						kind: "http",
						url: http.url,
						headers: { Authorization: { secret: "echo_secret" } },
					});
					const signIns = await server.host.get(McpSignIns, {}, context);
					await signIns.putSecret(
						{ server: id, name: "echo_secret", value: encoder.encode(`  \tBearer ${leaked}\t `) },
						context,
					);
					const connection = await server.host.get(McpConnection, { server: id }, context);
					try {
						const status = await until(
							connection.status,
							(s: McpStatus) => s.kind === "failed",
							within("failed with 500", context),
						);
						assert.equal(status.kind, "failed");
						assert.doesNotMatch(status.problem.details, /ultra-sensitive-http-token-999/);
						assert.ok(status.problem.details.includes(REDACTED));
					} finally {
						connection.release();
						http.setFailBody(undefined);
					}
				},
			);

			await t.test(
				"resolves stdio env secrets at connection time, refreshes on update, and redacts leaked stderr secrets",
				async () => {
					const script = await writeEnvStdioScript(dir);
					const id = await makeServer({
						kind: "stdio",
						command: process.execPath,
						args: [script],
						env: {
							SECRET_ENV: { secret: "stdio_token" },
							PLAIN_ENV: "plain-hello",
						},
					});
					const signIns = await server.host.get(McpSignIns, {}, context);
					const connection = await server.host.get(McpConnection, { server: id }, context);
					try {
						// Missing secret fails before spawning the process, naming only the secret name.
						const missing = await until(
							connection.status,
							(s: McpStatus) => s.kind === "failed",
							within("missing env secret", context),
						);
						assert.equal(missing.kind, "failed");
						assert.match(missing.problem.details, /stdio_token/);

						// Provision env secret -> process starts with resolved env.
						await signIns.putSecret(
							{ server: id, name: "stdio_token", value: encoder.encode("env-secret-v1") },
							context,
						);
						await until(
							connection.status,
							(s: McpStatus) => s.kind === "connected",
							within("stdio connected v1", context),
						);
						const res1 = await connection.call({ tool: "read_env", arguments: {} }, context);
						assert.deepEqual(parseStringMap(firstToolText(res1)), {
							secret: "env-secret-v1",
							plain: "plain-hello",
						});

						// Update env secret -> process restarts with updated env value.
						await signIns.putSecret(
							{ server: id, name: "stdio_token", value: encoder.encode("env-secret-v2") },
							context,
						);
						await eventually(
							async () => {
								if (connection.status.value.kind !== "connected") {
									return "";
								}
								try {
									const res = await connection.call({ tool: "read_env", arguments: {} }, context);
									const envValues = parseStringMap(firstToolText(res));
									return Object.hasOwn(envValues, "secret") ? envValues.secret : "";
								} catch {
									return "";
								}
							},
							(val) => val === "env-secret-v2",
						);
					} finally {
						connection.release();
					}

					// Redaction of stdio stderr leaks.
					const leakId = await makeServer({
						kind: "stdio",
						command: process.execPath,
						args: [script, "--leak"],
						env: { SECRET_ENV: { secret: "stderr_token" } },
					});
					await signIns.putSecret(
						{ server: leakId, name: "stderr_token", value: encoder.encode("stderr-secret-xyz") },
						context,
					);
					const leakConnection = await server.host.get(McpConnection, { server: leakId }, context);
					try {
						const status = await until(
							leakConnection.status,
							(s: McpStatus) => s.kind === "failed",
							within("stderr failed", context),
						);
						assert.equal(status.kind, "failed");
						assert.doesNotMatch(status.problem.details, /stderr-secret-xyz/);
						assert.ok(status.problem.details.includes(REDACTED));
					} finally {
						leakConnection.release();
					}
				},
			);
		} finally {
			try {
				await server.close(context);
			} finally {
				await http.close();
				await rm(dir, { recursive: true, force: true });
			}
		}
	});
});
