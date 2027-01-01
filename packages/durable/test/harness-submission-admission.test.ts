import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { defineDoc, defineExtension, InboxDoc, type SubmissionDraft } from "@earendil-works/pi-durable";
import { expect, it, onTestFinished } from "vitest";
import { openNodeSqliteDatabase, openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { allEntries, chatSetup, ON_STORE_STORAGE, openChat } from "./chat-support.ts";
import { context } from "./session-support.ts";
import { required } from "./task-support.ts";
import { temporaryDirectory } from "./temp-support.ts";

const Senders = defineDoc<{ admissions: { id: number; human: boolean }[]; lastHuman?: number }>({
	kind: "test.senders",
	scope: "conversation",
	version: 1,
	history: "latest",
	fork: "initial",
	initial: () => ({ admissions: [] }),
	checkpointWhen: () => true,
});

const job = {
	type: "input",
	content: "Run",
	entry: { kind: "test.wake", origin: { kind: "job" }, data: { scheduler: "test" } },
} satisfies SubmissionDraft;
const direct = { type: "input", content: job.content } satisfies SubmissionDraft;

async function fixture(options?: { fail?: boolean }) {
	const path = join(await temporaryDirectory("pi-durable-admission-"), "session.sqlite");
	const setup = chatSetup();
	const failure = new Error("Cannot project sender");
	setup.registry.install(
		defineExtension({
			name: "test.project-sender",
			async onSubmissionAdmitted(admission, documents) {
				const state = await documents.doc(Senders);
				const human = admission.type === "input" && admission.entry === undefined;
				state.admissions.push({ id: admission.id, human });
				if (human) {
					state.lastHuman = admission.id;
				}
				const metadata = admission.type === "input" ? admission.entry : undefined;
				expect([admission, metadata, metadata?.origin, metadata?.data].every(Object.isFrozen)).toBe(true);
				if (options?.fail === true) {
					throw failure;
				}
			},
		}),
	);
	const open = async () => {
		const opened = await openChat(await openNodeSqliteStorage(path), setup);
		onTestFinished(() => opened.harness.close(context));
		return opened;
	};
	return { open, path, faux: setup.faux, failure };
}

it.each([true, false])("recovers the sender of a withdrawn submission from SQLite (human: %s)", async (human) => {
	const { open, faux } = await fixture();
	let { harness, root } = await open();
	expect(harness.supportsSubmissionAdmission).toBe(true);
	// Administrative projections do not depend on the conversation's selection of agent-facing extensions.
	await root.configure({ extensions: [] }, context);
	const started = Promise.withResolvers<undefined>();
	const answer = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
	faux.setResponses([
		async () => {
			started.resolve(undefined);
			return answer.promise;
		},
	]);
	const run = await root.submit(job, context);
	try {
		await started.promise;
		const requestId = "r1";
		const draft = { ...(human ? direct : job), whenBusy: "followUp", requestId } as const;
		const withdrawn = await root.submit(draft, context);
		expect(await withdrawn.status(context)).toMatchObject({ status: "queued" });
		expect(await withdrawn.abort(context)).toBe("aborted");
		answer.resolve(fauxAssistantMessage("Accepted answer"));
		expect(await run.wait(context)).toMatchObject({ status: "done" });
		await harness.close(context);
		({ harness, root } = await open());
		const passive = await root.submit({ type: "write", entry: { kind: "test.annotation" } }, context);
		expect(await passive.status(context)).toMatchObject({ status: "done" });
		// Changing the apparent sender on a request ID retry must not create a second admission or change the fence.
		const retry = await root.submit({ ...(human ? job : direct), requestId }, context);
		expect(retry.id).toBe(withdrawn.id);
		expect(await harness.snapshot(InboxDoc, root.id, context)).toEqual({ items: [] });
		expect(await harness.snapshot(Senders, root.id, context)).toEqual({
			admissions: [
				{ id: run.id, human: false },
				{ id: withdrawn.id, human },
			],
			...(human ? { lastHuman: withdrawn.id } : {}),
		});
		await root.commit(async (tx) => {
			const canceled = await tx.submission(withdrawn.id);
			expect(canceled).toMatchObject({ status: "unanswered", reason: "aborted" });
			expect(canceled).not.toHaveProperty("entry");
			const accepted = await tx.submission(run.id);
			if (accepted?.status !== "done" || accepted.type !== "input") {
				throw new Error("Missing accepted input receipt");
			}
			expect((await tx.entry(accepted.answer))?.model?.[0]).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: "Accepted answer" }],
			});
		}, context);
	} finally {
		answer.resolve(fauxAssistantMessage("Accepted answer"));
	}
});

it("rolls back a rejected projection and all enclosing writes even if the caller catches it", async () => {
	const options = { fail: true };
	const { open, faux, failure } = await fixture(options);
	let { harness, root } = await open();
	const draft = { type: "input", content: "Retry after rollback", requestId: "recover" } as const;
	await expect(
		root.commit(async (tx) => {
			await expect(root.admit(tx, draft)).rejects.toBe(failure);
			await tx.appendEntry(root.id, { kind: "test.would-have-committed" });
		}, context),
	).rejects.toBe(failure);
	await harness.close(context);
	({ harness, root } = await open());
	expect(await harness.snapshot(Senders, root.id, context)).toBeUndefined();
	expect(await root.commit((tx) => tx.submissionByRequest(root.id, draft.requestId), context)).toBeUndefined();
	expect(await allEntries(root)).toEqual([]);
	options.fail = false;
	faux.setResponses([fauxAssistantMessage("Accepted")]);
	const id = await root.commit((tx) => root.admit(tx, draft), context);
	expect(await required(await harness.submission(id, context)).wait(context)).toMatchObject({ status: "done" });
	await root.waitForIdle(context);
	const continued = await root.submit({ type: "continue" }, context);
	expect(await continued.wait(context)).toMatchObject({ status: "unanswered", reason: "nothing_to_answer" });
	expect(await harness.snapshot(Senders, root.id, context)).toEqual({
		admissions: [
			{ id, human: true },
			{ id: continued.id, human: false },
		],
		lastHuman: id,
	});
});

it.skipIf(ON_STORE_STORAGE)(
	"stores neither the receipt nor transcript if SQLite rejects the projection write",
	async () => {
		const { open, path } = await fixture();
		let { harness, root } = await open();
		const db = await openNodeSqliteDatabase(path);
		await db.exec(`CREATE TRIGGER reject_sender BEFORE INSERT ON documents
		WHEN NEW.kind = 'test.senders' BEGIN SELECT RAISE(ABORT, 'reject sender projection'); END`);
		await db.close();
		await expect(root.submit({ ...job, requestId: "refused" }, context)).rejects.toThrow("reject sender projection");
		await harness.close(context).catch(() => {});
		({ harness, root } = await open());
		expect(await harness.snapshot(Senders, root.id, context)).toBeUndefined();
		expect(await root.commit((tx) => tx.submissionByRequest(root.id, "refused"), context)).toBeUndefined();
		expect(await allEntries(root)).toEqual([]);
	},
);
