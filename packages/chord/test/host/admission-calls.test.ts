// Admission over a link and the lifetime of calls when admission changes.

import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context, withCancel } from "../../src/context/index.ts";
import { type Contract, local, type ParamsOf, str } from "../../src/contracts/index.ts";
import { ChordError } from "../../src/data/index.ts";
import { Decision } from "../../src/host/admission.ts";
import { Attempt } from "../../src/host/attempt.ts";
import {
	type Admit,
	allow,
	type Ctx,
	createHost,
	defineFacet,
	type HostError,
	type Self,
} from "../../src/host/index.ts";
import { ChordObject } from "../../src/host/object.ts";
import { memoryLinkPair } from "../../src/link/index.ts";
import {
	changesOf,
	deferred,
	delivered,
	expectCollected,
	failLive,
	holdNextCommit,
	instancesOf,
	linked,
	memoryStore,
	must,
	patchMethod,
	rejection,
	Server,
	statesOf,
	type TestPrincipal,
	valuesOf,
} from "../support.ts";
import { waitFor } from "../wait-for.ts";
import {
	Access,
	accessFacet,
	Doc,
	type DocCode,
	docFacet,
	Journal,
	journalFacet,
	messageAdmit,
	messageOf,
	role,
	served,
	told,
} from "./fixtures/admission.ts";

