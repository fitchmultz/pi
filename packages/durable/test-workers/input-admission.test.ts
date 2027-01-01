import { runInDurableObject } from "cloudflare:test";
import { type DurableObjectState, env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type Storage, type SubmissionDraft } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { expect, it, type MockInstance, vi } from "vitest";

const context = BACKGROUND_CONTEXT;

type InputScenario =
	| "idle"
	| "busy"
	| "entry data"
	| "boundary"
	| "queue total"
	| "display write"
	| "idle write"
	| "busy write";

async function withInputFixture(
	scenario: InputScenario,
	state: DurableObjectState,
	verify: (ctx: {
		harness: Harness;
		root: Awaited<ReturnType<Harness["root"]>>;
		faux: ReturnType<typeof fauxProvider>;
		checkAdmission: MockInstance<NonNullable<Storage["checkAdmission"]>>;
		input: { content: string; entry?: { kind: string; data: { body: string } } };
		payload: string;
		busy: boolean;
		write: boolean;
		first: Awaited<ReturnType<Awaited<ReturnType<Harness["root"]>>["submit"]>> | undefined;
		release: ReturnType<typeof Promise.withResolvers<undefined>>;
	}) => Promise<void>,
): Promise<void> {
	const write = scenario.endsWith("write");
	const busy =
		scenario === "busy" || scenario === "boundary" || scenario === "queue total" || scenario === "busy write";
	// Exercise the pinned workerd row boundary, not a Native byte limit; verify the raw value fits below.
	const payload = "x".repeat(
		scenario === "queue total" ? 5 * 1024 * 1024 : 8 * 1024 * 1024 - (scenario === "boundary" ? 116 : 0),
	);
	const input =
		scenario === "entry data"
			? { content: "small", entry: { kind: "custom", data: { body: payload } } }
			: { content: payload };
	state.storage.sql.exec("CREATE TABLE input_probe (value TEXT NOT NULL)");
	state.storage.sql.exec(
		"INSERT INTO input_probe VALUES (?)",
		JSON.stringify(scenario === "entry data" ? input.entry?.data : payload),
	);
	state.storage.sql.exec("DELETE FROM input_probe");
	const faux = fauxProvider();
	const started = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	faux.setResponses([
		async (_request, options) => {
			started.resolve(undefined);
			if (busy) {
				await new Promise<void>((resolve, reject) => {
					const abort = () => reject(new DOMException("Interrupted", "AbortError"));
					if (options?.signal?.aborted === true) {
						abort();
					} else {
						options?.signal?.addEventListener("abort", abort, { once: true });
					}
					void release.promise.then(() => resolve(), reject);
				});
			}
			return fauxAssistantMessage("answer");
		},
		fauxAssistantMessage("next answer"),
		fauxAssistantMessage("last answer"),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const storage = await openDurableObjectSqliteStorage(state.storage, { prefix: "admission_" });
	const checkAdmission = vi.spyOn(storage, "checkAdmission");
	const harness = await Harness.open(
		storage,
		{ models, registry: createRegistry(), settings: { followUpMode: "one-at-a-time" } },
		context,
	);
	try {
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		const first = busy ? await root.submit({ type: "input", content: "first" }, context) : undefined;
		if (busy) {
			await started.promise;
		}
		await verify({ harness, root, faux, checkAdmission, input, payload, busy, write, first, release });
	} finally {
		release.resolve(undefined);
		await harness.close(context);
	}
}

it("admits individually fitting inbox deltas whose combined content exceeds one SQLite row", async () => {
	await runInDurableObject(env.SESSIONS.get(env.SESSIONS.newUniqueId()), async (_instance, state) => {
		await withInputFixture("queue total", state, async ({ root, input, first, release }) => {
			if (first === undefined) {
				throw new Error("Expected initial busy submission");
			}
			const left = await root.submit({ type: "input", ...input }, context);
			const right = await root.submit({ type: "input", ...input }, context);
			expect((await left.status(context)).status).toBe("queued");
			expect((await right.status(context)).status).toBe("queued");
			expect(await left.abort(context)).toBe("aborted");
			expect(await right.abort(context)).toBe("aborted");
			release.resolve(undefined);
			expect((await first.wait(context)).status).toBe("done");
		});
	});
});

it("settles an unstoreable queued input while preserving the answer and advancing valid siblings", async () => {
	await runInDurableObject(env.SESSIONS.get(env.SESSIONS.newUniqueId()), async (_instance, state) => {
		await withInputFixture("boundary", state, async ({ root, faux, input, first, release }) => {
			if (first === undefined) {
				throw new Error("Expected initial busy submission");
			}
			// This real inbox revision fits; placing its larger entry, including task attribution, does not.
			const blocked = await root.submit({ type: "input", ...input }, context);
			expect((await blocked.status(context)).status).toBe("queued");
			const origin = { kind: "agent", name: "reviewer" } as const;
			const next = await root.submit(
				{ type: "input", content: "next", whenBusy: "followUp", entry: { kind: "pi.user", origin } },
				context,
			);
			const last = await root.submit({ type: "input", content: "last", whenBusy: "followUp" }, context);
			release.resolve(undefined);
			expect((await first.wait(context)).status).toBe("done");
			expect(await blocked.wait(context)).toMatchObject({ status: "unanswered", reason: "input_too_large" });
			expect((await next.wait(context)).status).toBe("done");
			expect((await last.wait(context)).status).toBe("done");
			expect(faux.state.callCount).toBe(3);
			const entries = await root.entries({}, 20, undefined, context);
			expect(
				entries.items.filter((entry) => entry.kind === "pi.user").map((entry) => entry.model?.[0]?.content),
			).toEqual(["last", "next", "first"]);
			expect(entries.items.find((entry) => entry.model?.[0]?.content === "next")?.model?.[0]).toMatchObject({
				origin,
			});
		});
	});
});

it.each(["idle", "busy", "entry data", "display write", "idle write", "busy write"] as const)(
	"refuses oversized %s submission without admitting it or ending the Session",
	async (scenario) => {
		await runInDurableObject(env.SESSIONS.get(env.SESSIONS.newUniqueId()), async (_instance, state) => {
			await withInputFixture(
				scenario,
				state,
				async ({ harness, root, faux, checkAdmission, input, payload, busy, write, first, release }) => {
					const draft: SubmissionDraft = write
						? {
								type: "write",
								entry: {
									kind: "test.write",
									data: { body: payload },
									...(scenario === "display write" ? {} : { head: "self" }),
								},
							}
						: { type: "input", ...input };
					const viewChanged = vi.fn<() => void>();
					const view = await harness.observeConversation(
						root.id,
						{ advance: viewChanged, end: () => undefined },
						context,
					);
					try {
						checkAdmission.mockClear();
						await expect(root.submit({ ...draft, requestId: "correctable" }, context)).rejects.toMatchObject({
							name: "StorageCapacityError",
						});
						expect(checkAdmission).toHaveBeenCalledTimes(1);
						expect(viewChanged).not.toHaveBeenCalled();
						expect(
							await root.commit((tx) => tx.submissionByRequest(root.id, "correctable"), context),
						).toBeUndefined();
						release.resolve(undefined);
						const firstStatus = first !== undefined ? (await first.wait(context)).status : undefined;
						expect(firstStatus).toBe(busy ? "done" : undefined);
						const corrected: SubmissionDraft = write
							? { type: "write", entry: { kind: "test.write", head: "self", data: { body: "corrected" } } }
							: { type: "input", content: "corrected" };
						checkAdmission.mockClear();
						const next = await root.submit({ ...corrected, requestId: "correctable" }, context);
						expect(checkAdmission).toHaveBeenCalledTimes(1);
						expect((await next.wait(context)).status).toBe("done");
						expect(faux.state.callCount).toBe((busy ? 1 : 0) + (write ? 0 : 1));
					} finally {
						view.detach();
					}
				},
			);
		});
	},
);
