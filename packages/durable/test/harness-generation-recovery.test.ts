import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type AssistantMessage, createModels, fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	DEFAULT_COMPACTION_POLICY,
	GenerationTask,
	type Harness,
	LiveDoc,
	type TaskId,
} from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOOK_MEDIA_INLINE_MAX_BYTES } from "../src/harness/request-media-budget.ts";
import { openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import {
	allEntries,
	type ChatSetup,
	chatSetup,
	ON_STORE_STORAGE,
	openChat,
	textOf,
	unanswered,
	waitFor,
} from "./chat-support.ts";
import { addHooks, addSection } from "./harness-support.ts";
import { context, onValue } from "./session-support.ts";
import { aborted, deferred, eventually } from "./task-support.ts";

const directories = new Set<string>();

afterEach(async () => {
	for (const directory of directories) await rm(directory, { recursive: true, force: true });
	directories.clear();
});

async function sqlitePath(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "pi-durable-generation-"));
	directories.add(directory);
	return join(directory, "session.sqlite");
}

async function open(path: string, setup: ChatSetup) {
	return openChat(await openNodeSqliteStorage(path), setup);
}

async function runTaskId(harness: Harness): Promise<TaskId> {
	const live = await harness.snapshot(LiveDoc, 1 as never, context);
	return live!.run!.taskId;
}

async function checkpoint(harness: Harness, id: TaskId) {
	const record = await harness.getTask(id, context);
	return record?.state.status === "terminal" ? undefined : record?.state.checkpoint;
}

