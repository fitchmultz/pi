// End-to-end worker tests for MCP multimodal resources, `save_mcp_output`, blob persistence, and zero raw base64
// duplication in `NestedCallDoc` (`worker.ts` + `code-mode-tools.ts`), run through a real session worker (`testHarness`)
// against a fake HTTP MCP server advertising tools and resources.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type Contract, BACKGROUND_CONTEXT as context, sessionOf, until, withTicks } from "@earendil-works/pi-roam/v1";
import { makeThing, makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner as machineOwner,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import {
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	isMediaBlobRef,
	MEDIA_INLINE_MAX_BYTES,
	type MediaBlobRef,
	NestedCallDoc,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { harnessWorld, holdingOf } from "../../../test/harness-world.ts";
import { eventually } from "../../../test/until.ts";
import { type McpServerId, McpServerKind } from "../contract.ts";
import { McpFilesKind } from "../files-kind.ts";
import { mcpPlugin } from "../plugin.ts";
import mcpWorker from "../worker.ts";
import { type HttpMcp, httpMcp } from "./http-server.ts";

const MCP = fileURLToPath(new URL("../", import.meta.url));

const PDF_BYTES = new Uint8Array(Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"));
const PDF_B64 = Buffer.from(PDF_BYTES).toString("base64");
const MP4_BYTES = Uint8Array.from([
	0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f,
	0x6d, 0x69, 0x73, 0x6f, 0x32,
]);
const MP4_B64 = Buffer.from(MP4_BYTES).toString("base64");
const LARGE_PNG = (() => {
	const bytes = new Uint8Array(MEDIA_INLINE_MAX_BYTES + 4096);
	bytes.set([
		137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196,
		137,
	]);
	return bytes;
})();
const LARGE_PNG_B64 = Buffer.from(LARGE_PNG).toString("base64");

let t: TestServer | undefined;
let h: TestHarness | undefined;
let http: HttpMcp | undefined;
let mediaServerId: McpServerId | undefined;
let resourceReadCount = 0;
let holdStarted: PromiseWithResolvers<undefined> | undefined;
let releaseHold: PromiseWithResolvers<undefined> | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
	return Array.isArray(value);
}

function collectBlobRefs(value: unknown, refs: Set<MediaBlobRef>): void {
	if (isUnknownArray(value)) {
		for (const item of value) {
			collectBlobRefs(item, refs);
		}
		return;
	}
	if (!isRecord(value)) {
		return;
	}
	if (typeof value.blobRef === "string" && isMediaBlobRef(value.blobRef)) {
		refs.add(value.blobRef);
	}
	for (const entry of Object.values(value)) {
		collectBlobRefs(entry, refs);
	}
}

before(async () => {
	http = await httpMcp({
		more: [
			{
				name: "artifact",
				description: "Returns an embedded PDF and oversized PNG.",
				inputSchema: { type: "object" },
			},
			{
				name: "link",
				description: "Returns a resource_link pointing to docs://report.pdf.",
				inputSchema: { type: "object" },
			},
			{
				name: "hold",
				description: "Pauses until released so NestedCallDoc can be inspected live.",
				inputSchema: { type: "object" },
			},
		],
		resources: [
			{
				uri: "docs://report.pdf",
				name: "report.pdf",
				title: "Report",
				mimeType: "application/pdf",
				size: PDF_BYTES.byteLength,
				blob: PDF_B64,
			},
			{
				uri: "docs://demo.mp4",
				name: "demo.mp4",
				mimeType: "video/mp4",
				size: MP4_BYTES.byteLength,
				blob: MP4_B64,
			},
			{
				uri: "docs://mislabeled.pdf",
				name: "mislabeled.pdf",
				mimeType: "text/plain",
				size: PDF_BYTES.byteLength,
				blob: PDF_B64,
			},
		],
		onReadResource: () => {
			resourceReadCount++;
		},
		beforeToolCall: async (name) => {
			if (name !== "hold") {
				return;
			}
			holdStarted?.resolve(undefined);
			await releaseHold?.promise;
		},
		onCall: (name) => {
			if (name === "hold") {
				return { content: [{ type: "text", text: "released" }] };
			}
			if (name === "artifact") {
				return {
					content: [
						{ type: "text", text: "Artifact ready" },
						{ type: "image", data: LARGE_PNG_B64, mimeType: "image/png" },
						{
							type: "resource",
							resource: { uri: "docs://embedded.pdf", mimeType: "application/pdf", blob: PDF_B64 },
						},
					],
				};
			}
			if (name === "link") {
				return {
					content: [
						{
							type: "resource_link",
							uri: "docs://report.pdf",
							name: "report.pdf",
							mimeType: "application/pdf",
							size: PDF_BYTES.byteLength,
						},
					],
				};
			}
			return;
		},
	});
	t = await testServer({ plugins: [TEST_MODEL_PROVIDER] }, context);
	const by = { kind: "person", person: (await machineOwner(t, context)).person } as const;
	h = await testHarness(t, { plugins: [MCP] }, context);
	const serverUrl = http.url;
	const workspace = h.workspace;
	await t.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		mediaServerId = (
			await makeThing(
				things,
				McpServerKind,
				{ workspace, name: "Media", input: { transport: { kind: "http", url: serverUrl } }, by },
				ctx,
			)
		).thing;
	}, context);
});

