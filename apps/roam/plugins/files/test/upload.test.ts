// Files' upload (`upload.ts`, `Files.upload`, `transfer.ts`), on Pi Roam's real server with This device in the mode the
// process's `PI_ROAM_LOCAL_PI_ENV` picks (the gates run this file in both). Pins: a file lands whole, once, replacing
// one of that name, by the single-use address `upload` answers (for that target only); a body cut short lands nothing
// and leaves no temp file; Use withdrawn mid-upload ends it (403), landing nothing and leaving no temp file; the route
// refuses without Use; Pi's data folder taken like any other, also through a link; a name holding `/` or naming `..`
// refused; a landing read again by the folder's listings and by the views of the file it replaced (page audit round
// 2, M1/M2: the open file kept its old size and the listing its old rows until the page asked again).
//
// One server: each case makes its own people and folder. Only their grants change, and only the data-folder case
// uses its upload target in Pi's data folder.

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	pathSegments,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	type ExecutionEnv,
	FileError,
	type HttpRequest,
	NodeExecutionEnv,
	OneThing,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { MachineConnections, type MachineHost } from "@earendil-works/pi-roam/v1/server/environments";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { person, refused, type TestServer, testServer, thingsStore, within } from "@earendil-works/pi-roam/v1/testing";
import { signInBuiltIns } from "../../../test/support.ts";
import { BY } from "../../../test/things/kind-server.ts";
import { eventually } from "../../../test/until.ts";
import { FILES_UPLOAD_MAX, FileShown, Files, FolderListing } from "../contract.ts";
import { CHUNK_SIZE, MAX_CHUNK_BYTES, uploadPath } from "../own.ts";
import { ChunkedUploads, land } from "../upload.ts";

let server: TestServer;
/** Pi's workspace. */
let pi: WorkspaceId;
/** This device's thing. */
let device: MachineId;
/** A folder of the case's own on This device, resolved. */
let dir: string;

before(async () => {
	server = await testServer({ leaveOut: signInBuiltIns("files"), bases: "installed" }, context);
	await server.host.root(async (ctx) => {
		const things = await thingsStore(server.host, ctx);
		pi = things.pi;
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		// This device's one thing implements the machine interface.
		device = (await until(one.thing, (thing) => thing !== "", within("This device", ctx))) as MachineId;
	}, context);
});

after(async () => {
	await server?.close(context);
	assert.deepEqual(server.errors, []);
});