describe("over a link", () => {
	/** A server serving `Access` and `Doc`, and a client (an owner) connected to it. */
	async function overLink(code: DocCode = { built: [] }) {
		const linkedHosts = await linked((facet) => {
			accessFacet().setup(facet, { contribute: () => {} });
			docFacet(code).setup(facet, { contribute: () => {} });
		});
		const access = await linkedHosts.server.get(Access, {}, context);
		const set = (mode: string) => access.set({ who: "owner", mode }, context);
		return { ...linkedHosts, set };
	}

	it("a denied hold is failed { denied }; a denial of a bound one keeps its replicas and grant as last state, an allow binds it again", async () => {
		const { server, client, set } = await overLink();
		const doc = client.hold(Doc, { id: "a" }, context);
		const states = statesOf(await doc.state.watch(context));
		await delivered();
		expect(doc.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "denied", error: { code: "forbidden", message: "no access" } },
		});
		expect(told(await rejection(client.get(Doc, { id: "a" }, context)))).toEqual({
			code: "forbidden",
			message: "no access",
		});
		await set("write");
		await delivered();
		expect([doc.state.value.kind, role(doc), doc.text.value]).toEqual(["live", "writer", "t"]);
		const frames = changesOf(await doc.text.watch(context));
		await set("none");
		await delivered();
		// Its last state: the replica's value and the last grant (`write` there, a call through it rejects).
		expect([doc.text.value, doc.granted.has("writer")]).toEqual(["t", true]);
		expect(told(await rejection(must(doc.write)("x", context)))).toMatchObject({ code: "forbidden" });
		expect(valuesOf(frames)).toEqual([{ failed: "no access" }]);
		await set("read");
		await delivered();
		expect([doc.state.value.kind, role(doc), doc.text.value]).toEqual(["live", "reader", "t"]);
		expect(valuesOf(frames)).toEqual([{ failed: "no access" }, "t"]);
		expect(states).toEqual(["failed: no access", "loading", "live", "failed: no access", "loading", "live"]);
		doc.release();
		await client.close(context);
		await server.close(context);
	});

	it("a denial's message reaches the holder over the link (slice 15 §2)", async () => {
		const { server, client, set } = await overLink({ built: [], admit: messageAdmit });
		await set("deny:noShare");
		const doc = client.hold(Doc, { id: "a" }, context);
		await waitFor(() => expect(messageOf(doc)).toEqual({ namespace: "docs", key: "noShare", params: ["owner"] }));
		await set("deny:later");
		await waitFor(() => expect(messageOf(doc)).toMatchObject({ key: "later" }));
		doc.release();
		await client.close(context);
		await server.close(context);
	});

	it("a running call is answered forbidden/revoked by a denial, unavailable by another value", async () => {
		const { server, client, set } = await overLink({ built: [], gate: new Promise<void>(() => {}) });
		await set("write");
		const doc = await client.get(Doc, { id: "a" }, context);
		const first = rejection(doc.write ? doc.write("x", context) : Promise.resolve());
		await delivered();
		await set("none");
		expect(told(await first)).toMatchObject({ code: "forbidden", reason: "revoked" });
		await set("write");
		await delivered();
		const second = rejection(doc.write ? doc.write("x", context) : Promise.resolve());
		await delivered();
		await set("read");
		expect(told(await second)).toMatchObject({ code: "unavailable" });
		await client.close(context);
		await server.close(context);
	});

	it("a call that committed answers its caller over the link through another allowed value", async () => {
		const after = async (ctx: Ctx<TestPrincipal>) =>
			(await ctx.get(Access, {})).set({ who: "owner", mode: "read" }, ctx);
		const { server, client, set } = await overLink({ built: [], after });
		await set("write");
		const doc = await client.get(Doc, { id: "a" }, context);
		expect(await must(doc.write)("x", context)).toBe("write:x");
		await waitFor(() => expect([doc.state.value.kind, role(doc)]).toEqual(["live", "reader"]));
		await client.close(context);
		await server.close(context);
	});

	it("a call that committed answers its caller over the link through a denial, as on its host", async () => {
		const after = async (ctx: Ctx<TestPrincipal>) =>
			(await ctx.get(Access, {})).set({ who: "owner", mode: "none" }, ctx);
		const { server, client, set } = await overLink({ built: [], after });
		await set("write");
		const doc = await client.get(Doc, { id: "a" }, context);
		expect(await must(doc.write)("x", context)).toBe("write:x");
		await waitFor(() => expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } }));
		await client.close(context);
		await server.close(context);
	});

	it("a call still waiting for a call-window slot at a denial is rejected forbidden/revoked, as one in flight, and never sent", async () => {
		const server = createHost<TestPrincipal>({
			address: Server(),
			principal: { kind: "server" },
			callWindow: 1,
			onError: () => {},
		});
		const ran: string[] = [];
		const write = async (text: string) => {
			ran.push(text);
		};
		const facets = [
			{ name: "@test/access", facet: accessFacet() },
			{ name: "@test/doc", facet: docFacet({ built: [], gate: new Promise<void>(() => {}), write }) },
		];
		await server.load(facets, context);
		const client = createHost<TestPrincipal>({ onError: () => {} });
		await client.load([], context);
		const [a, b] = memoryLinkPair();
		server.accept(a, { principal: { kind: "owner" } }, context);
		client.connect(b, { principal: { kind: "server" } }, context);
		const access = await server.get(Access, {}, context);
		await access.set({ who: "owner", mode: "write" }, context);
		const doc = await client.get(Doc, { id: "a" }, context);
		const writer = { write: must(doc.write) };
		// The server announced a window of one call: the others wait at the consumer. The running call's answer frees
		// its slot, so the second is sent and crosses the `failed` on the wire; the third still waits when it arrives.
		const running = rejection(writer.write("running", context));
		const crossing = rejection(writer.write("crossing", context));
		const waiting = rejection(writer.write("waiting", context));
		await delivered();
		await access.set({ who: "owner", mode: "none" }, context);
		const revokedCall = { code: "forbidden", reason: "revoked", message: "test.doc(a): no access" };
		expect([told(await running), told(await crossing), told(await waiting)]).toEqual([
			revokedCall,
			revokedCall,
			revokedCall,
		]);
		await delivered();
		expect(ran).toEqual([]);
		// A call first made after the denial meets the denied reference: its plain `forbidden`.
		expect(told(await rejection(writer.write("late", context)))).toEqual({ code: "forbidden", message: "no access" });
		await client.close(context);
		await server.close(context);
	});

	it("a second reference joins a denied hold and shows the denial; both go live with the allow", async () => {
		const { server, client, set } = await overLink();
		const first = client.hold(Doc, { id: "a" }, context);
		await delivered();
		const second = client.hold(Doc, { id: "a" }, context);
		expect(second.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
		await set("read");
		await delivered();
		expect([first.state.value.kind, second.state.value.kind]).toEqual(["live", "live"]);
		// One wire hold: one object, one presence entry.
		expect(server.references(Doc).value.length).toBe(1);
		await client.close(context);
		await server.close(context);
	});

	it("host.revoke ends a denied principal's object: its admission's requests go with it", async () => {
		const decisions = instancesOf(Decision, "declare");
		const errors: HostError[] = [];
		const server = createHost<TestPrincipal, string>({
			address: Server(),
			principal: { kind: "server" },
			revokedBy: (principal) => (principal.kind === "owner" ? ["owner"] : []),
			onError: (error) => errors.push(error),
		});
		const facets = [
			{ name: "@test/access", facet: accessFacet() },
			{ name: "@test/doc", facet: docFacet({ built: [] }) },
		];
		await server.load(facets, context);
		const client = createHost<TestPrincipal>({ onError: () => {} });
		await client.load([], context);
		const [a, b] = memoryLinkPair();
		server.accept(a, { principal: { kind: "owner" } }, context);
		client.connect(b, { principal: { kind: "server" } }, context);
		const before = decisions.length;
		const doc = client.hold(Doc, { id: "a" }, context);
		await delivered();
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
		expect(server.activity.value.references).toBe(1);
		server.revoke("owner", context);
		await delivered();
		expect(server.activity.value.references).toBe(0);
		await expectCollected(...decisions.slice(before));
		expect(errors).toEqual([]);
		await client.close(context);
		await server.close(context);
	});

	// ERNDL-1289: a guard on the regrant path (another allowed value seals the attempt and admits afresh): what each
	// sealed attempt had goes once its successor's admission bound, so re-admissions never accumulate.
	it("a regrant releases the sealed attempt, its decision and its admission's reference: 20 keep one of each", async () => {
		const attempts = instancesOf(Attempt, "activate");
		const decisions = instancesOf(Decision, "declare");
		const { server, client, set } = await overLink();
		const admitted: WeakRef<object>[] = [];
		patchMethod(
			Decision.prototype,
			"get",
			(get) =>
				function <T extends Contract>(this: Decision, type: T, params: ParamsOf<T>) {
					const reference = get.bind(this)(type, params);
					admitted.push(new WeakRef(reference));
					return reference;
				},
		);
		try {
			await set("read");
			const first = { attempts: attempts.length, decisions: decisions.length };
			const doc = client.hold(Doc, { id: "a" }, context);
			await waitFor(() => expect(role(doc)).toBe("reader"));
			for (let regrant = 1; regrant <= 20; regrant++) {
				const mode = regrant % 2 === 1 ? "write" : "read";
				await set(mode);
				await waitFor(() => expect(role(doc)).toBe(mode === "write" ? "writer" : "reader"));
			}
			await delivered();
			const made = {
				attempts: attempts.slice(first.attempts),
				decisions: decisions.slice(first.decisions),
				references: admitted.splice(0),
			};
			expect([made.attempts.length, made.decisions.length, made.references.length]).toEqual([21, 21, 21]);
			await expectCollected(
				...made.attempts.slice(0, -1),
				...made.decisions.slice(0, -1),
				...made.references.slice(0, -1),
			);
			expect(
				[made.attempts, made.decisions, made.references].map((refs) => must(refs.at(-1)).deref()),
			).not.toContain(undefined);
			doc.release();
		} finally {
			await client.close(context);
			await server.close(context);
		}
	});
});

