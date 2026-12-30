import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { type FileSearch, getOrThrow } from "@earendil-works/pi-durable/env";
import { afterAll, describe, expect, it } from "vitest";
import { Connection } from "../src/connection.ts";
import { openFileSearchOver } from "../src/file-search.ts";
import { LocalExecutionEnv } from "../src/list-files.ts";
import { RemoteExecutionEnv } from "../src/remote-env.ts";
import { daemon } from "./daemon.ts";

const context = BACKGROUND_CONTEXT;
const connections: Connection[] = [];
const dirs: string[] = [];
afterAll(() => {
	for (const connection of connections) connection.close();
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
});

function tree(files: string[]): string {
	const root = mkdtempSync(join(tmpdir(), "pi-env-search-"));
	dirs.push(root);
	for (const file of files) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), "");
	}
	return root;
}

function connect(command: string[]): Connection {
	const connection = new Connection({ command });
	connections.push(connection);
	return connection;
}

/** Queries `search` until its walk completed, then once more for `text`. */
async function settled(search: FileSearch, text: string): Promise<string[]> {
	for (;;) {
		const result = getOrThrow(await search.query(text, { limit: 5 }, context));
		if (result.complete) return result.matches.map((match) => match.path + (match.dir ? "/" : ""));
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe("openFileSearch", () => {
	it("searches through the daemon of a remote environment and of this machine", async () => {
		const root = tree(["Development/pi/README.md", "Development/notes.txt", ".cache/x/development.log"]);
		const remote = new RemoteExecutionEnv({
			os: process.platform,
			arch: process.arch,
			connection: connect([daemon]),
			id: "pi-env:test",
			cwd: root,
		});
		const local = new LocalExecutionEnv({ cwd: root, connection: connect([daemon]) });
		for (const env of [remote, local]) {
			const search = getOrThrow(await env.openFileSearch(".", undefined, context));
			expect(await settled(search, "Development")).toEqual(["Development/", ".cache/x/development.log"]);
			expect(await settled(search, "Development/")).toEqual(["Development/pi/", "Development/notes.txt"]);
			await search.close(context);
			// A closed search's handle is gone.
			expect((await search.query("x", undefined, context)).ok).toBe(false);
		}
	});

	it("fails with not_found for a missing directory and invalid for a bad bound", async () => {
		const root = tree(["file"]);
		const env = new RemoteExecutionEnv({
			os: process.platform,
			arch: process.arch,
			connection: connect([daemon]),
			id: "pi-env:test",
			cwd: root,
		});
		const missing = await env.openFileSearch("missing", undefined, context);
		expect(missing.ok ? "ok" : missing.error.code).toBe("not_found");
		const bad = await env.openFileSearch(".", { maxEntries: 0 }, context);
		expect(bad.ok ? "ok" : bad.error.code).toBe("invalid");
	});

	it("reports not_supported with daemons released before it", async () => {
		const root = tree(["file"]);
		const old = new RemoteExecutionEnv({
			os: process.platform,
			arch: process.arch,
			connection: connect([process.execPath, join(import.meta.dirname, "old-daemon.ts")]),
			id: "pi-env:old",
			cwd: root,
		});
		const opened = await old.openFileSearch(".", undefined, context);
		expect(opened.ok ? "ok" : opened.error.code).toBe("not_supported");
	});

	it("closes the search handle and returns aborted if aborted before searchOpen settles", async () => {
		const controller = new AbortController();
		const sent: Array<Record<string, unknown>> = [];
		const replyFrame = (id: number, json: Record<string, unknown>): Buffer => {
			const body = Buffer.from(JSON.stringify(json));
			const header = Buffer.alloc(13);
			header.writeUInt32BE(9 + body.length, 0);
			header.writeUInt8(2, 4);
			header.writeUInt32BE(id, 5);
			header.writeUInt32BE(body.length, 9);
			return Buffer.concat([header, body]);
		};
		const connection = new Connection({
			transport: async (token, events) => {
				events.data(Buffer.from(`PI-ENV ${token}\n`));
				return {
					write(data) {
						const bytes = Buffer.from(data);
						if (bytes[4] !== 1) return;
						const id = bytes.readUInt32BE(5);
						const json = JSON.parse(bytes.toString("utf8", 13, 13 + bytes.readUInt32BE(9))) as Record<
							string,
							unknown
						>;
						sent.push(json);
						if (json.op === "hello") {
							events.data(replyFrame(id, { protocol: 1, os: "linux", features: ["search"] }));
						} else if (json.op === "searchOpen") {
							// Abort races with the reply arriving: searchOpen resolves after abort is already set,
							// and the daemon never answers the subsequent close request.
							events.data(replyFrame(id, { handle: 17 }));
							controller.abort();
						}
					},
					close() {},
				};
			},
		});
		connections.push(connection);
		const started = Date.now();
		const result = await openFileSearchOver(
			connection,
			"/work",
			undefined,
			withAbortSignal(controller.signal, context),
		);
		expect(result.ok ? "ok" : result.error.code).toBe("aborted");
		expect(Date.now() - started).toBeLessThan(1000);
		expect(sent).toContainEqual({ op: "close", handle: 17 });
	});
});
