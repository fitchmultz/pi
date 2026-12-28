// A real worker reads a document. A second person's browser opens it by its feed position and seeks over HTTP.
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import {
	checkValue,
	BACKGROUND_CONTEXT as context,
	defineFacet,
	sessionOf,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { Http, makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import {
	callAnswer,
	callsAnswer,
	ids,
	owner,
	person,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { MEDIA_INLINE_MAX_BYTES } from "@earendil-works/pi-roam/v1/worker";
import { PNG } from "../../../test/page-uploads.ts";
import { BY } from "../../../test/things/kind-server.ts";
import { AgentConversation, MEDIA_CHUNK_BYTES, MediaRef, SessionMedia, SessionWorkspace } from "../contract.ts";
import { mediaPath } from "../media-route.ts";

/** Attachments in conversation order in the feed's untyped wire value. */
function attachments(value: unknown, type: string): MediaRef[] {
	if (value === null || typeof value !== "object") {
		return [];
	}
	if ("type" in value && value.type === type && "ref" in value && isRef(value.ref)) {
		return [value.ref];
	}
	return Object.values(value).flatMap((child) => attachments(child, type));
}

function isRef(value: unknown): value is MediaRef {
	return checkValue(MediaRef, value) === undefined;
}

/** Stop the second pull at the server until the socket closes. Check the real route refuses that pending read
 * with the request's cancellation, rather than silently finishing another worker read after the browser left. */
function disconnectProbe() {
	const pulling = Promise.withResolvers<number>();
	const stopped = Promise.withResolvers<boolean>();
	const offsets: number[] = [];
	const facet = defineFacet((_host, self) =>
		self.contribute(Http, {
			wraps: [
				{
					name: "watch-disconnect",
					phase: "observe",
					scope: "all",
					wrap: async (request, next) => {
						const response = await next(request);
						if (response.kind !== "bytes" || !request.headers.has("x-watch-disconnect")) {
							return response;
						}
						return {
							...response,
							read: async (offset, length, ctx) => {
								offsets.push(offset);
								if (offset === 0) {
									return response.read(offset, length, ctx);
								}
								const signal = ctx.abortSignal;
								assert.ok(signal);
								pulling.resolve(offset);
								await once(signal, "abort");
								try {
									const bytes = await response.read(offset, length, ctx);
									stopped.resolve(false);
									return bytes;
								} catch (error) {
									stopped.resolve(error === signal.reason);
									throw error;
								}
							},
						};
					},
				},
			],
		}),
	);
	return { facet, offsets, pulling: pulling.promise, stopped: stopped.promise };
}

await it("authenticates and streams one signed attachment, including seeks, disconnects and read withdrawal", async (test) => {
	const probe = disconnectProbe();
	const server = await testServer(
		{ plugins: [TEST_MODEL_PROVIDER], facets: [{ name: "test.disconnect", facet: probe.facet }] },
		context,
	);
	test.after(() => server.close(context));
	const maker = await owner(server, context);
	const store = await thingsStore(server.host, context);
	const name = "A résumé.pdf";
	// Larger than the TCP buffers: withdrawal after the first read must interrupt an unfinished stream.
	const bytes = new Uint8Array(16 * 1024 * 1024 + 19);
	bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
	bytes.set([10, 11, 12, 13, 14], MEDIA_CHUNK_BYTES - 2);
	bytes.set(new TextEncoder().encode("%%EOF\n"), bytes.length - 6);
	await writeFile(join(server.home, name), bytes);
	await writeFile(join(server.home, "pixel.png"), Buffer.from(PNG, "base64"));
	const shared = new Uint8Array(MEDIA_INLINE_MAX_BYTES + 1);
	shared.set(Buffer.from(PNG, "base64"));
	await writeFile(join(server.home, "first.png"), shared);
	await writeFile(join(server.home, "second.png"), shared);
	const provider = await testModelProvider(
		server,
		{
			workspace: store.pi,
			by: maker,
			script: [
				callAnswer("read", { path: "first.png" }),
				callAnswer("read", { path: "second.png" }),
				callsAnswer([
					{ tool: "read", args: { path: name } },
					{ tool: "read", args: { path: "pixel.png" } },
				]),
				"Done.",
			],
		},
		context,
	);
	const session = await server.host.root(async (ctx) => {
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		const machine = ids.thing(await until(one.thing, (value) => value !== "", within("This device", ctx)), Machine);
		const { workspace } = await makeWorkspace(
			await ctx.get(Things, {}),
			SessionWorkspace,
			{
				workspace: store.pi,
				name: "Media",
				by: { kind: "person", person: maker.person },
				input: {
					model: { provider, model: ids.model("faux-1"), thinking: "off" },
					location: { kind: "folder", location: { machine, folder: server.home } },
				},
			},
			ctx,
		);
		return sessionOf(workspace);
	}, context);
	const where = { session, conversation: ROOT_CONVERSATION };
	const { ref, images } = await server.host.root(
		async (ctx) => {
			const feed = withTicks(await ctx.get(AgentConversation, where), "read", "send");
			assert.ok(feed);
			await feed.submit({ parts: ["Read the document."], whenBusy: "steer", requestId: uuidv7() }, ctx);
			const view = await until(
				feed.view,
				(value) => attachments(value, "document").length === 1 && attachments(value, "image").length === 3,
				within("the PDF and three pictures", ctx),
			);
			return { ref: attachments(view, "document")[0], images: attachments(view, "image") };
		},
		context,
		{ principal: maker },
	);
	const reader = await person(server, { name: "Reader", in: [session], role: "viewer" }, context);
	const outsider = await person(server, { name: "Outside" }, context);
	const { signIn } = await server.host.root(
		async (ctx) =>
			(await ctx.get(SignIns, {})).issue(
				{
					person: reader.person,
					name: reader.name,
					subject: reader.person,
					provider: "test",
					label: "test",
					kind: "browser",
				},
				ctx,
			),
		context,
	);
	const path = mediaPath({ ...where, ref });
	const get = (url: string, init?: RequestInit) => fetch(`http://127.0.0.1:${server.port}${url}`, init);
	const headers = { authorization: `Bearer ${server.token(reader)}` };
	const names = [];
	for (const image of images) {
		const picture = await get(mediaPath({ ...where, ref: image }), { method: "HEAD", headers });
		assert.equal(picture.status, 200);
		const disposition = picture.headers.get("content-disposition") ?? "";
		assert.match(disposition, /^attachment; /);
		names.push(disposition.split("filename*=UTF-8''")[1]);
	}
	assert.deepEqual(names, ["first.png", "second.png", "image.png"]);
	assert.equal((await get(path)).status, 401);
	assert.equal((await get(path, { headers: { authorization: `Bearer ${server.token(outsider)}` } })).status, 403);
	assert.equal((await get(mediaPath({ ...where, ref: { ...ref, part: ref.part + 99 } }), { headers })).status, 404);
	const opened = await server.host.root(async (ctx) => (await ctx.get(SessionMedia, where)).open(ref, ctx), context, {
		principal: { ...reader, signIn },
	});
	assert.equal(opened.state, "present");
	const { url } = opened;
	assert.equal(url.split("?")[0], path);
	const head = await get(url, { method: "HEAD" });
	assert.equal(head.status, 200);
	assert.equal(head.body, null);
	assert.equal(head.headers.get("accept-ranges"), "bytes");
	assert.equal(head.headers.get("content-length"), String(bytes.length));
	assert.equal(head.headers.get("content-type"), "application/pdf");
	assert.equal(head.headers.get("cache-control"), "private, no-store");
	assert.equal(head.headers.get("x-content-type-options"), "nosniff");
	assert.match(head.headers.get("content-disposition") ?? "", /^inline; .*filename\*=UTF-8''A%20r%C3%A9sum%C3%A9.pdf/);
	assert.match(head.headers.get("content-security-policy") ?? "", /frame-ancestors 'self'; sandbox/);
	const whole = await get(url);
	assert.equal(whole.status, 200);
	assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), bytes);
	const start = MEDIA_CHUNK_BYTES - 2;
	const seek = await get(url, { headers: { range: `bytes=${start}-${start + 4}` } });
	assert.equal(seek.status, 206);
	assert.equal(seek.headers.get("content-range"), `bytes ${start}-${start + 4}/${bytes.length}`);
	assert.equal(seek.headers.get("content-length"), "5");
	assert.deepEqual(new Uint8Array(await seek.arrayBuffer()), bytes.slice(start, start + 5));
	const past = await get(url, { headers: { range: `bytes=${bytes.length}-` } });
	assert.equal(past.status, 416);
	assert.equal(past.headers.get("content-range"), `bytes */${bytes.length}`);
	const disconnected = new AbortController();
	const first = (
		await get(url, { signal: disconnected.signal, headers: { "x-watch-disconnect": "1" } })
	).body?.getReader();
	assert.ok(first);
	assert.equal((await first.read()).done, false);
	assert.equal(await probe.pulling, MEDIA_CHUNK_BYTES);
	disconnected.abort();
	await assert.rejects(first.read(), { name: "AbortError" });
	assert.equal(await probe.stopped, true, "the server's pending read stopped with the socket's cancellation");
	assert.deepEqual(probe.offsets, [0, MEDIA_CHUNK_BYTES]);
	const running = (await get(url)).body?.getReader();
	assert.ok(running);
	assert.equal((await running.read()).done, false);
	await store.setRole(
		{
			workspace: session,
			party: { kind: "person", person: reader.person },
			role: "none",
			by: BY,
			source: { kind: "manual" },
		},
		context,
	);
	await assert.rejects(async () => {
		while (!(await running.read()).done) {
			// Drain the bytes the socket already had when Read was withdrawn.
		}
	});
	assert.equal((await get(url, { headers: { range: "bytes=-6" } })).status, 403);
});
