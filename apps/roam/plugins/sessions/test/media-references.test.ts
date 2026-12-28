// All supported modalities use public, positional references, including in the queue.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import type { MediaRef } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
	type EntryRecord,
	fauxAssistantMessage,
	fauxToolCall,
	MemoryStorage,
	type PersistedContent,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-roam/v1/worker";
import { entryContent, mediaBytes, mediaInfo, mediaPart, shownEntry, viewMapper } from "../media-references.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAAD";

await describe("media projections", async () => {
	const { media } = new MemoryStorage();
	const bytes = Uint8Array.from({ length: 210_000 }, (_, index) => index % 251);
	// ISO-BMFF file-type box: major brand isom, minor version 512, compatible with isom and mp42.
	bytes.set(new TextEncoder().encode("\0\0\0\u0018ftypisom\0\0\u0002\0isommp42"));
	const { size, sha256: id, ref: blobRef } = await media.put(bytes, { mimeType: "video/mp4" });
	const stored = { size, sha256: id, blobRef };
	const pdf = await media.put(new TextEncoder().encode("%PDF-1.7\n%%EOF\n"), { mimeType: "application/pdf" });
	await it("omits read storage arguments and exact tool placeholders without changing user text", () => {
		const placeholder = `[Video unavailable: corrupt blob ${blobRef}]`;
		const read = fauxToolCall("read", { blobRef, offset: 2 });
		const assistant = fauxAssistantMessage([read], { stopReason: "toolUse" });
		const result = {
			role: "toolResult" as const,
			toolCallId: read.id,
			toolName: "codemode",
			isError: false,
			timestamp: 2,
			content: [
				{ type: "text" as const, text: placeholder },
				{ type: "text" as const, text: `quoted: ${placeholder}` },
			],
		};
		const user = { role: "user" as const, content: [{ type: "text" as const, text: placeholder }], timestamp: 1 };
		const conversationId = ROOT_CONVERSATION_ID;
		const view = viewMapper()({
			conversation: { id: conversationId },
			entries: [
				{ id: ids.entry(1), conversationId, kind: "pi.user", model: [user] },
				{ id: ids.entry(2), conversationId, kind: "pi.assistant", model: [assistant] },
				{ id: ids.entry(3), conversationId, kind: "pi.tool-result", model: [result] },
			],
			docs: { "pi.live": { nestedTools: [{ name: "read", arguments: { blobRef, offset: 2 } }] } },
		});
		assert.deepStrictEqual(view.entries, [
			{ id: ids.entry(1), conversationId, kind: "pi.user", model: [user] },
			{
				id: ids.entry(2),
				conversationId,
				kind: "pi.assistant",
				model: [{ ...assistant, content: [{ ...read, arguments: { offset: 2 } }] }],
			},
			{
				id: ids.entry(3),
				conversationId,
				kind: "pi.tool-result",
				model: [
					{ ...result, content: [{ type: "text", text: "[Video unavailable: corrupt data]" }, result.content[1]] },
				],
			},
		]);
		assert.deepEqual(view.docs, { "pi.live": { nestedTools: [{ name: "read", arguments: { offset: 2 } }] } });
		assert.equal(read.arguments.blobRef, blobRef);
	});
	const parts = [
		{ type: "image", data: PNG, mimeType: "image/png" },
		{ type: "audio", data: "c291bmQ=", mimeType: "audio/wav", filename: "sound.wav", durationSec: 5 },
		{
			type: "video",
			mimeType: "video/mp4",
			...stored,
			filename: "clip.mp4",
			durationSec: 8,
			options: { layers: ["frames"] },
		},
		{
			type: "document",
			mimeType: "application/pdf",
			blobRef: pdf.ref,
			sha256: pdf.sha256,
			size: pdf.size,
			filename: "plan.pdf",
			pageCount: 3,
		},
	] satisfies [PersistedContent, PersistedContent, PersistedContent, PersistedContent];
	const hints = [
		{ type: "image", mimeType: "image/png", size: 24, width: 2, height: 3 },
		{ type: "audio", mimeType: "audio/wav", size: 5, filename: "sound.wav", durationSec: 5 },
		{
			type: "video",
			mimeType: "video/mp4",
			size: 210_000,
			filename: "clip.mp4",
			durationSec: 8,
			options: { layers: ["frames"] },
		},
		{ type: "document", mimeType: "application/pdf", size: pdf.size, filename: "plan.pdf", pageCount: 3 },
	];

	await it("projects every part by position in entries, queued messages, and emptied mention expansions", async () => {
		const data = {
			author: { kind: "person", person: "p1", name: "Ann" },
			mentions: [
				{
					type: "test.note",
					subject: { id: "file" },
					label: "File",
					at: 0,
					end: 5,
					blocks: parts.length,
					outcome: "expanded",
				},
			],
		};
		const content = [...parts, ...parts];
		const entry = { kind: INPUT_ENTRY, data };
		const queued = { id: 5, mode: "steer", content, entry };
		const input: EntryRecord = {
			...entry,
			id: ids.entry(3),
			conversationId: ROOT_CONVERSATION_ID,
			model: [{ role: "user", content, timestamp: 5 }],
		};
		const map = viewMapper();
		const view = {
			conversation: { id: ROOT_CONVERSATION_ID },
			entries: [input],
			docs: {
				"pi.inbox": { items: [queued, { id: 9, mode: "write", entry: { kind: "private", model: [{ content }] } }] },
			},
		};
		const mapped = map(view);
		const next = map({ ...view, docs: { ...view.docs, "pi.live": {} } });
		assert.equal(next.entries, mapped.entries, "a live update reuses the whole window");
		assert.equal(
			map({ ...view, entries: [...view.entries] }).entries[0],
			mapped.entries[0],
			"unchanged entries retain identity",
		);
		const emptied = hints.map((held) => ({ type: "text", text: "", emptied: held }));
		const placed = [
			...hints.map((hint, part) =>
				Object.assign({}, hint, { ref: { kind: "entry" as const, entry: ids.entry(3), message: 0, part } }),
			),
			...emptied,
		];
		const pending = [
			...hints.map((hint, part) =>
				Object.assign(
					{},
					hint,
					{ ref: { kind: "queued", item: 5, part } },
					part < 2 ? {} : { sharedWith: { kind: "entry", entry: 3, message: 0, part } },
				),
			),
			...emptied,
		];
		assert.equal(mapped.entries.length, 1);
		const [first] = mapped.entries;
		assert.deepStrictEqual(first, { ...input, model: [{ role: "user", content: placed, timestamp: 5 }] });
		assert.deepEqual(mapped.docs, {
			"pi.inbox": {
				items: [
					{ ...queued, content: pending },
					{ id: 9, mode: "write" },
				],
			},
		});
		for (const raw of [PNG, "c291bmQ=", "blobRef", id, pdf.sha256]) {
			assert.ok(!JSON.stringify(mapped).includes(raw));
		}
		assert.equal(parts[2].blobRef, stored.blobRef);
		const video = first.model[0].content[2];
		assert.ok("ref" in video);
		const { ref } = video;
		const original = view.entries.find((record) => record.id === ref.entry);
		const part = mediaPart(entryContent(original, ref), ref.part);
		const info = await mediaInfo(part, media);
		assert.equal(info.state, "present");
		assert.equal(info.filename, "clip.mp4");
		assert.equal((await mediaInfo(parts[1], media)).filename, "sound.wav");
		const result = await mediaBytes(part, { offset: 0, length: size }, media);
		assert.equal(result.state, "present");
		assert.deepEqual(result.bytes, bytes);
	});
	await it("uses only the picture occurrence's filename for verification and streaming", async () => {
		const mimeType = "image/png";
		const storedImage = await media.put(Buffer.from(PNG, "base64"), { mimeType, filename: "first.png" });
		const image = {
			type: "image",
			mimeType,
			blobRef: storedImage.ref,
			sha256: storedImage.sha256,
			size: storedImage.size,
		} as const;
		for (const purpose of ["open", "seek"] as const) {
			assert.equal((await mediaInfo(image, media, purpose)).filename, undefined);
			const named = { ...image, filename: "second.png" };
			assert.equal((await mediaInfo(named, media, purpose)).filename, "second.png");
		}
	});
	await it("gives identical pictures with different filenames separate references", async () => {
		const storedImage = await media.put(Buffer.from(PNG, "base64"), { mimeType: "image/png" });
		const picture = {
			type: "image" as const,
			mimeType: "image/png",
			blobRef: storedImage.ref,
			sha256: storedImage.sha256,
			size: storedImage.size,
			width: 2,
			height: 3,
		};
		const entry = {
			id: ids.entry(4),
			conversationId: ROOT_CONVERSATION_ID,
			kind: "pi.user",
			model: [
				{
					role: "user" as const,
					content: [
						{ ...picture, filename: "first.png" },
						{ ...picture, filename: "second.png" },
					],
					timestamp: 1,
				},
			],
		} satisfies EntryRecord;
		const projected = { type: "image", mimeType: "image/png", size: storedImage.size, width: 2, height: 3 };
		const ref = (part: number): MediaRef => ({ kind: "entry", entry: entry.id, message: 0, part });
		assert.deepStrictEqual(shownEntry(entry, new Map<string, MediaRef>()), {
			...entry,
			model: [
				{
					role: "user",
					timestamp: 1,
					content: [
						{ ...projected, filename: "first.png", ref: ref(0) },
						{ ...projected, filename: "second.png", ref: ref(1) },
					],
				},
			],
		});
	});
	await it("shares stored bytes but never guesses between identical placements", () => {
		const conversation = { id: ROOT_CONVERSATION_ID };
		const content = [parts[2]];
		const entry: EntryRecord = {
			id: ids.entry(1),
			conversationId: conversation.id,
			kind: "pi.user",
			model: [{ role: "user", content, timestamp: 1 }],
		};
		for (const idsOfItems of [[7], [7, 8]]) {
			const map = viewMapper();
			const items = idsOfItems.map((item) => ({ id: item, mode: "followUp", content }));
			map({ conversation, entries: [], docs: { "pi.inbox": { items } } });
			const { entries } = map({ conversation, entries: [entry], docs: { "pi.inbox": { items: [] } } });
			const projected = {
				...hints[2],
				ref: { kind: "entry", entry: 1, message: 0, part: 0 },
				sharedWith: { kind: "queued", item: 7, part: 0 },
				...(items.length === 1 ? { queuedAs: 7 } : {}),
			};
			assert.deepEqual(entries, [{ ...entry, model: [{ role: "user", content: [projected], timestamp: 1 }] }]);
		}
	});
});
