// Live steering through the same event stream and request queue a WebSocket provider uses.
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	type SimpleStreamOptions,
	type UserMessage,
} from "@earendil-works/pi-ai";
import {
	type CommitPublication,
	GenerationTask,
	InboxDoc,
	LiveDoc,
	type QueueMode,
	type StorageWrite,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { applyBoundary, prepareBoundary } from "../src/harness/inbox.ts";
import { isStoredMedia } from "../src/media/content.ts";
import { SessionImpl } from "../src/session/session.ts";
import { allEntries, chatSetup, openChat, textOf, unanswered, waitFor } from "./chat-support.ts";
import { addHooks } from "./harness-support.ts";
import { ControlledStorage, context, flush } from "./session-support.ts";

type Steering = NonNullable<SimpleStreamOptions["steering"]>;
type Send = Parameters<Steering["offer"]>[0];

function required<T>(value: T | undefined): T {
	if (value === undefined) {
		throw new Error("Missing expected steering state");
	}
	return value;
}

class EntryCapacityStorage extends ControlledStorage {
	rejected = new Set(["app.oversized"]);
	async checkAdmission(writes: readonly StorageWrite[]): Promise<boolean> {
		return !writes.some((write) => write.type === "entry" && this.rejected.has(write.value.kind));
	}
}

async function openStream(
	steeringMode: QueueMode = "one-at-a-time",
	storage = new ControlledStorage(),
	setup = chatSetup(),
) {
	setup.settings.steeringMode = steeringMode;
	setup.settings.progress = { partialIntervalMs: 1 };
	const events = createAssistantMessageEventStream();
	const started = Promise.withResolvers<SimpleStreamOptions | undefined>();
	vi.spyOn(setup.models, "streamSimple").mockImplementationOnce((_model, _request, options) => {
		started.resolve(options);
		options?.signal?.addEventListener(
			"abort",
			() => events.end(fauxAssistantMessage([], { stopReason: "aborted" })),
			{ once: true },
		);
		return events;
	});
	const { harness, root } = await openChat(storage, setup);
	const original = await root.submit({ type: "input", content: "original" }, context);
	const options = await Promise.race([
		started.promise,
		original.wait(context).then((result): never => {
			throw new Error(`Generation ended before opening a stream: ${result.status}`, {
				cause: setup.reports[0] ?? result.detail,
			});
		}),
	]);
	if (options?.steering === undefined) {
		await harness.close(context);
		throw new Error("Generation did not pass the live steering queue to the provider");
	}
	const live = async () => required(await harness.snapshot(LiveDoc, root.id, context));
	const inbox = async () => required(await harness.snapshot(InboxDoc, root.id, context)).items;
	const steer = (content: string) => root.submit({ type: "input", content, whenBusy: "steer" }, context);
	return {
		harness,
		root,
		events,
		steering: options.steering,
		signal: required(options.signal),
		original,
		live,
		inbox,
		steer,
		setup,
		storage,
	};
}

async function offer(steering: Steering) {
	let sent: { input: UserMessage[]; restore: () => void } | undefined;
	await steering.offer((input, restore) => {
		sent = { input, restore };
		return true;
	});
	return required(sent);
}

describe("live steering", () => {
	it.each([
		{ type: "audio", mimeType: "audio/flac", header: "fLaC" },
		{ type: "video", mimeType: "video/mp4", header: "\0\0\0\x14ftypisom\0\0\0\0isom" },
	] as const)("leaves $type queued without reading any blob in the live batch", async ({ type, mimeType, header }) => {
		const { harness, root, steering, storage, inbox } = await openStream("all");
		try {
			const document = {
				type: "document",
				filename: "note.pdf",
				mimeType: "application/pdf",
				data: btoa("%PDF-1.7"),
			} as const;
			const media = { type, mimeType, data: btoa(header + "x".repeat(40_000)) };
			await root.submit({ type: "input", whenBusy: "steer", content: [document, media] }, context);
			const read = vi.spyOn(storage.media, "read");
			const send = vi.fn<Send>(() => false);
			await steering.offer(send);
			expect(read).not.toHaveBeenCalled();
			expect(send).not.toHaveBeenCalled();
			expect((await inbox()).map((item) => item.mode)).toEqual(["steer"]);
			expect(steering.signal.aborted).toBe(false);
		} finally {
			await harness.close(context);
		}
	});

	it("offers attachment bytes without claiming a speculative entry or persisting the wire copy", async () => {
		const storage = new EntryCapacityStorage();
		const setup = chatSetup({ models: [{ id: "faux-1", input: ["text", "document"] }] });
		const { harness, root, events, steering, inbox } = await openStream("all", storage, setup);
		const document = {
			type: "document",
			mimeType: "application/pdf",
			filename: "note.pdf",
			data: btoa("%PDF-1.7\n%%EOF"),
		} as const;
		const submission = await root.submit({ type: "input", whenBusy: "steer", content: [document] }, context);
		const [item] = await inbox();
		if (item.mode !== "steer" || typeof item.content === "string") {
			throw new Error("Expected queued media");
		}
		const [stored] = item.content;
		if (stored.type !== "document" || !isStoredMedia(stored)) {
			throw new Error("Expected stored document");
		}
		const { input } = await offer(steering);
		expect(input[0]?.content).toEqual([document]);
		expect(await storage.media.refCount(stored.blobRef)).toBe(1);
		expect(await inbox()).toMatchObject([{ content: [stored] }]);
		events.push({
			type: "steered",
			message: fauxAssistantMessage("before"),
			input: structuredClone(input),
			partial: fauxAssistantMessage([]),
		});
		events.end(fauxAssistantMessage("answer"));
		expect(await submission.wait(context)).toMatchObject({ status: "done" });
		expect((await allEntries(root))[2]?.model?.[0]?.content).toEqual([stored]);
		expect(await storage.media.refCount(stored.blobRef)).toBe(1);
		await harness.close(context);
	});

	it.each(["unsupported", "oversized"])(
		"leaves %s stored media queued without repeatedly offering it",
		async (reason) => {
			const setup = chatSetup({
				models: [
					{
						id: "faux-1",
						input: reason === "unsupported" ? ["text"] : ["text", "document"],
						inputLimits: { maxRequestBytes: 500 },
					},
				],
			});
			const { harness, root, steering, inbox, steer } = await openStream(
				"one-at-a-time",
				new ControlledStorage(),
				setup,
			);
			try {
				const document = {
					type: "document",
					filename: "large.pdf",
					mimeType: "application/pdf",
					data: btoa(`%PDF-1.7\n${"x".repeat(1000)}`),
				} as const;
				const submission = await root.submit({ type: "input", content: [document], whenBusy: "steer" }, context);
				const send = vi.fn<Send>(() => false);
				await steering.offer(send);
				expect(send).not.toHaveBeenCalled();
				expect(await inbox()).toMatchObject([{ id: submission.id }]);
				expect(steering.signal.aborted).toBe(false);
				await submission.abort(context);
				await steer("instead");
				await waitFor(() => steering.signal.aborted);
				expect((await offer(steering)).input.map(textOf)).toEqual(["instead"]);
			} finally {
				await harness.close(context);
			}
		},
	);

	it("prepares live user messages through the same hook as replay without rewriting the journal", async () => {
		const setup = chatSetup();
		addHooks(setup.registry, GenerationTask, {
			beforeRequest: ({ messages }) => ({
				messages: messages.map((m) =>
					m.role === "user" && m.content === "private" ? { ...m, content: "redacted" } : m,
				),
			}),
		});
		const { harness, root, steering, events, steer } = await openStream("all", new ControlledStorage(), setup);
		try {
			const submission = await steer("private");
			const { input } = await offer(steering);
			expect(input.map(textOf)).toEqual(["redacted"]);
			events.push({
				type: "steered",
				message: fauxAssistantMessage("first"),
				input: structuredClone(input),
				partial: fauxAssistantMessage([]),
			});
			events.end(fauxAssistantMessage("answer"));
			await submission.wait(context);
			expect((await allEntries(root)).map((e) => textOf(e.model?.[0]))).toContain("private");
		} finally {
			await harness.close(context);
		}
	});

	it("wakes the socket, reserves one input per response, and re-arms before each successor", async () => {
		const { harness, events, steering, original, steer, live } = await openStream();
		const initial = steering.signal;
		expect(initial.aborted).toBe(false);
		const first = await steer("first");
		await waitFor(() => initial.aborted);
		const second = await steer("second");
		const sent = await offer(steering);
		expect(sent.input.map(textOf)).toEqual(["first"]);
		expect(await first.abort(context)).toBe("already_placed");
		const next = steering.signal;
		expect(next).not.toBe(initial);
		events.push({
			type: "steered",
			message: fauxAssistantMessage("before"),
			input: sent.input,
			partial: fauxAssistantMessage([]),
		});
		await waitFor(() => next.aborted);
		const again = await offer(steering);
		expect(again.input.map(textOf)).toEqual(["second"]);
		sent.restore();
		events.push({
			type: "steered",
			message: fauxAssistantMessage("during"),
			input: again.input,
			partial: fauxAssistantMessage([]),
		});
		await waitFor(async () => (await live()).run?.inputs.length === 3);
		expect(steering.signal.aborted).toBe(false);
		events.end(fauxAssistantMessage("answer"));
		const result = await original.wait(context);
		if (result.status !== "done" || result.type !== "input") {
			throw new Error("Original run did not answer");
		}
		for (const submission of [first, second]) {
			expect(await submission.wait(context)).toMatchObject({ status: "done", answer: result.answer });
		}
		await harness.close(context);
	});

	it("rejects oversized entries before sending and keeps answering the rest of the batch", async () => {
		const storage = new EntryCapacityStorage();
		const { harness, root, events, steering, original, steer, inbox, setup } = await openStream("all", storage);
		const oversized = await root.submit(
			{ type: "input", whenBusy: "steer", content: "too big", entry: { kind: "app.oversized" } },
			context,
		);
		const normal = await steer("normal");
		const { input } = await offer(steering);
		expect(input.map(textOf)).toEqual(["normal"]);
		expect(await oversized.status(context)).toMatchObject({ status: "unanswered", reason: "input_too_large" });
		expect((await allEntries(root)).map((entry) => entry.kind)).toEqual(["pi.user"]);
		events.push({
			type: "steered",
			message: fauxAssistantMessage("intermediate"),
			input,
			partial: fauxAssistantMessage([]),
		});
		events.end(fauxAssistantMessage("answer"));
		expect(await original.wait(context)).toMatchObject({ status: "done" });
		expect(await normal.status(context)).toMatchObject({ status: "done" });
		expect((await allEntries(root)).map((entry) => textOf(entry.model?.[0]))).toEqual([
			"original",
			"intermediate",
			"normal",
			"answer",
		]);
		expect(await inbox()).toEqual([]);
		expect(setup.reports).toEqual([]);
		await harness.close(context);
	});

	it.each([false, true])(
		"recovers the original request after a late refusal (other accepted input: %s)",
		async (mixed) => {
			const storage = new EntryCapacityStorage();
			const { harness, root, events, steering, signal, original, steer, inbox, setup } = await openStream(
				"all",
				storage,
			);
			const other = mixed
				? await root.submit(
						{
							type: "input",
							content: "valid",
							entry: { kind: "app.valid" },
							whenBusy: "steer",
						},
						context,
					)
				: undefined;
			const late = await steer("late");
			const { input } = await offer(steering);
			storage.rejected.add("pi.user");
			const requests: (string | undefined)[][] = [];
			setup.faux.setResponses([
				(request) => {
					requests.push(request.messages.filter((message) => message.role !== "system").map(textOf));
					return fauxAssistantMessage("recovered");
				},
			]);
			events.push({
				type: "steered",
				message: fauxAssistantMessage("intermediate"),
				input,
				partial: fauxAssistantMessage([]),
			});
			events.push({ type: "start", partial: fauxAssistantMessage("must not leak") });
			await waitFor(() => signal.aborted);
			expect(await late.status(context)).toMatchObject({ status: "unanswered", reason: "input_too_large" });
			expect(await original.wait(context)).toMatchObject({ status: "done" });
			expect((await other?.status(context))?.status).toBe(mixed ? "done" : undefined);
			const kept = mixed ? ["valid"] : [];
			expect(requests).toEqual([["original", ...kept]]);
			const entries = await allEntries(root);
			expect(entries.map((entry) => textOf(entry.model?.[0]))).toEqual([
				"original",
				"intermediate",
				...kept,
				"recovered",
			]);
			expect(entries[1]?.model?.[0]).toMatchObject({ stopReason: "aborted" });
			expect(await inbox()).toEqual([]);
			expect(setup.reports).toEqual([]);
			await harness.close(context);
		},
	);

	it("publishes the previous answer, usage, original entries, placements, cutoff, and cleared partial together", async () => {
		const { harness, root, events, steering, original, steer, live, inbox } = await openStream("all");
		const before = fauxAssistantMessage("before");
		before.usage.output = 17;
		events.push({ type: "start", partial: fauxAssistantMessage("old", { stopReason: "pending" }) });
		await waitFor(async () => (await live()).generation?.message !== undefined);
		const custom = await root.submit(
			{
				type: "input",
				content: [{ type: "text", text: "first" }],
				entry: { kind: "app.message", data: { author: "Sam" } },
				maxTurns: 4,
				whenBusy: "steer",
			},
			context,
		);
		const later = await root.submit({ type: "input", content: "follow up", whenBusy: "followUp" }, context);
		const second = await steer("second");
		const { input } = await offer(steering);
		expect(input.map(textOf)).toEqual(["first", "second"]);
		const echoed = structuredClone(input);
		required(input[0]).content = "transformed by provider";
		const commits: CommitPublication[] = [];
		harness.observeCommits({ advance: (publication) => commits.push(publication), end: () => {} });
		const successor = fauxAssistantMessage([], { stopReason: "pending" });
		events.push({ type: "steered", message: before, input: echoed, partial: successor });
		successor.content.push({ type: "text", text: "fresh" });
		events.push({ type: "text_delta", contentIndex: 0, delta: "fresh", partial: successor });
		await waitFor(async () => {
			const block = (await live()).generation?.message?.content[0];
			return block?.type === "text" && block.text === "fresh";
		});
		const entries = await allEntries(root);
		expect(entries.map((entry) => [entry.kind, textOf(entry.model?.[0])])).toEqual([
			["pi.user", "original"],
			["pi.assistant", "before"],
			["app.message", "first"],
			["pi.user", "second"],
		]);
		expect(entries[2]?.data).toEqual({ author: "Sam" });
		const acceptance = commits.filter((commit) => commit.changes.some((change) => change.type === "entry"));
		expect(acceptance).toHaveLength(1);
		const changes = required(acceptance[0]).changes;
		expect(changes.filter((change) => change.type === "entry").map((change) => change.value.id)).toEqual(
			entries.slice(1).map((entry) => entry.id),
		);
		const placements = changes.flatMap((change) => (change.type === "submission" ? [change.value] : []));
		expect(placements.find((record) => record.id === custom.id)).toMatchObject({
			status: "placed",
			entry: entries[2]?.id,
		});
		expect(placements.find((record) => record.id === second.id)).toMatchObject({
			status: "placed",
			entry: entries[3]?.id,
		});
		expect(changes.find((change) => change.type === "task")?.value.state.checkpoint).toMatchObject({
			phase: "request",
			cutoff: entries[3]?.id,
		});
		const documents = new Map(
			changes.flatMap((change) =>
				change.type === "document" && change.kind === "change" ? [[change.record.kind, change.value] as const] : [],
			),
		);
		expect(documents.get(LiveDoc.definition.kind)?.generation).toEqual({ attempt: 1 });
		expect(documents.get(LiveDoc.definition.kind)?.run).toMatchObject({
			inputs: [original.id, custom.id, second.id],
			maxTurns: 4,
		});
		expect(documents.get(UsageDoc.definition.kind)).toMatchObject({
			models: { [`${before.provider}/${before.model}`]: { output: 17 } },
		});
		expect(documents.get(InboxDoc.definition.kind)).toEqual({ items: await inbox() });
		expect((await inbox()).map((item) => item.id)).toEqual([later.id]);
		await later.abort(context);
		events.end(fauxAssistantMessage("final"));
		expect(await second.wait(context)).toMatchObject({ status: "done" });
		await harness.close(context);
	});

	it.each(["write", "reset"])(
		"blocks live steering while a %s is queued and wakes after its removal",
		async (mode) => {
			const { harness, root, steering, steer } = await openStream();
			const signal = steering.signal;
			const write = await root.submit(
				{
					type: "write",
					entry: mode === "reset" ? { kind: "pi.reset", head: "self" } : { kind: "note", model: [] },
				},
				context,
			);
			await steer("later");
			await flush();
			expect(signal.aborted).toBe(false);
			const send = vi.fn<Send>(() => true);
			await steering.offer(send);
			expect(send).not.toHaveBeenCalled();
			const next = steering.signal;
			expect(await write.abort(context)).toBe("aborted");
			await waitFor(() => next.aborted);
			expect((await offer(steering)).input.map(textOf)).toEqual(["later"]);
			await root.abort(context);
			await harness.close(context);
		},
	);

	it("validates input turn limits and carries the latest explicit limit into ordinary delivery", async () => {
		const { harness, root, events, steering, live, inbox, setup } = await openStream("all");
		await expect(root.submit({ type: "input", content: "invalid", maxTurns: 0 }, context)).rejects.toThrow(
			RangeError,
		);
		expect(await inbox()).toEqual([]);
		for (const maxTurns of [3, 5]) {
			await root.submit({ type: "input", content: `limit ${maxTurns}`, whenBusy: "steer", maxTurns }, context);
		}
		await steering.offer(() => false);
		expect((await live()).run?.maxTurns).toBeUndefined();
		const request = unanswered();
		setup.faux.setResponses([request.step]);
		events.end(fauxAssistantMessage("first"));
		await request.reached;
		expect((await live()).run?.maxTurns).toBe(5);
		await root.abort(context);
		await harness.close(context);
	});

	it("rechecks withdrawals on the transaction line before sending", async () => {
		const { harness, root, steering, steer } = await openStream();
		const item = await steer("withdrawn");
		await waitFor(() => steering.signal.aborted);
		const withdrawal = item.abort(context);
		const send = vi.fn<Send>(() => true);
		await steering.offer(send);
		expect(await withdrawal).toBe("aborted");
		expect(send).not.toHaveBeenCalled();
		expect(steering.signal.aborted).toBe(false);
		await root.abort(context);
		await harness.close(context);
	});

	it("skips a reserved input at boundaries and restores it exactly once even if a second offer follows", async () => {
		const { harness, root, steering, steer, inbox, live } = await openStream("all");
		const item = await steer("restore");
		const { restore } = await offer(steering);
		const taskId = required((await live()).run).taskId;
		const items = await inbox();
		expect(items).toMatchObject([{ id: item.id, reserved: { taskId, attempt: 1 } }]);
		const reserved = items.find((queued) => queued.mode === "steer");
		expect(reserved?.mode === "steer" && reserved.reserved?.token).toBeTypeOf("string");
		const result = await root.commit(async (tx) => {
			const boundary = await prepareBoundary(tx, root.id, { steeringMode: "all", followUpMode: "all" });
			return applyBoundary(tx, boundary, "final", 0);
		}, context);
		expect(result.users).toEqual([]);
		const next = steering.signal;
		restore();
		restore();
		await waitFor(async () => (await inbox()).every((queued) => queued.mode !== "steer" || !queued.reserved));
		expect(next.aborted).toBe(false);
		expect(await inbox()).toEqual([
			{ id: item.id, mode: "steer", content: "restore", entry: { kind: "pi.user", origin: { kind: "human" } } },
		]);
		await steer("more");
		await waitFor(() => next.aborted);
		await offer(steering);
		restore();
		expect(await item.abort(context)).toBe("already_placed");
		await harness.abortTask(taskId, context);
		await harness.waitForTask(taskId, context);
		expect(await item.abort(context)).toBe("aborted");
		await harness.close(context);
	});

	it("bulk abort withdraws reserved inputs, releases kept reservations, and rejects late confirmation", async () => {
		const { harness, root, steering, steer, events, inbox } = await openStream("all");
		const withdrawn = await steer("withdraw");
		const kept = await root.submit({ type: "input", content: "keep", whenBusy: "steer", onAbort: "keep" }, context);
		const { input, restore } = await offer(steering);
		const aborting = root.abort(context);
		events.push({ type: "steered", message: fauxAssistantMessage("late"), input, partial: fauxAssistantMessage([]) });
		const result = await aborting;
		restore();
		expect(result.withdrawn).toEqual([
			{
				id: withdrawn.id,
				conversationId: root.id,
				mode: "steer",
				content: "withdraw",
				entry: { kind: "pi.user", origin: { kind: "human" } },
			},
		]);
		expect(await withdrawn.status(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect(await inbox()).toEqual([
			{
				id: kept.id,
				mode: "steer",
				content: "keep",
				entry: { kind: "pi.user", origin: { kind: "human" } },
				onAbort: "keep",
			},
		]);
		expect((await allEntries(root)).map((entry) => entry.kind)).toEqual(["pi.user"]);
		await harness.close(context);
	});

	it("joins a pending reservation before final placement when the socket closes during admission", async () => {
		const { harness, root, steering, steer, storage, events, setup } = await openStream();
		const item = await steer("in transit");
		const hold = storage.holdCommits();
		const send = vi.fn<Send>(() => true);
		const pending = steering.offer(send);
		await hold.entered;
		setup.faux.setResponses([fauxAssistantMessage("normal delivery")]);
		events.end(fauxAssistantMessage("socket closed"));
		await flush();
		hold.release();
		await pending;
		expect(send).not.toHaveBeenCalled();
		expect(await item.wait(context)).toMatchObject({ status: "done" });
		expect((await allEntries(root)).map((entry) => textOf(entry.model?.[0]))).toEqual([
			"original",
			"socket closed",
			"in transit",
			"normal delivery",
		]);
		await harness.close(context);
	});

	it.each(["refused", "throw", "closed"])("restores ordinary delivery when the socket is %s", async (failure) => {
		const { harness, root, events, steering, steer, setup, inbox } = await openStream();
		const item = await steer("recover");
		await steering.offer(() => {
			if (failure === "throw") {
				throw new Error("Cannot convert attachment");
			}
			return failure !== "refused";
		});
		const queuedItems = await inbox();
		expect(queuedItems).toHaveLength(1);
		const [queued] = queuedItems;
		expect(queued).toMatchObject({ id: item.id, mode: "steer", content: "recover" });
		expect(queued.mode === "steer" && queued.reserved !== undefined).toBe(failure === "closed");
		setup.faux.setResponses([fauxAssistantMessage("recovered")]);
		events.end(fauxAssistantMessage("first answer"));
		expect(await item.wait(context)).toMatchObject({ status: "done" });
		expect((await allEntries(root)).filter((entry) => textOf(entry.model?.[0]) === "recover")).toHaveLength(1);
		await harness.close(context);
	});

	it("restores ordinary delivery when the socket errors before confirmation", async () => {
		const { harness, root, events, steering, steer, setup, inbox, original } = await openStream();
		const item = await steer("recover");
		await offer(steering);
		setup.settings.retry = { enabled: false };
		events.end(fauxAssistantMessage([], { stopReason: "error", errorMessage: "socket closed" }));
		expect(await original.wait(context)).toMatchObject({ status: "unanswered" });
		expect(await inbox()).toEqual([
			{ id: item.id, mode: "steer", content: "recover", entry: { kind: "pi.user", origin: { kind: "human" } } },
		]);
		setup.faux.setResponses([fauxAssistantMessage("recovered")]);
		await root.submit({ type: "continue" }, context);
		expect(await item.wait(context)).toMatchObject({ status: "done" });
		expect((await allEntries(root)).filter((entry) => textOf(entry.model?.[0]) === "recover")).toHaveLength(1);
		await harness.close(context);
	});

	it("recovers an unconfirmed reservation after a crash and delivers it once at the next boundary", async () => {
		const { harness, root, steering, storage } = await openStream();
		const origin = { kind: "job", name: "reporter" } as const;
		const { id } = await root.submit(
			{ type: "input", content: "in flight", entry: { kind: "pi.user", origin } },
			context,
		);
		expect((await offer(steering)).input.map(textOf)).toEqual(["[job:reporter] in flight [/job]"]);
		// As in the deferred progress recovery tests, lose the process without any cleanup commits.
		if (!(harness instanceof SessionImpl)) {
			throw new Error("Expected a Durable Session");
		}
		harness.fail(new Error("crash"));
		await harness.closed;
		const setup = chatSetup();
		setup.settings.retry = { baseDelayMs: 0 };
		setup.faux.setResponses([fauxAssistantMessage("retry"), fauxAssistantMessage("recovered")]);
		const reopened = await openChat(storage.reopen(), setup);
		expect(await reopened.harness.snapshot(InboxDoc, reopened.root.id, context)).toMatchObject({
			items: [{ id, entry: { origin }, reserved: { attempt: 1 } }],
		});
		const submission = required(await reopened.harness.submission(id, context));
		expect(await submission.wait(context)).toMatchObject({ status: "done" });
		const entries = await allEntries(reopened.root);
		expect(entries.map((entry) => textOf(entry.model?.[0]))).toEqual(["original", "retry", "in flight", "recovered"]);
		expect(entries[2]?.model?.[0]).toMatchObject({ content: "in flight", origin });
		await reopened.harness.close(context);
	});

	it("re-arms a queued steer when reopening a gracefully interrupted request", async () => {
		const { harness, steering, steer, storage } = await openStream();
		const { id } = await steer("before close");
		await offer(steering);
		await harness.close(context);
		const setup = chatSetup();
		const prompt = Promise.withResolvers<boolean>();
		vi.spyOn(setup.models, "streamSimple").mockImplementationOnce((_model, _request, options) => {
			prompt.resolve(options?.steering?.signal.aborted === true);
			const events = createAssistantMessageEventStream();
			events.end(fauxAssistantMessage("retry"));
			return events;
		});
		setup.faux.setResponses([fauxAssistantMessage("recovered")]);
		const reopened = await openChat(storage.reopen(), setup);
		reopened.harness.resume();
		expect(await prompt.promise).toBe(true);
		expect(await required(await reopened.harness.submission(id, context)).wait(context)).toMatchObject({
			status: "done",
		});
		await reopened.harness.close(context);
	});

	it("advances its signal revision when new input arrives during a declined offer", async () => {
		const entered = Promise.withResolvers<undefined>();
		const gate = Promise.withResolvers<undefined>();
		const setup = chatSetup();
		addHooks(setup.registry, GenerationTask, {
			beforeRequest: async ({ messages }) => {
				if (messages.some((message) => textOf(message) === "first")) {
					entered.resolve(undefined);
					await gate.promise;
				}
			},
		});
		const { harness, steering, steer } = await openStream("all", new ControlledStorage(), setup);
		try {
			let seenOnAbort: number | undefined;
			steering.signal.addEventListener(
				"abort",
				() => {
					seenOnAbort = required(steering.revision);
				},
				{ once: true },
			);
			await steer("first");
			expect(seenOnAbort).toBe(required(steering.revision));
			await waitFor(() => steering.signal.aborted);
			const before = required(steering.revision);
			const pending = steering.offer(vi.fn<Send>(() => false));
			await entered.promise;
			await steer("second");
			gate.resolve(undefined);
			await pending;
			expect(required(steering.revision)).toBeGreaterThan(before);
			expect(steering.signal.aborted).toBe(true);
		} finally {
			await harness.close(context);
		}
	});

	it("still awaits an in-flight partial commit when queue.stop() rejects", async () => {
		const stopSpy = vi.spyOn(SessionImpl.prototype, "watchDoc").mockImplementation(function (
			this: SessionImpl,
			...args: Parameters<SessionImpl["watchDoc"]>
		) {
			stopSpy.mockRestore();
			return this.watchDoc(...args).then((watch) => {
				if (watch === undefined) {
					return watch;
				}
				const realStop = watch.stop.bind(watch);
				watch.stop = async () => {
					await realStop();
					throw new Error("queue stop failure");
				};
				return watch;
			});
		});
		const lineEntered = Promise.withResolvers<undefined>();
		const lineRelease = Promise.withResolvers<undefined>();
		let partialFinished = false;
		const { harness, root, events, original } = await openStream("one-at-a-time");
		stopSpy.mockRestore();
		try {
			// Hold the Session line so the partial commit launched by flush() stays in flight.
			const blocker = root.commit(async () => {
				lineEntered.resolve(undefined);
				await lineRelease.promise;
			}, context);
			await lineEntered.promise;
			const partial = fauxAssistantMessage("streaming partial");
			events.push({ type: "text_delta", contentIndex: 0, delta: "streaming partial", partial });
			// Give the 1ms partial throttle timer time to start the in-flight partial commit.
			await new Promise<undefined>((resolve) => {
				setTimeout(() => resolve(undefined), 20);
			});
			// End the stream so streamResponse() enters finally, where queue.stop() rejects immediately.
			events.end(fauxAssistantMessage("done"));
			let settledBeforePartial = false;
			const outcome = original.wait(context).then((result) => {
				if (!partialFinished) {
					settledBeforePartial = true;
				}
				return result;
			});
			// While the Session line is still held, the in-flight partial commit has not completed so the run cannot settle.
			await new Promise<undefined>((resolve) => {
				setTimeout(() => resolve(undefined), 30);
			});
			expect(settledBeforePartial).toBe(false);
			partialFinished = true;
			lineRelease.resolve(undefined);
			await blocker;
			const result = await outcome;
			expect(result.status).toBe("unanswered");
			expect(settledBeforePartial).toBe(false);
		} finally {
			lineRelease.resolve(undefined);
			await harness.close(context);
		}
	});
});
