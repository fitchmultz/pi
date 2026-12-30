// Tests of the launcher's credentials (slice 11 §4; fix round 1, Fable M2): a pairing answer the server sends is shown
// on the real terminal only when it is a plain code; anything else (an escape sequence) fails the pairing. A paired
// token is saved in a file only its user reads, never over an existing one.

import type * as FsPromises from "node:fs/promises";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { tokenOf } from "../../../src/node/tui/credentials.ts";
import { tempRoot } from "../plugins/support.ts";

const opened = vi.hoisted(() => vi.fn<(file: FsPromises.FileHandle) => void>());

vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof FsPromises>();
	return {
		...original,
		open: async (...args: Parameters<typeof original.open>) => {
			const file = await original.open(...args);
			if (args[1] === "wx") opened(file);
			return file;
		},
	};
});

/** A server answering every pairing request with `answer`, and what it was asked: each request's path and body. */
async function pairingServer(answer: unknown): Promise<{ url: URL; asked: unknown[]; close(): void }> {
	const asked: unknown[] = [];
	const server = createServer(async (request, response) => {
		asked.push([request.url, await json(request)]);
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify(answer));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return { url: new URL(`http://127.0.0.1:${port}`), asked, close: () => server.close() };
}

describe("pairing", () => {
	it("aborts a pending poll delay immediately with the caller's reason", async () => {
		const server = await pairingServer({ code: "ABCD-EFGH", poll: "secret" });
		const shown = Promise.withResolvers<void>();
		const controller = new AbortController();
		const reason = new Error("cancelled pairing");
		try {
			const pairing = tokenOf({ kind: "pairing", label: "t" }, server.url, () => shown.resolve(), controller.signal);
			const outcome = pairing.catch((error: unknown) => error);
			await shown.promise;
			controller.abort(reason);
			expect(await Promise.race([outcome, setImmediate("poll delay did not abort")])).toBe(reason);
			expect(server.asked).toHaveLength(1);
		} finally {
			server.close();
		}
	});

	it("refuses a code that is no plain code, showing nothing", async () => {
		for (const code of ["\x1b]52;c;Y3VybA==\x07", "AB\r\nCD", "x".repeat(40), 7]) {
			const server = await pairingServer({ code, poll: "p" });
			const said: string[] = [];
			await expect(
				tokenOf(
					{ kind: "pairing", label: "t" },
					server.url,
					(line) => said.push(line),
					new AbortController().signal,
				),
			).rejects.toThrow("pairing answer is malformed");
			expect(said).toEqual([]);
			server.close();
		}
	});

	it("asks with the device's label, then polls with the secret it got", async () => {
		const server = await pairingServer({ code: "ABCD-EFGH", poll: "secret", status: "approved", token: "one" });
		const said: string[] = [];
		const say = (line: string) => void said.push(line);
		await tokenOf({ kind: "pairing", label: "my laptop" }, server.url, say, new AbortController().signal);
		expect(server.asked).toEqual([
			["/_chord/pair", { label: "my laptop" }],
			["/_chord/pair/poll", { poll: "secret" }],
		]);
		expect(said).toEqual([
			expect.stringContaining(`Pairing code ABCD-EFGH: approve it at ${server.url}_chord/pair/`),
		]);
		server.close();
	});

	it("saves the token with mode 0600 in one step, and leaves a file already there alone", async () => {
		const server = await pairingServer({ code: "ABCD-EFGH", poll: "p", status: "approved", token: "one" });
		const dir = await tempRoot();
		const pair = (save: string) =>
			tokenOf({ kind: "pairing", label: "t", save }, server.url, () => {}, new AbortController().signal);
		const saved = join(dir, "token");
		await writeFile(join(dir, "mine"), "mine");
		expect(await Promise.all([pair(saved), pair(join(dir, "mine"))])).toEqual(["one", "one"]);
		expect(await readFile(saved, "utf8")).toBe("one\n");
		expect((await stat(saved)).mode & 0o777).toBe(0o600);
		expect(await readFile(join(dir, "mine"), "utf8")).toBe("mine");
		expect((await readdir(dir)).sort()).toEqual(["mine", "token"]);
		server.close();
	});

	it("closes and removes the temporary token after a sync failure", async () => {
		const server = await pairingServer({ code: "ABCD-EFGH", poll: "p", status: "approved", token: "one" });
		const dir = await tempRoot();
		const saved = join(dir, "token");
		opened.mockImplementation((file) => {
			file.sync = () => Promise.reject(new Error("test: token sync failed"));
		});
		try {
			await expect(
				tokenOf({ kind: "pairing", label: "t", save: saved }, server.url, () => {}, new AbortController().signal),
			).rejects.toThrow("test: token sync failed");
			expect(opened.mock.calls[0]?.[0].fd).toBe(-1);
			expect(await readdir(dir)).toEqual([]);
		} finally {
			opened.mockReset();
			server.close();
		}
	});
});
