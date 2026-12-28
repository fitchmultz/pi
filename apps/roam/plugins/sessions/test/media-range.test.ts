// The part reader behind AgentConversation. Admission and the wire limits are exercised in agent-conversation.test.ts.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
	type MediaBlobStore,
	MemoryStorage,
	ROOT_CONVERSATION_ID,
	type StoredMedia,
} from "@earendil-works/pi-roam/v1/worker";
import { MEDIA_CHUNK_BYTES } from "../contract.ts";
import { entryContent, mediaBytes, mediaInfo, mediaPart } from "../media-references.ts";

await describe("attachment ranges", async () => {
	await it("counts and decodes wrapped legacy base64 in byte offsets, including an unaligned final range", async () => {
		const bytes = Uint8Array.from({ length: 101 }, (_, index) => index);
		const data = Buffer.from(bytes).toString("base64").replace(/.{7}/g, "$& \r\n\t\f");
		const part = { type: "image", mimeType: "image/png", data } as const;
		const { media } = new MemoryStorage();
		assert.equal((await mediaInfo(part, media)).size, bytes.length);
		const first = await mediaBytes(part, { offset: 0, length: 17 }, media);
		assert.equal(first.state, "present");
		assert.deepEqual(first.bytes, bytes.slice(0, 17));
		assert.equal(first.eof, false);
		const ref = { kind: "queued", item: 5, part: 1 } as const;
		const placed = entryContent(
			{
				id: ids.entry(9),
				conversationId: ROOT_CONVERSATION_ID,
				kind: "pi.user",
				model: [{ role: "user", timestamp: 1, content: [{ type: "text", text: "photo" }, part] }],
			},
			ref,
		);
		const last = await mediaBytes(
			mediaPart(placed, ref.part),
			{ offset: first.next, length: MEDIA_CHUNK_BYTES },
			media,
		);
		assert.deepEqual(last, {
			state: "present",
			bytes: bytes.slice(17),
			offset: 17,
			next: 101,
			total: 101,
			eof: true,
		});
	});

	await it("verifies a stored PDF once and reads only the requested ranges through EOF", async () => {
		const bytes = new Uint8Array(MEDIA_CHUNK_BYTES + 37);
		bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
		bytes.fill(19, MEDIA_CHUNK_BYTES);
		const { media } = new MemoryStorage();
		const mimeType = "application/pdf";
		const { ref, sha256, size } = await media.put(bytes, { mimeType });
		const part: StoredMedia = {
			type: "document",
			mimeType,
			filename: "plan.pdf",
			blobRef: ref,
			sha256,
			size,
			pageCount: 2,
		};
		const reads: unknown[] = [];
		const checks: string[] = [];
		const reader: Pick<MediaBlobStore, "read" | "verify" | "stat"> = {
			verify: (id) => {
				checks.push("verify");
				return media.verify(id);
			},
			stat: (id) => {
				checks.push("stat");
				return media.stat(id);
			},
			read: (id, range) => {
				reads.push(range);
				return media.read(id, range);
			},
		};
		const opened = await mediaInfo(part, reader);
		assert.deepEqual(opened, {
			kind: "document",
			mimeType,
			filename: "plan.pdf",
			pageCount: 2,
			size,
			state: "present",
		});
		assert.deepEqual(await mediaInfo(part, reader, "seek"), opened);
		assert.deepEqual(await mediaInfo(part, reader, "seek"), opened);
		assert.deepEqual(checks, ["verify", "stat", "stat"]);
		const range = { offset: MEDIA_CHUNK_BYTES, length: MEDIA_CHUNK_BYTES };
		const last = await mediaBytes(part, range, reader);
		assert.deepEqual(reads, [range]);
		assert.deepEqual(last, {
			state: "present",
			bytes: bytes.slice(range.offset),
			offset: range.offset,
			total: size,
			eof: true,
			next: size,
		});
		assert.deepEqual(await mediaBytes(part, { offset: size, length: 10 }, reader), {
			state: "present",
			bytes: new Uint8Array(),
			offset: size,
			total: size,
			eof: true,
			next: size,
		});
	});

	await it("reports the modality and reason without exposing a storage address", async () => {
		const sha256 = "f".repeat(64);
		const part: StoredMedia = { type: "audio", mimeType: "audio/wav", blobRef: `sha256-${sha256}`, size: 45, sha256 };
		for (const state of ["missing", "corrupt"] as const) {
			const reader: Pick<MediaBlobStore, "read" | "verify" | "stat"> = {
				verify: async () => ({ kind: state }),
				stat: async () =>
					state === "missing"
						? undefined
						: { ref: part.blobRef, mimeType: part.mimeType, size: 1, sha256, createdAt: 1 },
				read: async () => (state === "missing" ? undefined : new Uint8Array(1)),
			};
			const placeholder: string = `[Audio unavailable: ${state} data]`;
			const info = await mediaInfo(part, reader);
			assert.deepEqual(await mediaInfo(part, reader, "seek"), info);
			assert.equal(info.state, state);
			assert.equal(info.placeholder, placeholder);
			assert.ok(!JSON.stringify(info).includes(part.blobRef));
			assert.deepEqual(await mediaBytes(part, { offset: 0, length: 45 }, reader), { state, placeholder });
		}
	});
});