after(async () => {
	try {
		await h?.close(context);
	} finally {
		try {
			await t?.close(context);
		} finally {
			await http?.close();
		}
	}
});

async function script(code: string): Promise<unknown> {
	assert.ok(h !== undefined, "test harness not initialized");
	h.respond([
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("ok")]),
	]);
	assert.equal((await h.ask("go", context)).status, "done");
	const last = h.results().findLast(({ tool }) => tool === "codemode");
	assert.ok(last !== undefined, "expected codemode tool result");
	if (last.isError) {
		return { error: last.text };
	}
	return JSON.parse(last.text.slice(last.text.indexOf("{")));
}

function reportRegistrationError(error: unknown): void {
	queueMicrotask(() => {
		throw error instanceof Error ? error : new Error(String(error));
	});
}

function suite(name: string, fn: () => void): void {
	describe(name, fn).catch(reportRegistrationError);
}

function testCase(name: string, fn: () => Promise<void> | void): void {
	it(name, fn).catch(reportRegistrationError);
}

suite("MCP worker multimodal media projection", () => {
	testCase("offers resource tools as soon as the cold worker's holding is published", async () => {
		assert.ok(t !== undefined);
		const by = { kind: "person", person: (await machineOwner(t, context)).person } as const;
		const place = await t.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const pi = await things.pi({}, ctx);
			const files = await ctx.get(OneThing, { kind: McpFilesKind.name });
			const thing = ids.thing(await until(files.thing, (id) => id !== "", within("MCP files", ctx)), McpFilesKind);
			const { workspace } = await makeWorkspace(
				things,
				SessionWorkspace,
				{ workspace: pi, name: "Cold MCP", input: {}, by },
				ctx,
			);
			return { thing, session: sessionOf(workspace) };
		}, context);
		const world = await harnessWorld(context, {
			server: t.host,
			session: place.session,
			facets: [{ name: mcpPlugin.name, facet: mcpWorker }],
		});
		try {
			const ref = await world.host.get<Contract>(
				McpFilesKind.contract,
				{ workspace: place.session, thing: place.thing },
				context,
			);
			assert.ok(ref.granted.has("read"));
			const plugins = await world.host.registry(HarnessPlugins, context);
			const resources = () => plugins.value.get(mcpPlugin.id("resources"))?.value.tools?.map(({ name }) => name);
			assert.equal(resources(), undefined);
			world.hold(
				holdingOf({
					[McpFilesKind.name]: [
						{
							thing: place.thing,
							workspace: place.session,
							kind: McpFilesKind.name,
							implements: ids.kind(""),
							depth: 1,
							ref,
							granted: ref.granted,
						},
					],
				}),
			);
			// Read the same registry as harness readiness, without waiting for an `onLive` watch to catch up.
			assert.deepEqual(resources()?.sort(), ["list_mcp_resources", "read_mcp_resource", "save_mcp_output"]);
			world.hold(holdingOf({}));
			assert.equal(resources(), undefined);
		} finally {
			await world.close(context);
		}
	});

	testCase(
		"lists MCP resources without downloading bytes and reads PDF/video/mislabeled resources into blobs",
		async () => {
			const listed = await eventually(
				() => script("return { listed: await tools.list_mcp_resources({}) };"),
				(value) => {
					if (!isRecord(value) || !isRecord(value.listed) || !isUnknownArray(value.listed.resources)) {
						return false;
					}
					return value.listed.resources.length === 3;
				},
			);

			assert.equal(resourceReadCount, 0, "list_mcp_resources must not download bytes");
			assert.ok(isRecord(listed) && isRecord(listed.listed) && isUnknownArray(listed.listed.resources));
			assert.deepEqual(
				listed.listed.resources.map((row) => {
					assert.ok(isRecord(row));
					return [row.server, row.uri];
				}),
				[
					["Media", "docs://report.pdf"],
					["Media", "docs://demo.mp4"],
					["Media", "docs://mislabeled.pdf"],
				],
			);

			const readResult = await script(`
			const pdf = await tools.read_mcp_resource({ server: "Media", uri: "docs://report.pdf" });
			const video = await tools.read_mcp_resource({ server: "Media", uri: "docs://demo.mp4" });
			const mislabeled = await tools.read_mcp_resource({ server: "Media", uri: "docs://mislabeled.pdf" });
			return { pdf, video, mislabeled };
		`);
			assert.ok(isRecord(readResult));
			assert.ok(isRecord(readResult.pdf) && isUnknownArray(readResult.pdf.contents));
			assert.ok(isRecord(readResult.video) && isUnknownArray(readResult.video.contents));
			assert.ok(isRecord(readResult.mislabeled) && isUnknownArray(readResult.mislabeled.contents));

			const pdfItem = readResult.pdf.contents.at(0);
			const videoItem = readResult.video.contents.at(0);
			const mislabeledItem = readResult.mislabeled.contents.at(0);
			assert.ok(isRecord(pdfItem) && isRecord(videoItem) && isRecord(mislabeledItem));
			assert.equal(pdfItem.type, "document");
			assert.equal(pdfItem.mimeType, "application/pdf");
			assert.equal(videoItem.type, "video");
			assert.equal(videoItem.mimeType, "video/mp4");
			assert.equal(mislabeledItem.type, "document");
			assert.equal(mislabeledItem.mimeType, "application/pdf");

			const serialized = JSON.stringify(readResult);
			assert.ok(!serialized.includes(PDF_B64), "script result contains no raw PDF base64");
			assert.ok(!serialized.includes(MP4_B64), "script result contains no raw MP4 base64");
			assert.ok(!serialized.includes("[Document unavailable]"), "no hardcoded Document unavailable placeholder");
		},
	);

	testCase(
		"persists save_mcp_output and embedded MCP tool media to Durable blobs without raw base64 in NestedCallDoc",
		async () => {
			assert.ok(h !== undefined, "test harness not initialized");
			holdStarted = Promise.withResolvers<undefined>();
			releaseHold = Promise.withResolvers<undefined>();

			const code = `
			const saved = await tools.save_mcp_output({ data: ${JSON.stringify(PDF_B64)}, filename: "generated.pdf" });
			const artifact = await tools.mcp__Media__artifact({});
			await tools.mcp__Media__hold({});
			return { saved, artifact };
		`;
			h.respond([
				fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("ok")]),
			]);
			const asked = h.ask("go", context);

			let checkedNested = 0;
			const refs = new Set<MediaBlobRef>();
			try {
				await Promise.race([
					holdStarted.promise,
					asked.then((settled) => {
						throw new Error(`script settled before hold (${settled.status})`);
					}),
				]);
				const harness = await h.harness(context);
				const inspection = await harness.durable.inspect(context);
				const toolTasks = inspection.tasks.filter((task) => task.record.kind === "pi.tool");
				for (const task of toolTasks) {
					for (const key of ["c1", "c2"]) {
						const doc = await harness.durable.snapshot(NestedCallDoc, task.record.id, key, context);
						if (doc?.result === undefined) {
							continue;
						}
						checkedNested++;
						const json = JSON.stringify(doc.result);
						assert.ok(!json.includes(PDF_B64), `NestedCallDoc ${key} must not contain raw PDF base64`);
						assert.ok(
							!json.includes(LARGE_PNG_B64),
							`NestedCallDoc ${key} must not contain raw large PNG base64`,
						);
						collectBlobRefs(doc.result.structuredOutput, refs);
					}
				}
				assert.equal(
					checkedNested,
					2,
					"expected both c1 (save_mcp_output) and c2 (artifact) in live NestedCallDoc",
				);
				assert.equal(refs.size, 2, "expected persisted PDF and oversized PNG blobRefs in NestedCallDoc");
				for (const ref of refs) {
					const verified = await harness.durable.media.verify(ref);
					assert.equal(verified.kind, "present", `blob ${ref} must exist in Durable media store`);
				}
			} finally {
				releaseHold.resolve(undefined);
			}

			assert.equal((await asked).status, "done");
			const last = h.results().findLast(({ tool }) => tool === "codemode");
			assert.ok(last !== undefined && !last.isError);
			const result: unknown = JSON.parse(last.text.slice(last.text.indexOf("{")));
			assert.ok(isRecord(result) && isRecord(result.saved));
			assert.equal(result.saved.type, "document");
			assert.equal(result.saved.mimeType, "application/pdf");
			assert.equal(result.saved.filename, "generated.pdf");
			assert.ok(!JSON.stringify(result).includes(PDF_B64));
			assert.ok(!JSON.stringify(result).includes(LARGE_PNG_B64));
		},
	);

	testCase("uses the registered server alias for tool calls, list_mcp_resources, and read_mcp_resource", async () => {
		assert.ok(t !== undefined && h !== undefined && mediaServerId !== undefined);
		const serverThing = mediaServerId;
		const workspace = h.workspace;
		await t.host.root(async (ctx) => {
			const server = await ctx.get(McpServerKind.contract, { workspace, thing: serverThing });
			const edit = withTicks(server, "edit");
			assert.ok(edit !== undefined);
			await edit.setAlias({ alias: "docs_alias" }, ctx);
		}, context);

		const result = await eventually(
			() =>
				script(`
					const linked = await tools.mcp__docs_alias__link({});
					const listed = await tools.list_mcp_resources({ server: "docs_alias" });
					const read = await tools.read_mcp_resource({ server: "docs_alias", uri: "docs://report.pdf" });
					return { linked, listed, read };
				`),
			(value) => isRecord(value) && !("error" in value),
		);
		assert.ok(isRecord(result) && isRecord(result.linked) && isRecord(result.listed) && isRecord(result.read));
		assert.equal(result.listed.server, "docs_alias");
		assert.equal(result.read.server, "docs_alias");
		assert.ok(isUnknownArray(result.read.contents));
		const pdf = result.read.contents.at(0);
		assert.ok(isRecord(pdf));
		assert.equal(pdf.type, "document");
		assert.equal(pdf.mimeType, "application/pdf");
	});
});
