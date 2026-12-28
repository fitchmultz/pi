// A real worker, server, and signed-in clients: a private reply is delivered once and leaves no replayable record.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type Reference,
	SecretPromptInbox,
	SessionSecretPrompts,
	until,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import {
	ids,
	owner,
	person,
	refused,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { promptSecretAsAgents, WorkerRuntime, withChordHost } from "@earendil-works/pi-roam/v1/worker";

let server: TestServer;
let worker: TestHarness;
let recipient: Awaited<ReturnType<typeof person>>;
const ask = () => ({
	to: [recipient.person],
	title: "Confirm sign-in",
	description: "Enter the one-time code.",
	expiresInMs: 60_000,
});

before(async () => {
	server = await testServer({ plugins: [TEST_MODEL_PROVIDER] }, context);
	worker = await testHarness(server, { plugins: [] }, context);
	recipient = await person(server, { name: "Mira", role: "participant", in: [worker.workspace] }, context);
});

after(async () => {
	try {
		await worker.close(context);
	} finally {
		await server.close(context);
	}
});

async function inboxFor<T>(run: (inbox: Reference<typeof SecretPromptInbox>) => Promise<T>) {
	return server.host.root(async (ctx) => run(await ctx.get(SecretPromptInbox, {})), context, { principal: recipient });
}

async function visible(inbox: Reference<typeof SecretPromptInbox>) {
	const view = (await until(inbox.prompts, (rows) => rows.length === 1, within("prompt offered", context))).at(0);
	assert.ok(view);
	return view;
}

function empty(inbox: Reference<typeof SecretPromptInbox>) {
	return until(inbox.prompts, (rows) => rows.length === 0, within("prompt removed", context));
}

const OTP = "930468120795";

async function noRecord() {
	const workerDir = (await worker.host.registry(WorkerRuntime, context)).value.dir;
	const serverDir = join(server.dataDir, "server");
	// Include uncheckpointed commits and deleted records, not just today's live rows.
	for (const dir of [serverDir, workerDir]) {
		const files = readdirSync(dir).filter((name) => name.startsWith("store.sqlite"));
		assert.ok(files.includes("store.sqlite"));
		for (const file of files) {
			assert.equal(readFileSync(join(dir, file)).includes(OTP), false, file);
		}
	}
	using db = new DatabaseSync(join(serverDir, "store.sqlite"), { readOnly: true });
	for (const name of ["requests", "request-addressees", "request-conversations"]) {
		assert.equal(db.prepare(`SELECT 1 FROM "pi.things.store:pi.things.${name}" LIMIT 1`).get(), undefined);
	}
	assert.equal(
		db
			.prepare("SELECT 1 FROM chord_documents WHERE namespace = 'chord.jobs' AND kind = 'pi.things.place-request'")
			.get(),
		undefined,
	);
	const root = await (await worker.harness(context)).durable.root(context);
	assert.deepEqual((await root.entries({ order: "ascending" }, 100, undefined, context)).items, []);
}

await describe("secret prompts", async () => {
	await it("gives only metadata to the recipient and the answer only once to the worker, without SQLite or Durable delivery", async () => {
		const client = await server.client(recipient, context);
		const other = await owner(server, context);
		await client.root(async (ctx) => {
			const inbox = await ctx.get(SecretPromptInbox, {});
			const reply = promptSecretAsAgents(ask(), withChordHost(worker.host, context));
			const { prompt, expiresAt, serverNow, ...metadata } = await visible(inbox);
			const things = await thingsStore(server.host, context);
			const session = await things.workspace(worker.session, context);
			assert.ok(session);
			assert.deepEqual(metadata, {
				session: worker.session,
				sessionName: session.name,
				workspace: worker.session,
				workspaceName: session.name,
				title: ask().title,
				description: ask().description,
			});
			assert.ok(expiresAt > serverNow && expiresAt - serverNow <= ask().expiresInMs);
			await server.host.root(
				async (root) => {
					const excluded = await root.get(SecretPromptInbox, {});
					assert.deepEqual(await until(excluded.prompts, () => true, root), []);
					await refused(excluded.answer({ prompt, answer: { value: "not mine" } }, root));
					await refused(excluded.decline({ prompt }, root));
					await refused(root.get(SessionSecretPrompts, { session: worker.session }));
				},
				context,
				{ principal: other },
			);
			await noRecord();
			const response = { prompt, answer: { value: OTP } };
			assert.deepEqual(await inbox.answer(response, ctx), { status: "answered" });
			assert.deepEqual(await reply, { kind: "answered", value: OTP });
			await empty(inbox);
			await refused(inbox.answer(response, ctx));
			await noRecord();
		}, context);
		await worker.restart(context);
		await noRecord();
	});

	await it("binds the worker to its session and checks all recipients and the target workspace", async () => {
		const outside = await person(server, { name: "Elsewhere" }, context);
		await worker.host.root(async (ctx) => {
			await refused(ctx.get(SecretPromptInbox, {}));
			await refused(ctx.get(SessionSecretPrompts, { session: ids.session("other") }));
			const prompts = await ctx.get(SessionSecretPrompts, { session: worker.session });
			await refused(prompts.prompt({ ...ask(), to: [recipient.person, outside.person] }, ctx));
			await refused(prompts.prompt({ ...ask(), to: [ids.person("unknown")] }, ctx));
			await refused(prompts.prompt({ ...ask(), workspace: ids.workspace("unavailable") }, ctx));
		}, context);
	});

	await it("publishes each inbox once on opening a shared prompt and once on closing it", async () => {
		const member = await person(server, { name: "Lee", role: "participant", in: [worker.workspace] }, context);
		await inboxFor(async (first) => {
			await server.host.root(
				async (ctx) => {
					const second = await ctx.get(SecretPromptInbox, {});
					const watches = [await first.prompts.watch(ctx), await second.prompts.watch(ctx)];
					const updates: number[][] = [[], []];
					for (const [index, watch] of watches.entries()) {
						watch.start(async (change) => {
							if (change.kind === "value") {
								updates[index].push(change.value.length);
							}
						});
					}
					const reply = promptSecretAsAgents(
						{ ...ask(), to: [recipient.person, member.person] },
						withChordHost(worker.host, context),
					);
					const { prompt } = await visible(second);
					await second.decline({ prompt }, ctx);
					assert.equal((await reply).kind, "declined");
					await empty(first);
					await empty(second);
					for (const watch of watches) {
						await watch.stop();
					}
					assert.deepEqual(updates, [
						[1, 0],
						[1, 0],
					]);
				},
				context,
				{ principal: member },
			);
		});
	});

	await it("removes an open prompt from a person's live and newly opened inbox when access is revoked", async () => {
		const workspace = worker.workspace;
		const member = await person(server, { name: "Sam", role: "participant", in: [workspace] }, context);
		const things = await thingsStore(server.host, context);
		await inboxFor(async (inbox) => {
			const reply = promptSecretAsAgents(
				{ ...ask(), to: [recipient.person, member.person] },
				withChordHost(worker.host, context),
			);
			const { prompt } = await visible(inbox);
			await server.host.root(
				async (ctx) => {
					const live = await ctx.get(SecretPromptInbox, {});
					await visible(live);
					await things.unsetRole({ workspace, party: { kind: "person", person: member.person } }, ctx);
					await empty(live);
					await refused(live.answer({ prompt, answer: { value: OTP } }, ctx));
				},
				context,
				{ principal: member },
			);
			await server.host.root(
				async (ctx) => {
					const next = await ctx.get(SecretPromptInbox, {});
					assert.deepEqual(await until(next.prompts, () => true, ctx), []);
				},
				context,
				{ principal: member },
			);
			assert.equal((await visible(inbox)).prompt, prompt);
			await inbox.decline({ prompt }, context);
			assert.equal((await reply).kind, "declined");
		});
	});

	await it("withdraws the prompt when the worker loses presence in the target but keeps its own session", async () => {
		const things = await thingsStore(server.host, context);
		const workspace = things.pi;
		const party = { kind: "agent", session: worker.session } as const;
		const by = { kind: "plugin", plugin: ids.plugin("pi.testing") } as const;
		const principal = await owner(server, context);
		await things.setRole({ workspace, party, role: "viewer", source: by, by }, context);
		await server.host.root(
			async (ctx) => {
				const inbox = await ctx.get(SecretPromptInbox, {});
				const reply = promptSecretAsAgents(
					{ ...ask(), workspace, to: [principal.person], expiresInMs: 1000 },
					withChordHost(worker.host, context),
				);
				const { prompt, ...view } = await visible(inbox);
				assert.equal(view.session, worker.session);
				assert.equal(view.workspace, workspace);
				assert.equal(view.sessionName, (await things.workspace(worker.session, ctx))?.name);
				assert.equal(view.workspaceName, (await things.workspace(workspace, ctx))?.name);
				await things.unsetRole({ workspace, party }, ctx);
				await empty(inbox);
				assert.equal((await reply).kind, "closed");
				await refused(inbox.answer({ prompt, answer: { value: OTP } }, ctx));
			},
			context,
			{ principal },
		);
	});

	await it("allows larger audiences, long lifetimes, and full secret values on a single worker call", async () => {
		const to = [recipient.person];
		for (let i = 0; i < 10; i++) {
			const member = await person(
				server,
				{ name: `Member ${i}`, role: "participant", in: [worker.workspace] },
				context,
			);
			to.push(member.person);
		}
		await inboxFor(async (inbox) => {
			const expiresInMs = 30 * 86_400_000;
			const reply = promptSecretAsAgents({ ...ask(), to, expiresInMs }, withChordHost(worker.host, context));
			const { prompt, serverNow, expiresAt } = await visible(inbox);
			assert.ok(expiresAt - serverNow > 2 ** 31);
			const value = OTP.repeat(512);
			await inbox.answer({ prompt, answer: { value } }, context);
			assert.deepEqual(await reply, { kind: "answered", value });
			await empty(inbox);
			await noRecord();
		});
	});

	await it("rejects an unsafe expiry before publishing a prompt", async () => {
		await inboxFor(async (inbox) => {
			const stop = withCancel(withChordHost(worker.host, context));
			try {
				await assert.rejects(promptSecretAsAgents({ ...ask(), expiresInMs: Number.MAX_VALUE }, stop.context), {
					code: "invalid",
				});
				await empty(inbox);
			} finally {
				stop.cancel();
			}
		});
	});

	await it("defaults to five minutes and removes declined or expired prompts", async () => {
		await inboxFor(async (inbox) => {
			const { to, title, description } = ask();
			const reply = promptSecretAsAgents({ to, title, description }, withChordHost(worker.host, context));
			const { prompt, expiresAt, serverNow } = await visible(inbox);
			assert.ok(expiresAt - serverNow > 240_000 && expiresAt - serverNow <= 300_000);
			assert.deepEqual(await inbox.decline({ prompt }, context), { status: "declined" });
			assert.deepEqual(await reply, { kind: "declined" });
			await empty(inbox);
			const expiry = promptSecretAsAgents({ ...ask(), expiresInMs: 1000 }, withChordHost(worker.host, context));
			const expired = await visible(inbox);
			assert.deepEqual(await expiry, { kind: "expired" });
			await empty(inbox);
			await refused(inbox.answer({ prompt: expired.prompt, answer: { value: OTP } }, context));
		});
	});

	await it("removes the prompt on a cancelled call and on worker disconnect", async () => {
		await inboxFor(async (inbox) => {
			const stop = withCancel(withChordHost(worker.host, context));
			const cancelled = assert.rejects(promptSecretAsAgents(ask(), stop.context));
			await visible(inbox);
			stop.cancel();
			await cancelled;
			await empty(inbox);
			const gone = assert.rejects(promptSecretAsAgents(ask(), withChordHost(worker.host, context)));
			await visible(inbox);
			await worker.restart(context);
			await gone;
			await empty(inbox);
		});
	});

	await it("a server restart restores neither the prompt nor a pending delivery", async () => {
		const gone = assert.rejects(promptSecretAsAgents(ask(), withChordHost(worker.host, context)));
		const { prompt } = await inboxFor(visible);
		server = await server.restart(context);
		await gone;
		await inboxFor(async (inbox) => {
			assert.deepEqual(await until(inbox.prompts, () => true, context), []);
			await refused(inbox.answer({ prompt, answer: { value: OTP } }, context));
		});
	});
});