describe("a commit in flight at the cut", () => {
	it("stays durable; the sealed attempt publishes nothing after it", async () => {
		const store = await memoryStore();
		const errors: HostError[] = [];
		const h = createHost<TestPrincipal>({
			address: Server(),
			principal: { kind: "server" },
			store,
			onError: (error) => errors.push(error),
		});
		const write = async (text: string) => {
			await h.root(async (ctx) => (await ctx.get(Journal, {})).append(text, ctx), context);
		};
		await h.load(
			[
				{ name: "@test/access", facet: accessFacet() },
				{ name: "@test/doc", facet: docFacet({ built: [], write }) },
				{ name: "@test/journal", facet: journalFacet },
			],
			context,
		);
		const access = await h.get(Access, {}, context);
		await access.set({ who: "server", mode: "write" }, context);
		const doc = await h.get(Doc, { id: "a" }, context);
		const frames = changesOf(await doc.text.watch(context));
		const held = holdNextCommit(store);
		const writing = rejection(doc.write ? doc.write("kept", context) : Promise.resolve());
		await held.entered;
		// The cut, with the journal's commit admitted and its step running.
		await access.set({ who: "server", mode: "none" }, context);
		expect(told(await writing)).toMatchObject({ code: "forbidden", reason: "revoked" });
		held.release();
		await delivered();
		const journal = await h.get(Journal, {}, context);
		expect(await journal.has("kept", context)).toBe(1);
		// The handler ran on past the commit; its own change was refused, and the denied holder got the denial alone.
		expect(valuesOf(frames)).toEqual([{ failed: "no access" }]);
		await h.close(context);
		await store.close(context);
	});
});