beforeEach(async () => {
	dir = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-files-up-")));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

/** A person put into Pi, with Use on This device there. */
const someone = (name = "Ann") => person(server, { name, in: [pi] }, context);

/** Takes Use on This device in Pi from `who` (Viewer there: Read only). */
async function withdrawUse(who: PiRoamPrincipal & { kind: "person" }): Promise<void> {
	await server.host.root(async (ctx) => {
		const things = await thingsStore(server.host, ctx);
		const party = { kind: "person", person: who.person } as const;
		await things.setRole({ workspace: pi, thing: device, party, role: "viewer", source: BY, by: BY }, ctx);
	}, context);
}

/** The upload route's address for `name` in `folder` of This device in Pi. */
const route = (folder: string, name: string) => uploadPath(pi, device, join(folder, name));

/** `who`'s `Files.upload` answer for `name` in `folder`, called as a real sign-in of theirs (the address uses it). */
async function uploadUrl(who: PiRoamPrincipal & { kind: "person" }, folder: string, name: string): Promise<string> {
	return await asSignedIn(who, async (mine) => {
		const files = await mine.get(Files, { workspace: pi, machine: device });
		return (await files.upload({ folder, name }, mine)).url;
	});
}

async function asSignedIn<T>(
	who: PiRoamPrincipal & { kind: "person" },
	use: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
) {
	return server.host.root(async (ctx) => {
		const issued = await (await ctx.get(SignIns, {})).issue(
			{ person: who.person, name: who.name, provider: "test", subject: who.person, label: "test", kind: "browser" },
			ctx,
		);
		return server.host.root(use, ctx, { principal: { ...who, signIn: issued.signIn } });
	}, context);
}

/** A PUT of `body` to `path` with `headers`; its status. */
async function put(path: string, body: string, headers: Record<string, string> = {}): Promise<number> {
	const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { method: "PUT", body, headers });
	await response.arrayBuffer();
	return response.status;
}

/** A PUT of `path` whose body the case writes piece by piece; the request, and its response once it comes. */
function streamed(path: string, headers: Record<string, string>) {
	const request = httpRequest({ host: "127.0.0.1", port: server.port, path, method: "PUT", headers });
	const response = new Promise<IncomingMessage>((resolve, reject) => {
		request.on("response", resolve);
		request.on("error", reject);
	});
	return { request, response };
}

/** A loss that never comes. */
const NOT_LOST = new AbortController().signal;

/** This device's files with `failing` in place of some of their calls. */
function hostWith(failing: Partial<ExecutionEnv>): MachineHost {
	const env = new NodeExecutionEnv({ cwd: dir });
	// The real environment's own calls, bound to it, but those `failing` replaces.
	const wrapped = new Proxy(env, {
		get: (target, key) => {
			if (Object.hasOwn(failing, key)) return failing[key as keyof ExecutionEnv];
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const home = "/home/test" as MachineHost["home"];
	return {
		env: wrapped,
		hidden: [],
		info: { os: "linux", arch: "x64" },
		platform: "posix",
		home,
		uploads: `${home}/uploads`,
		fetch,
	};
}

/** `text` as a body of one chunk. */
async function* chunks(text: string): AsyncIterable<Uint8Array> {
	yield new TextEncoder().encode(text);
}

/** What an upload's temp file's name holds. */
const TEMP = ".pi-roam-upload-";

/** The names in the case's folder, sorted. */
const listed = async () => (await readdir(dir)).sort();

const address = (path: string) => `http://127.0.0.1:${server.port}${path}`;
const bearer = (who: PiRoamPrincipal) => ({ authorization: `Bearer ${server.token(who)}` });

async function start(path: string, size: number, headers?: Record<string, string>) {
	const response = await fetch(address(path), { method: "POST", body: JSON.stringify({ size }), headers });
	assert.equal(response.status, 200, await response.clone().text());
	const reply = (await response.json()) as {
		uploadId: string;
		url?: string;
		chunkSize: number;
		maxChunkBytes: number;
		offset: number;
	};
	assert.match(reply.uploadId, /^[a-f0-9]{32}$/);
	assert.equal(reply.chunkSize, CHUNK_SIZE);
	assert.equal(reply.maxChunkBytes, MAX_CHUNK_BYTES);
	assert.equal(reply.offset, 0);
	const continuation = reply.url ?? path;
	return {
		id: reply.uploadId,
		url: reply.url,
		upload: `${continuation}${continuation.includes("?") ? "&" : "?"}upload=${reply.uploadId}`,
	};
}

/** Resolves once the case's folder is empty; else throws `left` (what a wait that never ends prints). */
async function cleared(left: string): Promise<void> {
	if ((await listed()).length > 0) throw new Error(left);
}

describe("an upload", () => {
	it("lands whole, once, replacing a file of that name", async () => {
		await writeFile(join(dir, "a.txt"), "old");
		const url = await uploadUrl(await someone(), dir, "a.txt");
		assert.equal(await put(url, "new content"), 200);
		assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "new content", "the upload landed whole");
		assert.deepEqual(await listed(), ["a.txt"], "no temp file left");
		assert.equal(await put(url, "again"), 401, "the address is used up");
		assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "new content");
	});

	it("is signed in for its target only: another name in the address is refused", async () => {
		const url = await uploadUrl(await someone(), dir, "a.txt");
		const other = url.replace("/a.txt?", "/b.txt?");
		assert.notEqual(other, url);
		assert.equal(await put(other, "x"), 401, "the address signs in for a.txt only");
		assert.deepEqual(await listed(), []);
	});

	it("lands nothing from a body cut short, and leaves no temp file", async () => {
		const ann = await someone();
		const { request, response } = streamed(route(dir, "cut.bin"), {
			authorization: `Bearer ${server.token(ann)}`,
			"content-length": "1000000",
		});
		response.catch(() => {});
		request.write(Buffer.alloc(1000));
		await eventually(listed, (names) => names.some((name) => name.includes(TEMP)));
		request.destroy();
		await eventually(() => cleared("a temp file is left after a cut body"));
		assert.deepEqual(await listed(), [], "nothing landed from a cut body");
	});

	it("ends when Use is withdrawn, landing nothing", async () => {
		const ann = await someone();
		const { request, response } = streamed(route(dir, "late.bin"), {
			authorization: `Bearer ${server.token(ann)}`,
			"transfer-encoding": "chunked",
		});
		request.write(Buffer.alloc(1000));
		await eventually(listed, (names) => names.some((name) => name.includes(TEMP)));
		await withdrawUse(ann);
		let answered: IncomingMessage | undefined;
		void response.then((answer) => {
			answered = answer;
		});
		// More bytes after the loss, until one finds it.
		await eventually(() => {
			request.write(Buffer.alloc(1000));
			if (answered === undefined) throw new Error("the upload goes on after Use was withdrawn");
			return answered;
		});
		assert.equal((await response).statusCode, 403, "a withdrawn Use refuses the upload");
		request.destroy();
		await eventually(() => cleared("a temp file is left after the loss"));
		assert.deepEqual(await listed(), [], "nothing landed after the loss");
	});

	it("is refused without Use", async () => {
		const ann = await someone();
		await withdrawUse(ann);
		assert.equal(await put(route(dir, "a.txt"), "x", { authorization: `Bearer ${server.token(ann)}` }), 403);
		assert.deepEqual(await listed(), []);
	});
});

describe("a chunked upload", () => {
	it("uses its signed address for several requests, resumes at the acknowledged offset, and lands once", async () => {
		const url = await uploadUrl(await someone(), dir, "parts.txt");
		const { id, url: continuation, upload } = await start(url, 6);
		assert.ok(continuation !== undefined);
		const continued = new URL(address(continuation));
		assert.ok(continued.pathname.endsWith(`/${id}`));
		assert.equal(await put(url, "old token"), 401);
		assert.equal(await put(continuation, "plain PUT"), 403, "a continuation needs its own upload ID");
		const wrong = "0".repeat(32);
		assert.equal(await put(`${continuation}&upload=${wrong}&offset=0`, "a"), 403);
		assert.equal(await put(`${upload.replace(`/${id}?`, `/${wrong}?`)}&offset=0`, "a"), 401);
		continued.pathname = new URL(address(url)).pathname;
		assert.equal(
			await put(continued.pathname + continued.search, "plain PUT"),
			401,
			"the day token cannot sign in to the target",
		);
		const write = (offset: number, body: string) =>
			fetch(address(`${upload}&offset=${offset}`), { method: "PUT", body });
		const complete = () => fetch(address(`${upload}&complete=1`), { method: "POST" });
		const early = await complete();
		assert.equal(early.status, 409);
		assert.deepEqual(await early.json(), { offset: 0 });
		const first = await write(0, "abc");
		assert.equal(first.status, 200);
		assert.deepEqual(await first.json(), { offset: 3 });
		const duplicate = await write(0, "abc");
		assert.equal(duplicate.status, 200);
		assert.deepEqual(await duplicate.json(), { offset: 3 });
		const overlapping = await write(2, "cde");
		assert.equal(overlapping.status, 409);
		assert.deepEqual(await overlapping.json(), { offset: 3 });
		const skipped = await write(4, "ef");
		assert.equal(skipped.status, 409);
		assert.deepEqual(await skipped.json(), { offset: 3 });
		assert.equal(await put(`${upload}&offset=3`, "long"), 413);
		assert.equal(await put(`${upload}&offset=3`, "def"), 200);
		assert.ok(
			(await listed()).every((name) => name.startsWith(TEMP)),
			"only the temp file before completion",
		);
		assert.equal((await complete()).status, 200);
		assert.deepEqual(await listed(), ["parts.txt"]);
		assert.equal(await readFile(join(dir, "parts.txt"), "utf8"), "abcdef");
		// A retried completion just returns the receipt; it never writes to the target again.
		await writeFile(join(dir, "parts.txt"), "changed");
		assert.equal((await complete()).status, 200);
		assert.equal((await write(0, "new")).status, 404, "a completion receipt does not grant writes");
		assert.equal(await readFile(join(dir, "parts.txt"), "utf8"), "changed");
	});

	it("a canceled continuation cannot write or start again with its day token", async () => {
		const { url, upload } = await start(await uploadUrl(await someone(), dir, "stopped.txt"), 3);
		assert.ok(url !== undefined);
		assert.equal(await put(`${upload}&offset=0`, "abc"), 200);
		assert.equal((await fetch(address(upload), { method: "DELETE" })).status, 200);
		assert.equal((await fetch(address(upload), { method: "DELETE" })).status, 200);
		assert.equal(await put(`${upload}&offset=0`, "new"), 404);
		assert.equal(await put(url, "new"), 403);
		assert.equal((await fetch(address(url), { method: "POST", body: '{"size":3}' })).status, 403);
		assert.deepEqual(await listed(), []);
	});

	it("refuses an invalid start size or malformed offset, and binds the upload to its person and target", async () => {
		const ann = await someone();
		const path = route(dir, "mine");
		const headers = bearer(ann);
		for (const [body, status] of [
			["not JSON", 400],
			['{"size":"1"}', 400],
			['{"size":-1}', 400],
			['{"size":1.5}', 400],
			[JSON.stringify({ size: FILES_UPLOAD_MAX + 1 }), 413],
		] as const) {
			assert.equal((await fetch(address(path), { method: "POST", body, headers })).status, status);
		}
		assert.deepEqual(await listed(), []);
		const { id } = await start(path, 1, headers);
		const upload = `${path}?upload=${id}`;
		assert.equal(await put(`${upload}&offset=-1`, "a", headers), 400);
		assert.equal(await put(`${upload.replace("/mine?", "/other?")}&offset=0`, "a", headers), 403);
		assert.equal(await put(`${upload}&offset=0`, "a", bearer(await someone("Ben"))), 403);
		await withdrawUse(ann);
		assert.equal(await put(`${upload}&offset=0`, "a", headers), 403);
		assert.deepEqual(await listed(), [], "loss of access discards the upload");
	});

	it("takes a Read attachment slot only once and does not replace a file that appeared before completion", async () => {
		const ann = await someone();
		await withdrawUse(ann);
		const { url, path } = await asSignedIn(ann, async (ctx) => {
			const files = await ctx.get(Files, { workspace: pi, machine: device });
			return files.attach({ name: "note.txt" }, ctx);
		});
		const replay = new URL(address(url));
		const slot = replay.searchParams.get("slot")!;
		replay.search = new URLSearchParams({ slot }).toString();
		const withSlot = () => fetch(replay, { method: "POST", body: JSON.stringify({ size: 4 }), headers: bearer(ann) });
		await writeFile(path, "first");
		assert.equal((await withSlot()).status, 403, "an existing file refuses the start without taking the slot");
		await rm(path);
		const { upload } = await start(url, 4);
		assert.equal((await withSlot()).status, 403, "the slot belongs to the upload that already started");
		assert.equal(await put(`${upload}&offset=0`, "mine"), 200, "the next request does not need the slot again");
		await writeFile(path, "other");
		assert.equal((await fetch(address(`${upload}&complete=1`), { method: "POST" })).status, 403);
		assert.equal(await readFile(path, "utf8"), "other");
		assert.ok((await readdir(join(path, ".."))).every((name) => !name.startsWith(TEMP)));
	});

	it("refuses a start during shutdown without taking its Read attachment slot", async () => {
		const ann = await someone();
		await withdrawUse(ann);
		const closed = new ChunkedUploads();
		await closed.close();
		const keep = (await server.host.registry(MachineConnections, context)).value;
		await asSignedIn(ann, async (ctx) => {
			const files = await ctx.get(Files, { workspace: pi, machine: device });
			const { url, path } = await files.attach({ name: "after-shutdown.txt" }, ctx);
			const asked = new URL(address(url));
			const request: HttpRequest = {
				method: "POST",
				path: asked.pathname,
				params: { workspace: pi, machine: device, "*": pathSegments(path).join("/") },
				query: asked.searchParams,
				headers: new Headers(),
				origin: asked.origin,
				provenance: { kind: "local" },
				framer: undefined,
				nonce: "",
				remoteAddress: undefined,
				json: async () => ({ size: 0 }),
				body: () => chunks(""),
			};
			assert.deepEqual(await closed.handle(request, await ctx.get(Things, {}), keep, ctx), {
				kind: "error",
				status: 503,
			});
			const { upload } = await start(url, 0);
			assert.equal(
				(await fetch(address(upload), { method: "DELETE" })).status,
				200,
				"the live route could still take the slot",
			);
		});
	});

	it("truncates the partial write before retrying the same offset", async () => {
		const headers = bearer(await someone());
		const path = route(dir, "cut.bin");
		const size = 3 * 1024 * 1024;
		const { upload } = await start(path, size, headers);
		const temp = join(dir, (await listed())[0]!);
		const cut = streamed(`${upload}&offset=0`, { ...headers, "content-length": String(size) });
		void cut.response.catch(() => {});
		cut.request.write(Buffer.alloc(2 * 1024 * 1024, "x"));
		await eventually(
			async () => (await stat(temp)).size,
			(bytes) => bytes === 2 * 1024 * 1024,
		);
		cut.request.destroy();
		const retry = "y".repeat(size);
		assert.equal(await put(`${upload}&offset=0`, retry, headers), 200);
		assert.equal((await fetch(address(`${upload}&complete=1`), { method: "POST", headers })).status, 200);
		assert.equal(await readFile(join(dir, "cut.bin"), "utf8"), retry);
	});

	it("refreshes the idle deadline on body reads and lets a same-offset retry replace a stalled reader", async (t) => {
		const timers = t.mock.method(globalThis, "setTimeout");
		const headers = bearer(await someone());
		const size = 3 * 1024 * 1024;
		const { upload } = await start(route(dir, "stalled.bin"), size, headers);
		const idle = timers.mock.calls.find(({ arguments: [, ms] }) => ms === 10 * 60 * 1000)?.result;
		assert.ok(idle !== undefined, "the session has an idle deadline");
		const refresh = t.mock.method(idle, "refresh");
		const temp = join(dir, (await listed())[0]!);
		const active = streamed(`${upload}&offset=0`, { ...headers, "content-length": String(size) });
		void active.response.catch(() => {});
		try {
			const initial = 64 * 1024;
			const flushed = 2 * 1024 * 1024;
			active.request.write(Buffer.alloc(initial, "x"));
			await eventually(
				() => refresh.mock.callCount(),
				(times) => times > 0,
			);
			assert.equal((await stat(temp)).size, 0, "reading bytes refreshed the deadline even before the first append");
			active.request.write(Buffer.alloc(flushed - initial, "x"));
			await eventually(
				async () => (await stat(temp)).size,
				(bytes) => bytes === flushed,
			);
			const retry = "y".repeat(size);
			const response = await fetch(address(`${upload}&offset=0`), {
				method: "PUT",
				headers,
				body: retry,
				signal: AbortSignal.timeout(5000),
			});
			assert.equal(response.status, 200);
			assert.deepEqual(await response.json(), { offset: size });
			assert.equal(
				(await active.response).statusCode,
				409,
				"the stalled request ended without closing its socket first",
			);
			assert.equal((await fetch(address(`${upload}&complete=1`), { method: "POST", headers })).status, 200);
			assert.equal(await readFile(join(dir, "stalled.bin"), "utf8"), retry);
		} finally {
			active.request.destroy();
		}
	});

	it("deletes and forgets an upload while a chunk waits for more bytes", async () => {
		const headers = bearer(await someone());
		const { upload } = await start(route(dir, "cancel.bin"), 3 * 1024 * 1024, headers);
		const temp = join(dir, (await listed())[0]!);
		const active = streamed(`${upload}&offset=0`, { ...headers, "transfer-encoding": "chunked" });
		void active.response.catch(() => {});
		try {
			active.request.write(Buffer.alloc(2 * 1024 * 1024));
			await eventually(
				async () => (await stat(temp)).size,
				(bytes) => bytes === 2 * 1024 * 1024,
			);
			const abort = () => fetch(address(upload), { method: "DELETE", headers, signal: AbortSignal.timeout(5000) });
			assert.equal((await abort()).status, 200);
			assert.deepEqual(await listed(), []);
			assert.equal((await abort()).status, 200);
			assert.equal(await put(`${upload}&offset=0`, "a", headers), 404);
		} finally {
			active.request.destroy();
		}
	});
});

describe("a landing's readers", () => {
	it("are the folder's listings and the views of the file, which read it again", async (t) => {
		await writeFile(join(dir, "a.txt"), "old");
		const ann = await someone();
		const client = await server.client(ann, context);
		t.after(() => client.close(context));
		const listing = await client.get(
			FolderListing,
			{ workspace: pi, machine: device, path: dir, folders: false, hidden: true, screen: "s1" },
			context,
		);
		const shown = await client.get(FileShown, { workspace: pi, machine: device, path: join(dir, "a.txt") }, context);
		// Followed for the whole case, as an open pane follows them.
		const rows = await listing.entries.watch(context);
		rows.start(async () => {});
		const entry = await shown.entry.watch(context);
		entry.start(async () => {});
		await until(listing.entries, (value) => value?.rows.length === 1, within("the listing", context));
		await until(shown.entry, (value) => value?.kind === "found", within("the file", context));
		assert.equal(await put(await uploadUrl(ann, dir, "b.txt"), "new"), 200);
		await until(
			listing.entries,
			(value) => value?.rows.map((row) => row.name).join() === "a.txt,b.txt",
			within("the new file listed", context),
		);
		assert.equal(await put(await uploadUrl(ann, dir, "a.txt"), "replaced"), 200);
		await until(
			shown.entry,
			(value) => value?.kind === "found" && value.entry.size === "replaced".length,
			within("the replaced file's new size", context),
		);
		await rows.stop();
		await entry.stop();
	});
});

describe("an upload's size and name", () => {
	it("lands a body past the default 1 MiB limit whole", async () => {
		const ann = await someone();
		const body = "x".repeat(2 * 1024 * 1024);
		const status = await put(route(dir, "big.txt"), body, { authorization: `Bearer ${server.token(ann)}` });
		assert.equal(status, 200, "a 2 MiB upload is taken");
		assert.equal((await readFile(join(dir, "big.txt"), "utf8")).length, body.length, "a 2 MiB upload lands whole");
	});

	it("refuses a body declared past 2 GiB (413), leaving the target as it was and no temp file", async () => {
		await writeFile(join(dir, "a.txt"), "old");
		const ann = await someone();
		const { request, response } = streamed(route(dir, "a.txt"), {
			authorization: `Bearer ${server.token(ann)}`,
			"content-length": String(FILES_UPLOAD_MAX + 1),
		});
		request.write(Buffer.alloc(10));
		assert.equal((await response).statusCode, 413, "a body past 2 GiB is refused");
		request.destroy();
		await eventually(async () => {
			const names = await listed();
			if (names.length !== 1) throw new Error("a temp file is left after a refused body");
			return names;
		});
		assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "old");
	});

	it("lands a name of 255 bytes, the longest a folder takes", async () => {
		const ann = await someone();
		const name = `${"n".repeat(251)}.txt`;
		const status = await put(route(dir, name), "long", { authorization: `Bearer ${server.token(ann)}` });
		assert.equal(status, 200, "a 255-byte name is taken");
		assert.deepEqual(await listed(), [name], "a 255-byte name lands");
	});
});

describe("landing", () => {
	it("is done once renamed: a failing flush of the folder is reported, never refused", async (t) => {
		await writeFile(join(dir, "a.txt"), "old");
		const errors = t.mock.method(console, "error", () => {});
		const at = hostWith({ flushDir: async () => ({ ok: false, error: new FileError("unknown", "flush failed") }) });
		await land(at, { folder: dir, path: join(dir, "a.txt") }, chunks("new"), NOT_LOST, context);
		assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "new", "the file landed though the flush failed");
		assert.ok(errors.mock.calls.some((call) => String(call.arguments[0]).includes("was not flushed")));
	});

	it("reports a temp file it could not remove", async (t) => {
		const errors = t.mock.method(console, "error", () => {});
		const at = hostWith({
			appendFile: async () => ({ ok: false, error: new FileError("unknown", "append failed") }),
			remove: async () => ({ ok: false, error: new FileError("unknown", "remove failed") }),
		});
		await assert.rejects(land(at, { folder: dir, path: join(dir, "a.txt") }, chunks("new"), NOT_LOST, context));
		assert.ok(
			errors.mock.calls.some((call) => String(call.arguments[0]).includes("was not removed")),
			"a failed removal of the temp file is reported",
		);
	});
});

describe("where an upload goes", () => {
	it("may be Pi's data folder, also through a link", async () => {
		const data = await realpath(server.dataDir);
		await symlink(data, join(dir, "data"));
		const url = await uploadUrl(await someone(), join(dir, "data"), "files-upload.txt");
		assert.equal(await put(url, "landed"), 200);
		assert.equal(await readFile(join(data, "files-upload.txt"), "utf8"), "landed");
	});

	it("is a name in the folder: no `/` or `\\`, never `..`", async (t) => {
		const ann = await someone();
		const client = await server.client(ann, context);
		t.after(() => client.close(context));
		const files = await client.get(Files, { workspace: pi, machine: device }, context);
		await assert.rejects(files.upload({ folder: dir, name: ".." }, context), "a name naming `..` is refused");
		await refused(files.upload({ folder: dir, name: "a/b" }, context), "invalid");
		await assert.rejects(
			files.upload({ folder: dir, name: "a\\b" }, context),
			"a name with `\\` is refused: the address can't carry it",
		);
		const auth = { authorization: `Bearer ${server.token(ann)}` };
		assert.equal(await put(`${uploadPath(pi, device, dir)}/a%2Fb`, "x", auth), 400, "a name with `/` is refused");
	});
});
