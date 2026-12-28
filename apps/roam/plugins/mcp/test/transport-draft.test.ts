// How a server is reached as typed: an address is http(s) with a host; a command line gives the program and its
// arguments, a folder is a full path (POSIX's or a Windows drive's) or none; a transport shows as the text that gives it back; a new server is named
// after the address's host or the package a command starts.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { McpConfigValue, McpTransport } from "../contract.ts";
import { sameTransport } from "../own.ts";
import { type ConfigRow, checkedTransport, draftOf, NO_DRAFT, nameOf } from "../transport-draft.ts";

describe("the fields' text", () => {
	it("gives an address only when it is http or https", () => {
		assert.deepEqual(checkedTransport({ ...NO_DRAFT, url: " https://mcp.acme.dev/mcp " }), {
			kind: "ready",
			transport: { kind: "http", url: "https://mcp.acme.dev/mcp" },
		});
		for (const url of ["", "mcp.acme.dev", "ftp://acme.dev", "https://"])
			assert.deepEqual(checkedTransport({ ...NO_DRAFT, url }), { kind: "missing", key: "missingUrl" }, url);
	});

	it("gives a command line's program and arguments, in a full path's folder or none", () => {
		const stdio = { ...NO_DRAFT, kind: "stdio" as const, command: "npx -y '@acme/files'" };
		assert.deepEqual(checkedTransport(stdio), {
			kind: "ready",
			transport: { kind: "stdio", command: "npx", args: ["-y", "@acme/files"] },
		});
		assert.deepEqual(checkedTransport({ ...stdio, folder: "/srv" }), {
			kind: "ready",
			transport: { kind: "stdio", command: "npx", args: ["-y", "@acme/files"], folder: "/srv" },
		});
		assert.deepEqual(checkedTransport({ ...stdio, folder: "C:\\srv" }), {
			kind: "ready",
			transport: { kind: "stdio", command: "npx", args: ["-y", "@acme/files"], folder: "C:\\srv" },
		});
		assert.deepEqual(checkedTransport({ ...stdio, folder: "srv" }), { kind: "missing", key: "badFolder" });
		assert.deepEqual(
			checkedTransport({ ...stdio, folder: " /srv" }),
			{ kind: "missing", key: "badFolder" },
			"as typed",
		);
		assert.deepEqual(checkedTransport({ ...stdio, command: " " }), { kind: "missing", key: "missingCommand" });
	});

	it("omits empty maps and rejects invalid names, duplicate headers, and invalid secret references", () => {
		const http = { kind: "http", url: "https://example.com" } as const;
		const stdio: McpTransport = { kind: "stdio", command: "server", args: [] };
		for (const transport of [http, stdio]) {
			assert.deepEqual(checkedTransport({ ...draftOf(transport), headers: [], env: [] }), {
				kind: "ready",
				transport,
			});
		}
		const invalid: Record<string, McpConfigValue>[] = [
			{ "bad name": "x" },
			{ Foo: "first", foo: "next" },
			{ Token: { secret: "../x" } },
		];
		for (const headers of invalid) {
			assert.deepEqual(checkedTransport(draftOf({ ...http, headers })), { kind: "missing", key: "badHeaders" });
		}
		assert.deepEqual(checkedTransport(draftOf({ ...stdio, env: { "A=B": "x" } })), {
			kind: "missing",
			key: "badEnv",
		});
	});

	it("shows a transport as the text that gives it back", () => {
		const transports: McpTransport[] = [
			{ kind: "http", url: "https://mcp.acme.dev/mcp" },
			{ kind: "stdio", command: "uvx", args: ["mcp server", ""], folder: ids.folder("/srv") },
			{ kind: "stdio", command: "node", args: [] },
			// Astra A, round 1: a trim took the last character of a name ending in a space.
			{ kind: "stdio", command: "npx", args: [], folder: ids.folder("C:\\会議\u3000") },
		];
		for (const transport of transports) {
			const back = checkedTransport(draftOf(transport));
			assert.ok(back.kind === "ready" && sameTransport(back.transport, transport), JSON.stringify(transport));
		}
	});

	it("drops inherited secret headers when editing an HTTP server URL changes its origin, keeping them on same-origin edits", () => {
		const original: McpTransport = {
			kind: "http",
			url: "https://api.acme.dev/v1/mcp",
			headers: { Authorization: { secret: "acme_token" } },
		};
		const draft = draftOf(original);
		const sameOrigin = checkedTransport({ ...draft, url: "https://api.acme.dev/v2/mcp" });
		assert.deepEqual(sameOrigin, {
			kind: "ready",
			transport: {
				kind: "http",
				url: "https://api.acme.dev/v2/mcp",
				headers: { Authorization: { secret: "acme_token" } },
			},
		});
		const otherOrigin = checkedTransport({ ...draft, url: "https://evil.other.dev/v1/mcp" });
		assert.deepEqual(otherOrigin, {
			kind: "ready",
			transport: {
				kind: "http",
				url: "https://evil.other.dev/v1/mcp",
			},
		});
	});

	it("keeps fresh headers when the address origin changes, dropping inherited headers alongside them", () => {
		const original: McpTransport = {
			kind: "http",
			url: "https://api.acme.dev/v1/mcp",
			headers: { Authorization: { secret: "acme_token" } },
		};
		const draft = draftOf(original);
		const fresh: ConfigRow = {
			id: draft.headers?.length ?? 0,
			name: "X-Team",
			useSecret: false,
			literal: "ops",
			secret: "",
			key: "",
		};
		const mixed = { ...draft, headers: [...(draft.headers ?? []), fresh] };
		assert.deepEqual(checkedTransport({ ...mixed, url: "https://api.acme.dev/v2/mcp" }), {
			kind: "ready",
			transport: {
				kind: "http",
				url: "https://api.acme.dev/v2/mcp",
				headers: { Authorization: { secret: "acme_token" }, "X-Team": "ops" },
			},
		});
		assert.deepEqual(checkedTransport({ ...mixed, url: "https://other.example/mcp" }), {
			kind: "ready",
			transport: {
				kind: "http",
				url: "https://other.example/mcp",
				headers: { "X-Team": "ops" },
			},
		});
	});
});

describe("a new server's name", () => {
	it("is the address's host, or the package or script a command starts, else the program", () => {
		assert.equal(nameOf({ kind: "http", url: "https://mcp.acme.dev/mcp" }), "acme");
		assert.equal(nameOf({ kind: "http", url: "https://radius.pi.dev/mcp" }), "radius");
		assert.equal(nameOf({ kind: "http", url: "https://acme.dev/mcp" }), "acme");
		assert.equal(nameOf({ kind: "http", url: "http://localhost:8080/mcp" }), "localhost");
		assert.equal(nameOf({ kind: "http", url: "http://127.0.0.1:8080/mcp" }), "127.0.0.1");
		assert.equal(nameOf({ kind: "stdio", command: "npx", args: ["-y", "@acme/files", "/tmp"] }), "files");
		assert.equal(nameOf({ kind: "stdio", command: "uvx", args: ["mcp-server-fetch"] }), "mcp-server-fetch");
		assert.equal(nameOf({ kind: "stdio", command: "/usr/local/bin/acme-mcp", args: ["--stdio"] }), "acme-mcp");
		assert.equal(nameOf({ kind: "stdio", command: "C:\\tools\\acme-mcp.exe", args: [] }), "acme-mcp.exe");
	});
});