describe("a commit in its step at another allowed value", () => {
	it("is past the seal fence: its call answers with its result", async () => {
		const store = await memoryStore();
		const h = createHost<TestPrincipal>({
			address: Server(),
			principal: { kind: "server" },
			store,
			onError: () => {},
		});
		const after = async (ctx: Ctx<TestPrincipal>) => (await ctx.get(Journal, {})).append("kept", ctx);
		await h.load(
			[
				{ name: "@test/access", facet: accessFacet() },
				{ name: "@test/doc", facet: docFacet({ built: [], after }) },
				{ name: "@test/journal", facet: journalFacet },
			],
			context,
		);
		const access = await h.get(Access, {}, context);
		await access.set({ who: "server", mode: "write" }, context);
		const doc = await h.get(Doc, { id: "a" }, context);
		const held = holdNextCommit(store);
		// The text it has: its one commit is the journal's.
		const writing = must(doc.write)("t", context);
		await held.entered;
		// Another person's change lowers this caller while the journal's commit is in its step.
		await access.set({ who: "server", mode: "read" }, context);
		held.release();
		expect(await writing).toBe("write:t");
		const journal = await h.get(Journal, {}, context);
		expect(await journal.has("kept", context)).toBe(1);
		await h.close(context);
		await store.close(context);
	});
});