describe("generation recovery", () => {
	it("keeps an in-place hook edit on the wire without changing the committed message", async () => {
		const setup = chatSetup();
		addHooks(setup.registry, GenerationTask, {
			beforeRequest: ({ messages }) => {
				const first = messages[0];
				if (first?.role === "user") first.content = "edited";
				return { messages };
			},
		});
		const observed: unknown[] = [];
		setup.faux.setResponses([
			(request) => {
				observed.push(request.messages[0]?.content);
				return fauxAssistantMessage("ok");
			},
		]);
		const { harness, root } = await open(await sqlitePath(), setup);
		try {
			harness.resume();
			const submission = await root.submit({ type: "input", content: "original" }, context);
			expect((await submission.wait(context)).status).toBe("done");
			expect(observed).toEqual(["edited"]);
			expect((await allEntries(root))[0]?.model?.[0]?.content).toBe("original");
		} finally {
			await harness.close(context);
		}
	});

	it("never replaces user text with a second copy of the image after adjacent audio omissions", async () => {
		const setup = chatSetup({ models: [{ id: "faux-1", input: ["text", "image"] }] });
		const audio = (sample: string) =>
			({ type: "audio", mimeType: "audio/wav", data: btoa(`RIFF1234WAVE${sample.repeat(40000)}`) }) as const;
		const image = {
			type: "image",
			mimeType: "image/png",
			data: btoa(`\x89PNG\r\n\x1a\n${"x".repeat(40000)}`),
		} as const;
		const describe = { type: "text", text: "Describe" } as const;
		const extra = { type: "text", text: "extra" } as const;
		addHooks(setup.registry, GenerationTask, {
			beforeRequest: ({ messages }) => {
				const first = messages[0];
				if (first?.role === "user" && typeof first.content !== "string") first.content.push(extra);
				return { messages };
			},
		});
		const sent: unknown[] = [];
		setup.faux.setResponses([
			(request, options) => {
				sent.push(request.messages[0]?.content, options?.canonicalContext?.messages[0]?.content);
				return fauxAssistantMessage("ok");
			},
		]);
		const { harness, root } = await open(await sqlitePath(), setup);
		try {
			harness.resume();
			const submission = await root.submit(
				{ type: "input", content: [audio("a"), audio("b"), image, describe] },
				context,
			);
			expect((await submission.wait(context)).status).toBe("done");
			expect(sent[0]).toMatchObject([
				{ type: "text", text: "(audio omitted: model does not support audio)" },
				image,
				describe,
				extra,
			]);
			const hiddenAudio = { type: "text", text: expect.stringMatching(/^\[Audio /) };
			expect(sent[1]).toMatchObject([
				hiddenAudio,
				hiddenAudio,
				{ type: "text", text: expect.stringMatching(/^\[Image /) },
				describe,
				extra,
			]);
		} finally {
			await harness.close(context);
		}
	});

	it.each([1, 2])("keeps %i omitted PDF identities in order when a hook prepends text", async (count) => {
		const setup = chatSetup({ models: [{ id: "faux-1", input: ["text"] }] });
		const documents = Array.from(
			{ length: count },
			(_, i) =>
				({
					type: "document",
					filename: `${i}.pdf`,
					mimeType: "application/pdf",
					data: btoa(`%PDF-1.7\n${i}`),
				}) as const,
		);
		const prefix = { type: "text", text: "prefix" } as const;
		const seen: unknown[] = [];
		addHooks(setup.registry, GenerationTask, {
			beforeRequest: ({ messages }) => {
				if (seen.length === 0) return { messages };
				if (seen.length === 4) return { messages: structuredClone(messages) };
				const first = messages[0];
				if (first?.role === "user" && typeof first.content !== "string") {
					if (seen.length === 1) first.content.unshift(prefix);
					else if (seen.length === 2) first.content = [...structuredClone(first.content), prefix];
					else first.content.reverse();
				}
				return { messages };
			},
		});
		setup.faux.setResponses(
			[0, 1, 2, 3, 4].map(() => (request, options) => {
				seen.push((options?.canonicalContext ?? request).messages[0]?.content);
				return fauxAssistantMessage("ok");
			}),
		);
		const { harness, root } = await open(await sqlitePath(), setup);
		try {
			harness.resume();
			for (const content of [documents, "next", "replace", "reverse", "clone"]) {
				const submission = await root.submit({ type: "input", content }, context);
				expect((await submission.wait(context)).status).toBe("done");
			}
			expect(seen[0]).toHaveLength(count);
			if (count === 2) expect((seen[0] as unknown[])[0]).not.toEqual((seen[0] as unknown[])[1]);
			expect(seen[1]).toEqual([prefix, ...(seen[0] as unknown[])]);
			// Fresh text objects in an edited message are literal text, even if they spell an omission.
			const text = { type: "text", text: "(document omitted: model does not support documents)" };
			expect(seen[2]).toEqual([...Array.from({ length: count }, () => text), prefix]);
			expect(seen[3]).toEqual((seen[0] as unknown[]).toReversed());
			expect(seen[4]).toEqual(Array.from({ length: count }, () => text));
		} finally {
			await harness.close(context);
		}
	});

	it("keeps canonical media when a hook deep-clones the request and appends text", async () => {
		const setup = chatSetup({
			api: "google-interactions",
			models: [{ id: "faux-1", input: ["text", "image", "audio", "video", "document"] }],
		});
		const original = [
			{ type: "image", mimeType: "image/png", data: btoa(`\x89PNG\r\n\x1a\n${"x".repeat(40000)}`) },
			{ type: "audio", mimeType: "audio/wav", data: btoa(`RIFF1234WAVE${"y".repeat(40000)}`) },
			{ type: "video", mimeType: "video/mp4", data: btoa("\0\0\0\x14ftypisom\0\0\0\0isom") },
			{
				type: "document",
				mimeType: "application/pdf",
				filename: "report.pdf",
				data: btoa(`%PDF-1.7\n${"z".repeat(40000)}`),
			},
		] as const;
		const prefixes: unknown[] = [];
		addHooks(setup.registry, GenerationTask, {
			beforeRequest: ({ messages }) =>
				prefixes.length === 0
					? undefined
					: {
							messages: structuredClone(messages).map((message, i) => {
								if (i !== 0 || message.role !== "user" || typeof message.content === "string") return message;
								return { ...message, content: [...message.content, { type: "text" as const, text: "extra" }] };
							}),
						},
		});
		setup.faux.setResponses(
			[0, 1].map(() => (_request, options) => {
				prefixes.push(options?.canonicalContext?.messages[0]?.content);
				return fauxAssistantMessage("ok");
			}),
		);
		const { harness, root } = await open(await sqlitePath(), setup);
		try {
			harness.resume();
			for (const content of [[...original], "next"]) {
				const submission = await root.submit({ type: "input", content }, context);
				expect((await submission.wait(context)).status).toBe("done");
			}
			expect(prefixes[0]).toMatchObject([
				{ type: "text", text: expect.stringMatching(/^\[Image /) },
				{ type: "text", text: expect.stringMatching(/^\[Audio /) },
				{ type: "text", text: expect.stringMatching(/^\[Video /) },
				{ type: "text", text: expect.stringMatching(/^\[Document /) },
			]);
			expect(prefixes[1]).toEqual([...(prefixes[0] as unknown[]), { type: "text", text: "extra" }]);
		} finally {
			await harness.close(context);
		}
	});

	it("never reads blobs over HOOK_MEDIA_INLINE_MAX_BYTES for beforeRequest hooks and restores canonical StoredMedia across deep clones", async () => {
		const setup = chatSetup({
			api: "google-interactions",
			models: [
				{
					id: "faux-1",
					input: ["text", "image", "video"],
					inputLimits: { maxRequestBytes: 500 },
				},
			],
		});
		const storage = await openNodeSqliteStorage(await sqlitePath());
		const over = HOOK_MEDIA_INLINE_MAX_BYTES + 1024;
		const videoBytes = new Uint8Array(over);
		videoBytes.set([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0, 0, 0, 0, 0x71, 0x74, 0x20, 0x20]);
		const png1 = new Uint8Array(over);
		png1.set([137, 80, 78, 71, 13, 10, 26, 10, 1]);
		const png2 = new Uint8Array(over);
		png2.set([137, 80, 78, 71, 13, 10, 26, 10, 2]);
		const storedVideo = await storage.media.put(videoBytes, { mimeType: "video/quicktime", filename: "clip.mov" });
		const storedPng1 = await storage.media.put(png1, { mimeType: "image/png" });
		const storedPng2 = await storage.media.put(png2, { mimeType: "image/png" });
		const mediaParts = [
			{
				type: "video" as const,
				filename: "clip.mov",
				mimeType: "video/quicktime",
				blobRef: storedVideo.ref,
				sha256: storedVideo.sha256,
				size: storedVideo.size,
			},
			{
				type: "image" as const,
				mimeType: "image/png",
				blobRef: storedPng1.ref,
				sha256: storedPng1.sha256,
				size: storedPng1.size,
			},
			{
				type: "image" as const,
				mimeType: "image/png",
				blobRef: storedPng2.ref,
				sha256: storedPng2.sha256,
				size: storedPng2.size,
			},
		];
		const readSpy = vi.spyOn(storage.media, "read");
		const hookSeen: unknown[] = [];
		const canonicalSeen: unknown[] = [];
		addHooks(setup.registry, GenerationTask, {
			beforeRequest: ({ messages }) => {
				hookSeen.push(messages[0]?.content);
				if (hookSeen.length === 1) return undefined;
				return {
					messages: structuredClone(messages).map((message, i) => {
						if (i !== 0 || message.role !== "user" || typeof message.content === "string") return message;
						return { ...message, content: [...message.content, { type: "text" as const, text: "cloned" }] };
					}),
				};
			},
		});
		setup.faux.setResponses(
			[0, 1].map(() => (_request, options) => {
				canonicalSeen.push(options?.canonicalContext?.messages[0]?.content);
				return fauxAssistantMessage("ok");
			}),
		);
		const { harness, root } = await openChat(storage, setup);
		try {
			harness.resume();
			for (const content of [mediaParts, "next"]) {
				const submission = await root.submit({ type: "input", content }, context);
				expect((await submission.wait(context)).status).toBe("done");
			}
			expect(readSpy).not.toHaveBeenCalled();
			const expectedProxy = [
				{
					type: "video",
					filename: "clip.mov",
					mimeType: "video/quicktime",
					source: { kind: "file", path: storedVideo.ref, size: storedVideo.size, mtimeMs: 0 },
				},
				{ type: "image", mimeType: "image/png", data: storedPng1.ref },
				{ type: "image", mimeType: "image/png", data: storedPng2.ref },
			];
			expect(hookSeen).toEqual([expectedProxy, expectedProxy]);
			expect(canonicalSeen[0]).toMatchObject([
				{ type: "text", text: expect.stringMatching(/^\[Video /) },
				{ type: "text", text: expect.stringMatching(/^\[Image /) },
				{ type: "text", text: expect.stringMatching(/^\[Image /) },
			]);
			const firstCanonical = canonicalSeen[0] as { type: string; text: string }[];
			expect(firstCanonical[1]!.text).not.toBe(firstCanonical[2]!.text);
			expect(canonicalSeen[1]).toEqual([...firstCanonical, { type: "text", text: "cloned" }]);
		} finally {
			await harness.close(context);
		}
	});

	it("preserves exact StoredMedia bindings for >1 MiB attachments across reorder, duplication, metadata edits, and fresh empty inserts", async () => {
		const setup = chatSetup({
			api: "google-interactions",
			models: [
				{
					id: "faux-1",
					input: ["text", "image", "video", "document"],
					inputLimits: { maxRequestBytes: 500 },
				},
			],
		});
		const storage = await openNodeSqliteStorage(await sqlitePath());
		const over = HOOK_MEDIA_INLINE_MAX_BYTES + 1024;
		const makeMp4 = (tag: number) => {
			const bytes = new Uint8Array(over);
			bytes.set([
				0,
				0,
				0,
				20,
				0x66,
				0x74,
				0x79,
				0x70,
				0x69,
				0x73,
				0x6f,
				0x6d,
				0,
				0,
				0,
				0,
				0x69,
				0x73,
				0x6f,
				0x6d,
				tag,
			]);
			return bytes;
		};
		const makePng = (tag: number) => {
			const bytes = new Uint8Array(over);
			bytes.set([137, 80, 78, 71, 13, 10, 26, 10, tag]);
			return bytes;
		};
		const vidA = await storage.media.put(makeMp4(1), { mimeType: "video/mp4", filename: "a.mp4" });
		const vidB = await storage.media.put(makeMp4(2), { mimeType: "video/mp4", filename: "b.mp4" });
		const pngA = await storage.media.put(makePng(1), { mimeType: "image/png" });
		const pngB = await storage.media.put(makePng(2), { mimeType: "image/png" });
		const initialParts = [
			{
				type: "video" as const,
				filename: "a.mp4",
				mimeType: "video/mp4",
				blobRef: vidA.ref,
				sha256: vidA.sha256,
				size: vidA.size,
			},
			{
				type: "video" as const,
				filename: "b.mp4",
				mimeType: "video/mp4",
				blobRef: vidB.ref,
				sha256: vidB.sha256,
				size: vidB.size,
			},
			{
				type: "image" as const,
				mimeType: "image/png",
				blobRef: pngA.ref,
				sha256: pngA.sha256,
				size: pngA.size,
			},
			{
				type: "image" as const,
				mimeType: "image/png",
				blobRef: pngB.ref,
				sha256: pngB.sha256,
				size: pngB.size,
			},
		];
		const readSpy = vi.spyOn(storage.media, "read");
		let turn = 0;
		const canonicalTurns: unknown[] = [];
		const sentTurns: unknown[] = [];
		addHooks(setup.registry, GenerationTask, {
			beforeRequest: ({ messages }) => {
				turn += 1;
				if (turn === 1) return undefined;
				const cloned = structuredClone(messages);
				const first = cloned[0];
				if (first?.role !== "user" || typeof first.content === "string") return { messages: cloned };
				if (turn === 2) {
					// Reorder both videos and both >1 MiB PNGs after structuredClone.
					first.content = [first.content[1]!, first.content[0]!, first.content[3]!, first.content[2]!];
				} else if (turn === 3) {
					// Duplicate both a >1 MiB video and a >1 MiB PNG after structuredClone.
					first.content = [
						first.content[0]!,
						structuredClone(first.content[0]!),
						first.content[2]!,
						structuredClone(first.content[2]!),
					];
				} else if (turn === 4) {
					// Mutate options on a >1 MiB video (must restore StoredMedia with edited metadata, never leak source.kind === "file").
					const video = first.content[0]!;
					if (video.type === "video") {
						first.content = [{ ...video, options: { fps: 2 } }];
					}
				} else if (turn === 5) {
					// Drop all deferred PNGs and insert a brand-new empty image part (must NOT steal dropped blobs).
					first.content = [{ type: "image", mimeType: "image/png", data: "" }];
				}
				return { messages: cloned };
			},
		});
		setup.faux.setResponses(
			[0, 1, 2, 3, 4].map(() => (request, options) => {
				sentTurns.push(request.messages[0]?.content);
				canonicalTurns.push(options?.canonicalContext?.messages[0]?.content);
				return fauxAssistantMessage("ok");
			}),
		);
		const { harness, root } = await openChat(storage, setup);
		try {
			harness.resume();
			for (const content of [initialParts, "t2", "t3", "t4", "t5"]) {
				const submission = await root.submit({ type: "input", content }, context);
				expect((await submission.wait(context)).status).toBe("done");
			}
			expect(readSpy).not.toHaveBeenCalled();

			const baseline = canonicalTurns[0] as { type: string; text: string }[];
			expect(baseline).toHaveLength(4);
			expect(baseline[0]!.text).not.toBe(baseline[1]!.text);
			expect(baseline[2]!.text).not.toBe(baseline[3]!.text);

			// Turn 2: reordered videos and PNGs kept their exact original blob identities.
			expect(canonicalTurns[1]).toEqual([baseline[1], baseline[0], baseline[3], baseline[2]]);

			// Turn 3: duplicated video and PNG both restored as canonical StoredMedia (zero data:"" or file-source leaks).
			expect(canonicalTurns[2]).toEqual([baseline[0], baseline[0], baseline[2], baseline[2]]);

			// Turn 4: metadata edit on >1 MiB video restored StoredMedia with edited options/filename and never leaked source.kind === "file".
			const editedCanonical = canonicalTurns[3] as { type: string; text: string }[];
			expect(editedCanonical).toHaveLength(1);
			expect(editedCanonical[0]!.text).toMatch(/^\[Video [0-9a-f]+\]$/);
			expect(editedCanonical[0]!.text).not.toBe(baseline[0]!.text);
			expect(JSON.stringify(sentTurns[3])).not.toContain(vidA.ref);

			// Turn 5: fresh empty image did not steal any dropped deferred PNG blob (no StoredMedia left, so canonicalContext is omitted and wire message carries literal empty image).
			expect(canonicalTurns[4]).toBeUndefined();
			expect(sentTurns[4]).toEqual([{ type: "image", mimeType: "image/png", data: "" }]);
		} finally {
			await harness.close(context);
		}
	});
	it("reapplies hooks and fitting from the committed cutoff after a restart, with original images for prefix hashing", async () => {
		const path = await sqlitePath();
		const setup = chatSetup({
			models: [{ id: "faux-1", input: ["text", "image"], inputLimits: { images: { maxPerRequest: 1 } } }],
		});
		const reached = deferred();
		const original = [
			{ type: "image", mimeType: "image/png", data: "AAAA" },
			{ type: "image", mimeType: "image/png", data: "BBBB" },
		] as const;
		const observed: unknown[] = [];
		addHooks(setup.registry, GenerationTask, {
			beforeRequest: ({ messages }) => {
				observed.push(messages[0]?.content);
				return { messages: [...messages, { role: "user", timestamp: 0, content: "hook" }] };
			},
		});
		const attempts: unknown[] = [];
		setup.faux.setResponses(
			[0, 1].map((index) => async (request, options) => {
				attempts.push([
					request.messages[0]?.content,
					options?.canonicalContext?.messages[0]?.content,
					(await options?.prepareFullContext?.())?.messages[0]?.content,
					request.messages.at(-1)?.content,
				]);
				if (index === 0) {
					reached.resolve();
					return aborted(options!.signal!);
				}
				return fauxAssistantMessage("recovered");
			}),
		);
		let opened = await open(path, setup);
		opened.harness.resume();
		const id = (await opened.root.submit({ type: "input", content: [...original] }, context)).id;
		await reached.promise;
		await opened.harness.close(context);
		opened = await open(path, setup);
		opened.harness.resume();
		expect((await (await opened.harness.submission(id, context))!.wait(context)).status).toBe("done");
		const fitted = [{ type: "text", text: "[Image omitted: exceeds model per-request image limit.]" }, original[1]];
		expect(observed).toEqual([original, original]);
		expect(attempts).toEqual([
			[fitted, original, fitted, "hook"],
			[fitted, original, fitted, "hook"],
		]);
		expect((await allEntries(opened.root))[0]?.model?.[0]?.content).toEqual(original);
		await opened.harness.close(context);
	});
	it("reruns preparation interrupted before its commit", async () => {
		const path = await sqlitePath();
		const setup = chatSetup();
		const reached = deferred();
		let block = true;
		addSection(setup.registry, "preamble", async (_input, ctx) => {
			if (block) {
				block = false;
				reached.resolve();
				await aborted(ctx.abortSignal!);
			}
			return "p";
		});
		setup.faux.setResponses([fauxAssistantMessage("answer")]);
		let opened = await open(path, setup);
		opened.harness.resume();
		const id = (await opened.root.submit({ type: "input", content: "hi" }, context)).id;
		await reached.promise;
		const taskId = await runTaskId(opened.harness);
		await opened.harness.close(context);

		opened = await open(path, setup);
		expect(await checkpoint(opened.harness, taskId)).toEqual({ phase: "prepare", attempt: 1 });
		opened.harness.resume();
		expect((await (await opened.harness.submission(id, context))!.wait(context)).status).toBe("done");
		expect((await allEntries(opened.root)).map((entry) => entry.kind)).toEqual([
			"pi.user",
			"pi.system",
			"pi.assistant",
		]);
		await opened.harness.close(context);
	});

	it("resends a request interrupted before any partial without repeating preparation", async () => {
		const path = await sqlitePath();
		const setup = chatSetup();
		addSection(setup.registry, "preamble", () => "p", { tag: false });
		const reached = deferred();
		const sent: string[][] = [];
		const timeouts: (number | undefined)[] = [];
		setup.faux.setResponses([
			async (_context, options) => {
				reached.resolve();
				return aborted(options!.signal!);
			},
			(request, options) => {
				sent.push(request.messages.map((message) => message.role));
				timeouts.push(options?.timeoutMs);
				return fauxAssistantMessage("answer");
			},
		]);
		let opened = await open(path, setup);
		setup.settings.stream = { timeoutMs: 1234 };
		opened.harness.resume();
		const id = (await opened.root.submit({ type: "input", content: "hi" }, context)).id;
		await reached.promise;
		const taskId = await runTaskId(opened.harness);
		await opened.harness.close(context);

		opened = await open(path, setup);
		expect(await checkpoint(opened.harness, taskId)).toMatchObject({
			phase: "request",
			attempt: 1,
			thinkingLevel: "off",
			streamOptions: { timeoutMs: 1234 },
		});
		// The resend uses the pinned request, not options changed after preparation.
		setup.settings.stream = { timeoutMs: 999 };
		expect(await opened.harness.snapshot(LiveDoc, opened.root.id, context)).toMatchObject({
			generation: { attempt: 1 },
		});
		opened.harness.resume();
		expect((await (await opened.harness.submission(id, context))!.wait(context)).status).toBe("done");
		expect(sent).toEqual([["system", "user"]]);
		expect(timeouts).toEqual([1234]);
		expect((await allEntries(opened.root)).map((entry) => entry.kind)).toEqual([
			"pi.user",
			"pi.system",
			"pi.assistant",
		]);
		await opened.harness.close(context);
	});

	it("converts a committed partial into an aborted entry and resends the same messages", async () => {
		const path = await sqlitePath();
		const slow = chatSetup({ tokensPerSecond: 20, tokenSize: { min: 1, max: 1 } });
		slow.faux.setResponses([fauxAssistantMessage("z".repeat(400))]);
		let opened = await open(path, slow);
		opened.harness.resume();
		const watch = (await opened.harness.watchDoc(LiveDoc, opened.root.id, context))!;
		let watched: string | undefined;
		watch.start(
			onValue(async ({ value }) => {
				watched = textOf(value.generation?.message as Message) ?? watched;
			}),
		);
		const id = (await opened.root.submit({ type: "input", content: "hi" }, context)).id;
		await waitFor(() => watched !== undefined);
		await opened.harness.close(context);

		const setup = chatSetup();
		const sent: string[][] = [];
		setup.faux.setResponses([
			(request) => {
				sent.push(request.messages.map((message) => message.role));
				return fauxAssistantMessage("answer");
			},
		]);
		opened = await open(path, setup);
		const stored = await opened.harness.snapshot(LiveDoc, opened.root.id, context);
		const partial = textOf(stored?.generation?.message as Message)!;
		// Everything observers saw before the crash is durable.
		expect(partial.startsWith(watched!)).toBe(true);
		opened.harness.resume();
		expect((await (await opened.harness.submission(id, context))!.wait(context)).status).toBe("done");
		expect(sent).toEqual([["user"]]);
		const entries = await allEntries(opened.root);
		expect(entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.assistant"]);
		const converted = entries[1]!.model![0] as AssistantMessage;
		expect(converted.stopReason).toBe("aborted");
		expect(textOf(converted)).toBe(partial);
		expect(await opened.harness.snapshot(LiveDoc, opened.root.id, context)).toEqual({});
		await opened.harness.close(context);
	});

	it.skipIf(ON_STORE_STORAGE)("resumes a retry backoff after reopen", async () => {
		const path = await sqlitePath();
		const setup = chatSetup();
		let now = 1_000;
		setup.now = () => now;
		setup.faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Service Unavailable" }),
			fauxAssistantMessage("recovered"),
		]);
		let opened = await open(path, setup);
		opened.harness.resume();
		setup.settings.retry = { enabled: true, maxRetries: 2, baseDelayMs: 60_000 };
		const id = (await opened.root.submit({ type: "input", content: "hi" }, context)).id;
		await waitFor(async () => {
			const live = await opened.harness.snapshot(LiveDoc, opened.root.id, context);
			return live?.generation?.retry !== undefined;
		});
		const taskId = await runTaskId(opened.harness);
		await opened.harness.close(context);

		opened = await open(path, setup);
		expect((await opened.harness.getTask(taskId, context))?.state).toEqual({
			status: "sleeping",
			checkpoint: { phase: "retry", attempt: 1, until: 61_000 },
			until: 61_000,
		});
		await eventually(() => !opened.harness.wake().active);
		expect(opened.harness.wake()).toEqual({ active: false, at: 61_000 });
		// An early wake retries nothing.
		opened.harness.resume();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(setup.faux.state.callCount).toBe(1);
		expect(await opened.harness.snapshot(LiveDoc, opened.root.id, context)).toEqual({
			run: { taskId, inputs: [id], turns: 0, first: expect.any(Number), policy: DEFAULT_COMPACTION_POLICY },
			generation: { attempt: 1, retry: { from: 1_000, at: 61_000, error: "503 Service Unavailable" } },
		});
		now = 61_000;
		opened.harness.resume();
		expect((await (await opened.harness.submission(id, context))!.wait(context)).status).toBe("done");
		expect((await allEntries(opened.root)).map((entry) => entry.kind)).toEqual([
			"pi.user",
			"pi.assistant",
			"pi.assistant",
		]);
		await opened.harness.close(context);
	});

	it.skipIf(ON_STORE_STORAGE)("sleeps again for a retry stored as a running phase by an earlier version", async () => {
		const path = await sqlitePath();
		const setup = chatSetup();
		let now = 1_000;
		setup.now = () => now;
		setup.faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Service Unavailable" }),
			fauxAssistantMessage("recovered"),
		]);
		let opened = await open(path, setup);
		opened.harness.resume();
		setup.settings.retry = { enabled: true, maxRetries: 2, baseDelayMs: 60_000 };
		const id = (await opened.root.submit({ type: "input", content: "hi" }, context)).id;
		await waitFor(
			async () =>
				(await opened.harness.getTask(await runTaskId(opened.harness), context))?.state.status === "sleeping",
		);
		const taskId = await runTaskId(opened.harness);
		await opened.harness.close(context);
		// Earlier versions slept inside a running `retry` phase.
		const database = new DatabaseSync(path);
		database
			.prepare(
				"UPDATE tasks SET status = 'running', record = json_set(json_remove(record, '$.state.until'), '$.state.status', 'running') WHERE id = ?",
			)
			.run(taskId);
		database.close();

		opened = await open(path, setup);
		opened.harness.resume();
		await waitFor(async () => (await opened.harness.getTask(taskId, context))?.state.status === "sleeping");
		expect((await opened.harness.getTask(taskId, context))?.state).toMatchObject({
			status: "sleeping",
			until: 61_000,
		});
		expect(setup.faux.state.callCount).toBe(1);
		now = 61_000;
		opened.harness.resume();
		expect((await (await opened.harness.submission(id, context))!.wait(context)).status).toBe("done");
		expect(setup.faux.state.callCount).toBe(2);
		await opened.harness.close(context);
	});

	it("resumes polling a deferred response after reopen", async () => {
		const path = await sqlitePath();
		const setup = chatSetup({ deferred: { pollAfterMs: 60_000 } });
		let now = 1_000;
		setup.now = () => now;
		setup.faux.setResponses([fauxAssistantMessage("deferred answer")]);
		let opened = await open(path, setup);
		opened.harness.resume();
		setup.settings.stream = { deferred: true };
		const id = (await opened.root.submit({ type: "input", content: "hi" }, context)).id;
		await waitFor(async () => {
			const live = await opened.harness.snapshot(LiveDoc, opened.root.id, context);
			return live?.generation?.deferred !== undefined;
		});
		const taskId = await runTaskId(opened.harness);
		await opened.harness.close(context);

		opened = await open(path, setup);
		expect(await checkpoint(opened.harness, taskId)).toMatchObject({ phase: "poll", attempt: 1, pollAt: 61_000 });
		expect((await opened.harness.getTask(taskId, context))?.state).toMatchObject({
			status: "sleeping",
			until: 61_000,
		});
		await eventually(() => !opened.harness.wake().active);
		expect(opened.harness.wake()).toEqual({ active: false, at: 61_000 });
		now = 61_000;
		opened.harness.resume();
		const settled = await (await opened.harness.submission(id, context))!.wait(context);
		if (settled.status !== "done" || settled.type !== "input") throw new Error(`Unexpected ${settled.status}`);
		const answer = await opened.root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
		expect(textOf(answer?.model?.[0])).toBe("deferred answer");
		expect(setup.faux.state.deferredFetchCount).toBe(1);
		await opened.harness.close(context);
	});

	it.skipIf(ON_STORE_STORAGE)("polls a checkpoint stored without a thinking level and records none", async () => {
		const path = await sqlitePath();
		const setup = chatSetup({ deferred: { pollAfterMs: 60_000 } });
		let now = 1_000;
		setup.now = () => now;
		setup.faux.setResponses([fauxAssistantMessage("deferred answer")]);
		let opened = await open(path, setup);
		await opened.root.configure({ thinkingLevel: "high" }, context);
		opened.harness.resume();
		setup.settings.stream = { deferred: true };
		const id = (await opened.root.submit({ type: "input", content: "hi" }, context)).id;
		await waitFor(async () => {
			const live = await opened.harness.snapshot(LiveDoc, opened.root.id, context);
			return live?.generation?.deferred !== undefined;
		});
		const taskId = await runTaskId(opened.harness);
		expect(await checkpoint(opened.harness, taskId)).toMatchObject({ phase: "poll", thinkingLevel: "high" });
		await opened.harness.close(context);
		// Earlier versions stored poll checkpoints without the field.
		const database = new DatabaseSync(path);
		database
			.prepare("UPDATE tasks SET record = json_remove(record, '$.state.checkpoint.thinkingLevel') WHERE id = ?")
			.run(taskId);
		database.close();

		opened = await open(path, setup);
		expect(await checkpoint(opened.harness, taskId)).not.toHaveProperty("thinkingLevel");
		now = 61_000;
		opened.harness.resume();
		const settled = await (await opened.harness.submission(id, context))!.wait(context);
		if (settled.status !== "done" || settled.type !== "input") throw new Error(`Unexpected ${settled.status}`);
		const answer = (await opened.root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context))?.model?.[0];
		expect(textOf(answer)).toBe("deferred answer");
		expect(answer).not.toHaveProperty("thinkingLevel");
		await opened.harness.close(context);
	});

	it("fails no_model when the pinned model is gone after reopen, in request and in poll", async () => {
		const path = await sqlitePath();
		const setup = chatSetup({ deferred: { pollAfterMs: 60_000 } });
		let now = 1_000;
		setup.now = () => now;
		const busy = unanswered();
		setup.faux.setResponses([busy.step, fauxAssistantMessage("deferred")]);
		let opened = await open(path, setup);
		opened.harness.resume();
		const requesting = (await opened.root.submit({ type: "input", content: "one" }, context)).id;
		await busy.reached;
		await opened.harness.close(context);

		// Reopened without the faux provider: the request's pinned model is unknown.
		const empty: ChatSetup = { ...setup, models: createModels() };
		opened = await open(path, empty);
		opened.harness.resume();
		expect(await (await opened.harness.submission(requesting, context))!.wait(context)).toMatchObject({
			status: "unanswered",
			reason: "no_model",
		});
		await opened.harness.close(context);

		opened = await open(path, setup);
		setup.settings.stream = { deferred: true };
		opened.harness.resume();
		const polling = (await opened.root.submit({ type: "input", content: "two" }, context)).id;
		await waitFor(async () => {
			const live = await opened.harness.snapshot(LiveDoc, opened.root.id, context);
			return live?.generation?.deferred !== undefined;
		});
		await opened.harness.close(context);

		// The poll sleeps until it is due; then the model is resolved.
		now = 61_000;
		opened = await open(path, empty);
		opened.harness.resume();
		expect(await (await opened.harness.submission(polling, context))!.wait(context)).toMatchObject({
			status: "unanswered",
			reason: "no_model",
		});
		await opened.harness.close(context);
	});

	it("runs a print-style turn and reads the durable answer after reopen", async () => {
		const path = await sqlitePath();
		const setup = chatSetup();
		addSection(setup.registry, "preamble", () => "You are terse.", { tag: false });
		setup.faux.setResponses([fauxAssistantMessage("42")]);
		let opened = await open(path, setup);
		opened.harness.resume();
		const submission = await opened.root.submit({ type: "input", content: "answer?" }, context);
		const settled = await submission.wait(context);
		if (settled.status !== "done" || settled.type !== "input") throw new Error(`Unexpected ${settled.status}`);
		const answer = await opened.root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
		expect(textOf(answer?.model?.[0])).toBe("42");
		await opened.harness.close(context);

		opened = await open(path, setup);
		expect(await (await opened.harness.submission(submission.id, context))!.status(context)).toEqual(settled);
		expect(await opened.root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context)).toEqual(answer);
		await opened.harness.close(context);
	});
});
