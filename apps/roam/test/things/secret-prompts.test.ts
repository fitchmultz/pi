// SecretPromptOffice (`src/things/secret-prompts.ts`) watch teardown and early finish:
// - `#finish` cancels `watches` immediately (not waiting for `#followAccess` to finish), and a later rejection from
//   an in-flight `follow` returns the already-settled secret outcome instead of throwing it away.
// - A genuine `follow` failure before `#finish` still rejects `prompt` and cleans up watches and inbox visibility.

import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	SecretPromptInbox,
	SessionSecretPrompts,
	type Source,
	sessionOf,
	until,
} from "@earendil-works/pi-roam/v1";
import { ids, within } from "@earendil-works/pi-roam/v1/testing";
import { ThingsStore } from "../../src/things/contract.server.ts";
import { NO_PARENT } from "../../src/things/tables.ts";
import { eventually } from "../until.ts";
import { TestArea } from "./kinds.ts";
import { type World, worldWithEngine } from "./world.ts";

const BY: Source = { kind: "plugin", plugin: ids.plugin("test.maker") };

let active: World | undefined;

afterEach(async () => {
	mock.restoreAll();
	await active?.close(context);
	active = undefined;
});

async function setup() {
	const { w, engine } = await worldWithEngine(context);
	active = w;
	const store = await w.host.get(ThingsStore, {}, context);
	const piRow = (await store.workspaces.children.page({ parent: NO_PARENT }, 1, context)).items.at(0);
	assert.ok(piRow !== undefined, "Pi workspace exists");
	const pi = piRow.workspace;
	const workspace = await store.makeWorkspace(
		{ kind: TestArea.name, name: "Session", workspace: pi, input: {}, by: BY },
		context,
	);
	const session = sessionOf(workspace);
	const alice = await store.createPerson({ name: "Alice", madeBy: BY }, context);
	const bob = await store.createPerson({ name: "Bob", madeBy: BY }, context);
	for (const party of [
		{ kind: "agent", session } as const,
		{ kind: "person", person: alice } as const,
		{ kind: "person", person: bob } as const,
	]) {
		await store.setRole({ workspace, party, role: "participant", source: BY, by: BY }, context);
	}
	const asWorker: PiRoamPrincipal = { kind: "worker", session };
	const asAlice: PiRoamPrincipal = { kind: "person", person: alice, name: "Alice" };
	return { w, engine, session, alice, bob, asWorker, asAlice };
}

await describe("SecretPromptOffice watch teardown and early finish", async () => {
	await it("cancels watches immediately on early #finish and still returns the accepted secret when a pending follow rejects", async () => {
		const { w, engine, session, alice, bob, asWorker, asAlice } = await setup();
		const origAttach = engine.attach.bind(engine);
		const bobReachedGate = Promise.withResolvers<undefined>();
		const bobGate = Promise.withResolvers<undefined>();
		let aliceDetached = false;
		mock.method(engine, "attach", async (...args: Parameters<typeof origAttach>) => {
			const [, caller] = args;
			if (caller.kind === "person" && caller.person === alice) {
				const attached = await origAttach(...args);
				if (attached === undefined) {
					return;
				}
				return {
					value: attached.value,
					detach: () => {
						aliceDetached = true;
						attached.detach();
					},
				};
			}
			if (caller.kind === "person" && caller.person === bob) {
				bobReachedGate.resolve(undefined);
				await bobGate.promise;
				return origAttach(...args);
			}
			return origAttach(...args);
		});

		await w.host.root(
			async (aliceCtx) => {
				const inbox = await aliceCtx.get(SecretPromptInbox, {});
				const reply = w.host.root(
					async (workerCtx) => {
						const prompts = await workerCtx.get(SessionSecretPrompts, { session });
						return prompts.prompt(
							{
								to: [alice, bob],
								title: "Early answer",
								description: "Answer before second recipient watch settles.",
								expiresInMs: 60_000,
							},
							workerCtx,
						);
					},
					context,
					{ principal: asWorker },
				);

				const offered = (
					await until(inbox.prompts, (rows) => rows.length === 1, within("alice sees prompt", aliceCtx))
				).at(0);
				assert.ok(offered !== undefined, "prompt offered to alice");
				await bobReachedGate.promise;
				assert.equal(aliceDetached, false, "first recipient watch is still active before answer");

				// Alice answers while Bob's Gives watch is still pending inside #followAccess.
				const answered = await inbox.answer(
					{ prompt: offered.prompt, answer: { value: "accepted-secret" } },
					aliceCtx,
				);
				assert.deepEqual(answered, { status: "answered" });

				// `#finish` must cancel `watches` immediately, detaching Alice's watch while Bob's follow is still pending.
				await eventually(() => {
					assert.equal(aliceDetached, true, "watches cancelled immediately inside #finish");
				});

				// Even if Bob's pending follow rejects afterward, the accepted secret must still be returned.
				bobGate.reject(new Error("late follow failure"));
				assert.deepEqual(await reply, { kind: "answered", value: "accepted-secret" });
				await until(inbox.prompts, (rows) => rows.length === 0, within("inbox emptied", aliceCtx));
			},
			context,
			{ principal: asAlice },
		);
	});

	await it("still rejects and cleans up when #followAccess fails before #finish", async () => {
		const { w, engine, session, alice, bob, asWorker, asAlice } = await setup();
		const origAttach = engine.attach.bind(engine);
		const bobGate = Promise.withResolvers<undefined>();
		let aliceDetached = false;
		mock.method(engine, "attach", async (...args: Parameters<typeof origAttach>) => {
			const [, caller] = args;
			if (caller.kind === "person" && caller.person === alice) {
				const attached = await origAttach(...args);
				if (attached === undefined) {
					return;
				}
				return {
					value: attached.value,
					detach: () => {
						aliceDetached = true;
						attached.detach();
					},
				};
			}
			if (caller.kind === "person" && caller.person === bob) {
				await bobGate.promise;
				return origAttach(...args);
			}
			return origAttach(...args);
		});

		await w.host.root(
			async (aliceCtx) => {
				const inbox = await aliceCtx.get(SecretPromptInbox, {});
				const reply = w.host.root(
					async (workerCtx) => {
						const prompts = await workerCtx.get(SessionSecretPrompts, { session });
						return prompts.prompt(
							{
								to: [alice, bob],
								title: "Failing follow",
								description: "Second recipient watch fails before anyone answers.",
								expiresInMs: 60_000,
							},
							workerCtx,
						);
					},
					context,
					{ principal: asWorker },
				);

				await until(inbox.prompts, (rows) => rows.length === 1, within("alice sees prompt", aliceCtx));
				bobGate.reject(new Error("genuine follow failure"));
				await assert.rejects(reply, /genuine follow failure/);
				assert.equal(aliceDetached, true, "watches cleaned up on failure");
				await until(inbox.prompts, (rows) => rows.length === 0, within("prompt removed on failure", aliceCtx));
			},
			context,
			{ principal: asAlice },
		);
	});
});