describe("a call a readmission spared", () => {
	/** A host serving `Access` and a `Doc` whose `write` waits for `gate` after its own commit (`entered` then). */
	async function sparing(
		options: { closeTimeout?: number; reloadDrainTimeout?: number } = {},
		declare?: DocCode["declare"],
	) {
		const gate = deferred();
		const entered = deferred();
		const errors: HostError[] = [];
		const h = createHost<TestPrincipal>({
			address: Server(),
			principal: { kind: "server" },
			...options,
			onError: (error) => errors.push(error),
		});
		const access = { name: "@test/access", facet: accessFacet() };
		const after = async () => {
			entered.resolve();
			await gate.promise;
		};
		await h.load([access, { name: "@test/doc", facet: docFacet({ built: [], after, declare }) }], context);
		const store = await h.get(Access, {}, context);
		const set = (mode: string) => store.set({ who: "server", mode }, context);
		await set("write");
		const doc = await h.get(Doc, { id: "a" }, context);
		return { h, errors, gate, entered, set, doc, access };
	}

	it("can still be cancelled by its caller after its attempt's drain timed out", async () => {
		const { h, gate, entered, set, doc } = await sparing({ closeTimeout: 1 });
		const stop = withCancel(context);
		const answer = rejection(must(doc.write)("x", stop.context));
		await entered.promise;
		await set("read");
		// The successor goes live once the sealed attempt's drain gave up on the handler.
		await waitFor(() => expect([doc.state.value.kind, role(doc)]).toEqual(["live", "reader"]));
		stop.cancel(new Error("caller stopped"));
		expect(await answer).toMatchObject({ message: "caller stopped" });
		gate.resolve();
		await h.close(context);
	});

	it("is ended by its object's end while its answer is still owed", async () => {
		const { h, gate, entered, set, doc, access } = await sparing();
		const answer = rejection(must(doc.write)("x", context));
		await entered.promise;
		await set("read");
		await delivered();
		// Its type removed: the object ends, its references wait (they do not end the call).
		const reloading = h.reload([access], context);
		expect(told(await answer)).toMatchObject({ code: "released" });
		gate.resolve();
		await reloading;
		await h.close(context);
	});

	it.each([
		{ admission: "unchanged", readmitted: false },
		{ admission: "changed during the drain", readmitted: true },
	])("is ended by a reload's seal past the drain timeout with admission $admission", async ({ readmitted }) => {
		const { h, errors, gate, entered, set, doc, access } = await sparing({ reloadDrainTimeout: 250 });
		const answer = rejection(must(doc.write)("x", context));
		await entered.promise;
		await h.reload([access, { name: "@test/doc", facet: docFacet({ built: [] }) }], context);
		if (readmitted) {
			await set("read");
		}
		await waitFor(() => {
			expect(errors.map((error) => error.kind)).toContain("drain_timeout");
			expect(doc.state.value.kind).toBe("live");
		});
		expect(told(await answer)).toMatchObject({ code: "released" });
		gate.resolve();
		await h.close(context);
	});

	it("is ended when a routine's abort listener ends its object during a reload's restart, which starts nothing", async () => {
		// The readmitted (`read`) attempt has a routine whose abort listener releases the object's last hold.
		let release = () => {};
		const routineRuns = deferred();
		const releasesOnStop = (self: Self<TestPrincipal>, mode: string) => {
			if (mode !== "read") {
				return;
			}
			self.onLive(async (routine) => {
				await new Promise<void>((resolve) => {
					must(routine.abortSignal).addEventListener(
						"abort",
						() => {
							release();
							resolve();
						},
						{ once: true },
					);
					routineRuns.resolve();
				});
			});
		};
		const { h, gate, entered, set, doc, access } = await sparing({ closeTimeout: 1 }, releasesOnStop);
		release = () => doc.release();
		const answer = rejection(must(doc.write)("x", context));
		await entered.promise;
		await set("read");
		await routineRuns.promise;
		const natives: string[] = [];
		const next = docFacet({ built: [], opened: Promise.resolve(), natives });
		const report = await h.reload([access, { name: "@test/doc", facet: next }], context);
		// The spared call ends at the reload, before its fate; the fate finds the object ended by the listener.
		expect(told(await answer)).toMatchObject({ code: "released" });
		expect(report.objects).toEqual([{ object: "test.doc(a)", kind: "ended" }]);
		await delivered();
		expect(natives).toEqual([]);
		gate.resolve();
		await h.close(context);
	});

	/** A factory that breaks for the mode `read`: the successor a readmission to `read` admits fails. */
	const breaksOnRead = (_self: Self<TestPrincipal>, mode: string) => {
		if (mode === "read") {
			throw new Error("the new factory broke");
		}
	};

	it("answers through a denial its parked successor shows", async () => {
		const { h, gate, entered, set, doc } = await sparing();
		const answer = must(doc.write)("x", context);
		await entered.promise;
		// No decision: sealed, the successor parks on the source; then the source denies.
		await set("throw");
		await waitFor(() => expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } }));
		await set("none");
		await waitFor(() => expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } }));
		gate.resolve();
		expect(await answer).toBe("write:x");
		await h.close(context);
	});

	it("answers through a denial its failed object follows", async () => {
		const { h, gate, entered, set, doc } = await sparing({ closeTimeout: 1 }, breaksOnRead);
		const answer = must(doc.write)("x", context);
		await entered.promise;
		await set("read");
		await waitFor(() => expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } }));
		await set("none");
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
		gate.resolve();
		expect(await answer).toBe("write:x");
		await h.close(context);
	});

	it("is ended by a reload that retries its failed successor: new code replaces its own", async () => {
		const { h, gate, entered, set, doc, access } = await sparing({ closeTimeout: 1 }, breaksOnRead);
		const answer = rejection(must(doc.write)("x", context));
		await entered.promise;
		await set("read");
		await waitFor(() => expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } }));
		await h.reload([access, { name: "@test/doc", facet: docFacet({ built: [] }) }], context);
		await waitFor(() => expect(doc.state.value.kind).toBe("live"));
		expect(told(await answer)).toMatchObject({ code: "released" });
		gate.resolve();
		await h.close(context);
	});

	it("answers through a reload that retries its parked successor when it ends within its attempt's drain", async () => {
		const { h, gate, entered, set, doc, access } = await sparing();
		const answer = must(doc.write)("x", context);
		await entered.promise;
		await set("throw");
		await waitFor(() => expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } }));
		// The reload waits for no drain: it is done while the call still runs (this parked retry's report waits for no
		// dependency check that follows the old drain).
		await h.reload([access, { name: "@test/doc", facet: docFacet({ built: [] }) }], context);
		gate.resolve();
		expect(await answer).toBe("write:x");
		await h.close(context);
	});

	it("is retired when a readmission inside the reload's fate spares it: a routine's stop listener changes the source", async () => {
		const gate = deferred();
		const entered = deferred();
		const watching = deferred();
		const SourceMode = local("test.source-mode", { version: 1, params: {}, members: { mode: str() } });
		let switchMode = () => {};
		const source = {
			name: "@test/source",
			facet: defineFacet<TestPrincipal>((facet) =>
				facet.serve(SourceMode, (_, self) => {
					const mode = self.writable("write");
					switchMode = () => mode.set("read");
					return { mode: self.derive([mode], ([value]) => value) };
				}),
			),
		};
		// Both values grant the same: only the admission's value changes.
		const admit: Admit<typeof Doc, TestPrincipal> = (_params, _principal, self) =>
			self.derive([self.get(SourceMode, {}).mode], ([mode]) =>
				allow({ mode: mode === "write" ? "write" : "read", granted: ["writer"] }),
			);
		// Its routine's abort listener (a reload stops the routines first) moves the source, which readmits the object.
		const declare = (self: Self<TestPrincipal>) =>
			self.onLive(async (routine) => {
				await new Promise<void>((resolve) => {
					must(routine.abortSignal).addEventListener(
						"abort",
						() => {
							switchMode();
							resolve();
						},
						{ once: true },
					);
					watching.resolve();
				});
			});
		const after = async () => {
			entered.resolve();
			await gate.promise;
		};
		const built: string[] = [];
		const errors: HostError[] = [];
		const h = createHost<TestPrincipal>({
			address: Server(),
			principal: { kind: "server" },
			closeTimeout: 20,
			onError: (error) => errors.push(error),
		});
		const doc = { name: "@test/doc", facet: docFacet({ built: [], admit, declare, after }) };
		await h.load([source, doc], context);
		const held = await h.get(Doc, { id: "x" }, context);
		await watching.promise;
		const answer = rejection(must(held.write)("x", context));
		await entered.promise;
		await h.reload([source, { name: doc.name, facet: docFacet({ built, admit }) }], context);
		await waitFor(() => {
			expect(errors.map((error) => error.kind)).toContain("drain_timeout");
			expect(held.state.value.kind).toBe("live");
			expect(built).toContain("x:read");
		});
		expect(told(await answer)).toMatchObject({ code: "released" });
		gate.resolve();
		await h.close(context);
	});

	it("is ended by a reload that retries its parked successor once it outlasts its attempt's drain", async () => {
		const { h, errors, gate, entered, set, doc, access } = await sparing({ closeTimeout: 100 });
		const answer = rejection(must(doc.write)("x", context));
		await entered.promise;
		await set("throw");
		await waitFor(() => expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } }));
		await h.reload([access, { name: "@test/doc", facet: docFacet({ built: [] }) }], context);
		expect(told(await answer)).toMatchObject({ code: "released" });
		expect(errors.map((error) => error.kind)).toContain("drain_timeout");
		gate.resolve();
		await h.close(context);
	});

	it("is ended by a reload that restarts its live successor: it outlasted its own attempt's drain", async () => {
		// The successor goes live only once the sealed attempt's drain ended: here past `closeTimeout`.
		const { h, errors, gate, entered, set, doc, access } = await sparing({ closeTimeout: 1 });
		const answer = rejection(must(doc.write)("x", context));
		await entered.promise;
		await set("read");
		await waitFor(() => expect([doc.state.value.kind, role(doc)]).toEqual(["live", "reader"]));
		const reloading = h.reload([access, { name: "@test/doc", facet: docFacet({ built: [] }) }], context);
		expect(told(await answer)).toMatchObject({ code: "released" });
		expect(errors.map((error) => error.kind)).toContain("drain_timeout");
		gate.resolve();
		await reloading;
		await h.close(context);
	});

	it("holds its attempt until its answer: the successor's factory waits for it, then the attempt is collected", async () => {
		const gate = deferred();
		const entered = deferred();
		const built: string[] = [];
		let retired: WeakRef<object> | undefined;
		const declare = (self: Self<TestPrincipal>) => {
			retired ??= new WeakRef(self);
		};
		const after = async () => {
			entered.resolve();
			await gate.promise;
		};
		const { h, set } = await served({ built, declare, after }, { mode: "write" });
		const doc = await h.get(Doc, { id: "a" }, context);
		const answer = must(doc.write)("x", context);
		await entered.promise;
		await set("read");
		await delivered();
		expect([built, doc.state.value.kind]).toEqual([["a:write"], "loading"]);
		gate.resolve();
		expect(await answer).toBe("write:x");
		await waitFor(() => expect(role(doc)).toBe("reader"));
		expect(built).toEqual(["a:write", "a:read"]);
		await expectCollected(must(retired));
		await h.close(context);
	});

	describe.each([
		{ location: "on its host", wire: false },
		{ location: "over a link", wire: true },
	])("$location", ({ wire }) => {
		it.each(["its successor's factory failure", "its successor's live failure", "a later denial"] as const)(
			"answers through %s",
			async (then) => {
				const objects = instancesOf(ChordObject, "attempt");
				const server = createHost<TestPrincipal>({
					address: Server(),
					principal: { kind: "server" },
					closeTimeout: 1,
					onError: () => {},
				});
				const gate = deferred();
				const entered = deferred();
				const selves: Self<TestPrincipal>[] = [];
				const declare = (self: Self<TestPrincipal>, mode: string) => {
					selves.push(self);
					if (then === "its successor's factory failure" && mode === "read") {
						throw new Error("the new factory broke");
					}
				};
				const after = async () => {
					entered.resolve();
					await gate.promise;
				};
				await server.load(
					[
						{ name: "@test/access", facet: accessFacet() },
						{ name: "@test/doc", facet: docFacet({ built: [], declare, after }) },
					],
					context,
				);
				const client = wire ? createHost<TestPrincipal>({ onError: () => {} }) : undefined;
				if (client !== undefined) {
					await client.load([], context);
					const [a, b] = memoryLinkPair();
					server.accept(a, { principal: { kind: "owner" } }, context);
					client.connect(b, { principal: { kind: "server" } }, context);
				}
				const access = await server.get(Access, {}, context);
				const set = (mode: string) => access.set({ who: wire ? "owner" : "server", mode }, context);
				await set("write");
				const doc = await (client ?? server).get(Doc, { id: "a" }, context);
				const answer = must(doc.write)("x", context);
				await entered.promise;
				await set("read");
				await waitFor(() => {
					const observed = then === "its successor's factory failure" ? doc.state.value.kind : role(doc);
					expect(observed).toBe(then === "its successor's factory failure" ? "failed" : "reader");
				});
				if (then === "its successor's live failure") {
					failLive(objects, selves[1], new ChordError({ code: "unavailable", message: "the successor stopped" }));
				}
				if (then === "a later denial") {
					await set("none");
				}
				const cause = then === "a later denial" ? "denied" : "broken";
				await waitFor(() => expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: cause } }));
				gate.resolve();
				expect(await answer).toBe("write:x");
				await client?.close(context);
				await server.close(context);
			},
		);

		it("answers through a source that fails", async () => {
			const objects = instancesOf(ChordObject, "attempt");
			const gate = deferred();
			const entered = deferred();
			const selves: Self<TestPrincipal>[] = [];
			const after = async () => {
				entered.resolve();
				await gate.promise;
			};
			const hosts = await linked((facet) => {
				accessFacet({ selves }).setup(facet, { contribute: () => {} });
				docFacet({ built: [], after }).setup(facet, { contribute: () => {} });
			});
			const access = await hosts.server.get(Access, {}, context);
			await access.set({ who: wire ? "owner" : "server", mode: "write" }, context);
			const doc = await (wire ? hosts.client : hosts.server).get(Doc, { id: "a" }, context);
			const answer = must(doc.write)("x", context);
			await entered.promise;
			failLive(objects, selves[0], new ChordError({ code: "unavailable", message: "store offline" }));
			await waitFor(() => expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } }));
			gate.resolve();
			expect(await answer).toBe("write:x");
			await hosts.client.close(context);
			await hosts.server.close(context);
		});
	});
});

describe("an abort's first cause", () => {
	it("stays its cause: a transaction its own seal cut is not reported when its caller lets go later", async () => {
		let own: Self<TestPrincipal> | undefined;
		const entered = deferred();
		const gate = deferred();
		const finished = deferred();
		const after = async (ctx: Ctx<TestPrincipal>) => {
			try {
				await must(own).tx(async () => {
					entered.resolve();
					await gate.promise;
				}, ctx);
			} finally {
				finished.resolve();
			}
		};
		const declare = (self: Self<TestPrincipal>) => {
			own = self;
		};
		const { h, errors, set } = await served({ built: [], declare, after }, { mode: "write" });
		const doc = await h.get(Doc, { id: "a" }, context);
		// The text it has: no commit, so the readmission cuts the call and its open transaction.
		const answer = rejection(must(doc.write)("t", context));
		await entered.promise;
		await set("read");
		expect(told(await answer)).toMatchObject({ code: "unavailable" });
		// The caller lets go of the reference: its signal aborts after the seal's.
		doc.release();
		gate.resolve();
		await finished.promise;
		expect(errors.map((error) => error.kind)).not.toContain("transaction_cancelled");
		await h.close(context);
	});
});
