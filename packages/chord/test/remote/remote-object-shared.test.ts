// References sharing one wire hold: sharing, state changes, hot swap, seen members, events, cancellation, telemetry and GC.

import { InMemoryTelemetryContext } from "@earendil-works/pi-telemetry";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context, withCancel, withTelemetry } from "../../src/context/index.ts";
import { type Address, type Contract, hostKind, int, method, remote, str } from "../../src/contracts/index.ts";
import { ChordError, isChordError, PluginError } from "../../src/data/index.ts";
import { createHost, defineFacet, type FacetHost, type Host, type Reference } from "../../src/host/index.ts";
import { resolveWatchable } from "../../src/host/reference.ts";
import { memoryLinkPair } from "../../src/link/index.ts";
import { type FailedMember, jsonPart, type Message, type Part, wireError } from "../../src/link/internal.ts";
import { Path } from "../../src/remote/path.ts";
import { RemoteObject } from "../../src/remote/remote-object.ts";
import { constant } from "../../src/state/index.ts";
import type { Watchable } from "../../src/watch.ts";
import {
	bindHold,
	bindNext,
	changesOf,
	deferred,
	delivered,
	EDITOR,
	expectCollected,
	framesOf,
	grantOf,
	instancesOf,
	linked,
	MATCH_PLAYER,
	Match,
	must,
	Notes,
	PlacedNotes,
	partValue,
	pendingWatch,
	RawPeer,
	rawParent,
	rawProvider,
	rejection,
	relayed,
	Server,
	Session,
	serveNotes,
	statesOf,
	type TestPrincipal,
	testCodec,
	transported,
	valuesOf,
	waitLive,
	wireNames,
} from "../support.ts";
import { sendState, untilSignal } from "./remote-fixtures.ts";

function errorCode(error: unknown): string | undefined {
	if (isChordError(error)) {
		return error.code;
	}
	if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
		return error.code;
	}
	return undefined;
}

function taken(peer: RawPeer, kind: "hold" | "release" | "call" | "abort" | "retry"): number {
	const count = peer.received.filter((message) => message.kind === kind).length;
	peer.received.splice(0, peer.received.length, ...peer.received.filter((message) => message.kind !== kind));
	return count;
}

const Panel = remote("app.panel", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	state: { x: int(), y: int() },
	methods: { poke: method(str(), int()) },
	ticks: { wide: { gives: ["y", "poke"] } },
});

const WIDE = wireNames(Panel, ["wide"]);
const NARROW = wireNames(Panel);

function bindPanel(
	peer: RawPeer,
	hold: number,
	grant: "wide" | "narrow",
	values: { readonly x?: number; readonly y?: number },
	failure = "member threw",
): void {
	const names = grant === "wide" ? WIDE : NARROW;
	const members: { member: number; value: Part }[] = [];
	const failed: FailedMember[] = [];
	for (const [member, index] of Object.entries(names.state)) {
		const value = member === "x" ? values.x : values.y;
		if (value === undefined) {
			failed.push({ member: index, error: wireError(new PluginError("derive", failure)) });
		} else {
			members.push({ member: index, value: jsonPart(value) });
		}
	}
	peer.send({ kind: "bound", holds: [{ hold, granted: names.granted, members, failed }] });
}

function setX(peer: RawPeer, hold: number, x: number | undefined, grant: "wide" | "narrow" = "wide"): void {
	const member = must((grant === "wide" ? WIDE : NARROW).state.x, "Panel.x");
	if (x === undefined) {
		sendState(peer, hold, { failed: [{ member, error: wireError(new PluginError("derive", "x threw")) }] });
		return;
	}
	sendState(peer, hold, { members: [{ member, ops: jsonPart([["r", x]]) }] });
}

type Opened = { readonly opened?: unknown; readonly rejected?: string; readonly waiting?: string };

async function opened(member: Watchable<unknown>): Promise<Opened> {
	const watch = pendingWatch(member);
	await delivered();
	const result = watch.result();
	if (result !== "pending") {
		await watch.done;
		return result instanceof Error ? { rejected: result.message } : { opened: result };
	}
	let read: string;
	try {
		const current = member.value;
		read = `unexpected value: ${JSON.stringify(current)}`;
	} catch (error: unknown) {
		read = error instanceof Error ? error.message : String(error);
	}
	await watch.cancel();
	return { waiting: read };
}

const GenShape = remote("app.gen", {
	version: 1,
	params: {},
	hostAddress: () => Session({ id: "s1" }),
	state: { text: str() },
	methods: {},
});
const GEN = wireNames(GenShape);

function bindGen(peer: RawPeer, hold: number, text: string): void {
	const members = [{ member: must(GEN.state.text, "gen.text"), value: jsonPart(text) }];
	peer.send({ kind: "bound", holds: [{ hold, granted: GEN.granted, members, failed: [] }] });
}

function createGenerationPool() {
	const placing = new Map<number, string | (() => Address)>();
	const placements: number[] = [];
	const generation = (gen: number) => {
		const token = { gen };
		const Type = remote("app.gen", {
			version: 1,
			params: {},
			hostAddress: () => {
				placements.push(token.gen);
				const now = placing.get(token.gen) ?? "s1";
				return typeof now === "string" ? Session({ id: now }) : now();
			},
			state: { text: str() },
			methods: {},
		});
		return { Type, token: new WeakRef(token) };
	};
	return { placing, placements, generation };
}

async function sharedTooLarge(telemetry?: InMemoryTelemetryContext) {
	const pool = createGenerationPool();
	const { client, peer } = await rawProvider({ limits: { part: 64 }, telemetry });
	const [g0, g1] = [pool.generation(0), pool.generation(1)];
	const refs = [client.hold(g0.Type, {}, context), client.hold(g1.Type, {}, context)] as const;
	const { hold } = await peer.next("hold");
	bindGen(peer, hold, "x".repeat(100));
	await delivered();
	await peer.next("release");
	expect([pool.placements, taken(peer, "hold")]).toEqual([[0, 1], 0]);
	pool.placements.length = 0;
	return { client, peer, refs, first: g0.token, placing: pool.placing, placements: pool.placements };
}

async function retryAlone(
	peer: RawPeer,
	ref: Reference<Contract>,
	text: string,
): Promise<Extract<Message, { kind: "hold" }>> {
	ref.retry();
	const held = await peer.next("hold");
	bindGen(peer, held.hold, text);
	await waitLive(ref);
	return held;
}

describe('references sharing one wire hold (decision "References share one wire hold")', () => {
	const countMember = must(EDITOR.state.count, "Notes.count");
	const notesMember = must(EDITOR.state.notes, "Notes.notes");

	describe("sharing", () => {
		it("two holds of one remote object: one hold, one snapshot; the second is live at once; a commit reaches both", async () => {
			const { client, peer } = await rawProvider();
			const first = client.hold(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer, [{ text: "a" }]);
			await waitLive(first);
			const second = client.hold(Notes, { session: "S1" }, context);
			expect(second.state.value).toEqual({ kind: "live" });
			expect(second.count.value).toBe(1);
			expect(taken(peer, "hold")).toBe(0);
			const frames = [framesOf(await first.count.watch(context)), framesOf(await second.count.watch(context))];
			sendState(peer, hold, { members: [{ member: countMember, ops: jsonPart([["r", 2]]) }] });
			await delivered();
			expect(frames).toEqual([[[2, [["r", 2]]]], [[2, [["r", 2]]]]]);
			expect(first.notes.value).toBe(second.notes.value);
		});

		it("joins show the object's state: loading, failed transient (retryAt), live; failed waiting over the link and broken hold anew", async () => {
			const { client, peer } = await rawProvider();
			const first = client.hold(Notes, { session: "S1" }, context);
			const { hold } = await peer.next("hold");
			expect(client.hold(Notes, { session: "S1" }, context).state.value).toEqual({ kind: "loading" });
			const error = wireError(new PluginError("down", "down"));
			peer.send({ kind: "failed", hold, cause: { kind: "transient", error }, retryIn: 60_000 });
			await delivered();
			const transient = client.hold(Notes, { session: "S1" }, context);
			expect(transient.state.value).toMatchObject({ kind: "failed", cause: { kind: "transient" } });
			const transientState = transient.state.value;
			if (transientState.kind !== "failed") {
				throw new Error("expected failed state");
			}
			expect(transientState.retryAt).toBeGreaterThan(Date.now());
			peer.send({ kind: "loading", hold });
			bindHold(peer, hold);
			await delivered();
			expect(client.hold(Notes, { session: "S1" }, context).state.value).toEqual({ kind: "live" });
			expect(taken(peer, "hold")).toBe(0);
			peer.send({ kind: "failed", hold, cause: { kind: "waiting", error } });
			await delivered();
			client.hold(Notes, { session: "S1" }, context);
			expect((await peer.next("hold")).hold).toBe(1);
			peer.send({ kind: "failed", hold: 1, cause: { kind: "broken", error } });
			peer.send({ kind: "failed", hold, cause: { kind: "broken", error } });
			await delivered();
			client.hold(Notes, { session: "S1" }, context);
			expect((await peer.next("hold")).hold).toBe(2);
			expect(first.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } });
		});

		it("releasing one sends nothing and the other keeps receiving; the last sends one release; a reference after it holds anew, also in the same turn", async () => {
			const { client, peer } = await rawProvider();
			const first = client.hold(Notes, { session: "S1" }, context);
			const second = client.hold(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer);
			await waitLive(second);
			first.release();
			await delivered();
			expect(taken(peer, "release")).toBe(0);
			sendState(peer, hold, { members: [{ member: countMember, ops: jsonPart([["r", 5]]) }] });
			await delivered();
			expect(second.count.value).toBe(5);
			second.release();
			const third = client.hold(Notes, { session: "S1" }, context);
			await delivered();
			expect(peer.kinds().filter((kind) => kind === "release" || kind === "hold")).toEqual(["release", "hold"]);
			expect(third.state.value).toEqual({ kind: "loading" });
		});

		it("a getter timing out or aborted, before and after the object's first binding, releases only its own binding", async () => {
			const { client, peer } = await rawProvider();
			const kept = client.hold(Notes, { session: "S1" }, context);
			const { hold } = await peer.next("hold");
			const late = client.get(Notes, { session: "S1" }, context, { readyTimeout: 20 });
			const cancel = withCancel(context);
			const aborted = client.get(Notes, { session: "S1" }, cancel.context);
			cancel.cancel(new Error("gone"));
			expect(await rejection(aborted)).toMatchObject({ message: "gone" });
			expect(await rejection(late)).toMatchObject({ code: "unavailable" });
			bindHold(peer, hold);
			await waitLive(kept);
			const error = wireError(new PluginError("down", "down"));
			peer.send({ kind: "failed", hold, cause: { kind: "transient", error }, retryIn: 60_000 });
			await delivered();
			const again = client.get(Notes, { session: "S1" }, context, { readyTimeout: 20 });
			await rejection(again);
			await delivered();
			expect(taken(peer, "release")).toBe(0);
			expect(kept.state.value).toMatchObject({ kind: "failed" });
		});

		it("calls through two references are both answered; calls parked per reference go in order once live", async () => {
			const { client, peer } = await rawProvider();
			const first = client.hold(Notes, { session: "S1" }, context);
			const second = client.hold(Notes, { session: "S1" }, context);
			const parked = [
				must(first.add, "first.add")({ text: "a" }, context),
				must(second.add, "second.add")({ text: "b" }, context),
			];
			const hold = await bindNext(peer);
			const calls = [await peer.next("call"), await peer.next("call")];
			expect(calls.map(({ hold: held, args }) => [held, partValue(must(args, "call.args"))])).toEqual([
				[hold, { text: "a" }],
				[hold, { text: "b" }],
			]);
			for (const [index, { call }] of calls.entries()) {
				peer.send({ kind: "result", call, value: jsonPart(index + 1) });
			}
			expect(await Promise.all(parked)).toEqual([1, 2]);
		});
	});

	describe("state changes", () => {
		it("a rebind with another grant moves every binding in one batch; a member no longer granted fails for all", async () => {
			const { client, peer } = await rawProvider();
			const first = client.hold(Panel, {}, context);
			const second = client.hold(Panel, {}, context);
			const { hold } = await peer.next("hold");
			bindPanel(peer, hold, "wide", { x: 1, y: 2 });
			await waitLive(second);
			const firstY = must(first.y, "first.y");
			const secondY = must(second.y, "second.y");
			const calls = [changesOf(await firstY.watch(context)), changesOf(await secondY.watch(context))];
			peer.send({ kind: "loading", hold });
			bindPanel(peer, hold, "narrow", { x: 3 });
			await delivered();
			expect([grantOf(first), grantOf(second), first.y, second.y]).toEqual([[], [], undefined, undefined]);
			expect(calls.map((each) => each.map(({ kind }) => kind))).toEqual([["failed"], ["failed"]]);
			expect(() => secondY.value).toThrow('app.panel has not granted "y"');
		});

		it("gone and the host's close end every binding exactly once (watches, subscriptions and calls too); a later reference holds anew", async () => {
			const { client, peer } = await rawProvider();
			const first = client.hold(Notes, { session: "S1" }, context);
			const second = client.hold(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer);
			await waitLive(second);
			const watches = [await first.count.watch(context), await second.count.watch(context)];
			const call = rejection(must(second.add, "second.add")({ text: "a" }, context));
			await peer.next("call");
			const error = {
				kind: "chord",
				error: { code: "released", reason: "ended", message: "app.notes(S1): ended" },
			} as const;
			peer.send({ kind: "gone", hold, error });
			await delivered();
			expect([first.state.value.kind, second.state.value.kind]).toEqual(["ended", "ended"]);
			expect(await Promise.all(watches.map((watch) => watch.closed))).toEqual([
				{ kind: "ended" },
				{ kind: "ended" },
			]);
			expect(await call).toMatchObject({ code: "released", reason: "ended" });
			client.hold(Notes, { session: "S1" }, context);
			expect((await peer.next("hold")).hold).toBe(1);
			const third = client.hold(Notes, { session: "S2" }, context);
			const fourth = client.hold(Notes, { session: "S2" }, context);
			const waitThird = rejection(third.count.watch(context));
			const waitFourth = rejection(fourth.count.watch(context));
			await client.close(context);
			expect([third.state.value.kind, fourth.state.value.kind]).toEqual(["ended", "ended"]);
			expect(await waitThird).toMatchObject({ code: "released" });
			expect(await waitFourth).toMatchObject({ code: "released" });
		});

		it("a link drop: one re-hold, every binding live again", async () => {
			const { client, peer } = await rawProvider();
			const first = client.hold(Notes, { session: "S1" }, context);
			const second = client.hold(Notes, { session: "S1" }, context);
			await bindNext(peer);
			await waitLive(second);
			peer.close();
			await transported();
			expect([first.state.value.kind, second.state.value.kind]).toEqual(["loading", "loading"]);
			const next = await rawParent(client);
			await bindNext(next, [{ text: "b" }]);
			await waitLive(first);
			await waitLive(second);
			expect(taken(next, "hold")).toBe(0);
			expect(second.count.value).toBe(1);
		});

		it("failure and loading fan out to every binding: watch callbacks in batch order; a last release while the first binding is pending", async () => {
			const { client, peer } = await rawProvider();
			const first = client.hold(Notes, { session: "S1" }, context);
			const second = client.hold(Notes, { session: "S1" }, context);
			const { hold } = await peer.next("hold");
			first.release();
			second.release();
			await delivered();
			expect(taken(peer, "release")).toBe(1);
			const third = client.hold(Notes, { session: "S1" }, context);
			const fourth = client.hold(Notes, { session: "S1" }, context);
			const next = await bindNext(peer);
			expect(next).toBe(hold + 1);
			await waitLive(fourth);
			const order: string[] = [];
			for (const [name, ref] of [
				["third", third],
				["fourth", fourth],
			] as const) {
				(await ref.state.watch(context)).start(async (call) => {
					if (call.kind === "value") {
						order.push(`${name} ${call.value.kind}`);
					}
				});
			}
			const error = wireError(new PluginError("down", "down"));
			peer.send({ kind: "failed", hold: next, cause: { kind: "transient", error }, retryIn: 60_000 });
			await delivered();
			peer.send({ kind: "loading", hold: next });
			await delivered();
			expect(order).toEqual(["third failed", "fourth failed", "third loading", "fourth loading"]);
		});

		it("a broken object that recovers stays out of the table; ending it leaves the newer entry alone", async () => {
			const { client, peer } = await rawProvider();
			const a = client.hold(Notes, { session: "S1" }, context);
			const { hold } = await peer.next("hold");
			const error = wireError(new PluginError("down", "down"));
			peer.send({ kind: "failed", hold, cause: { kind: "broken", error } });
			await delivered();
			const c = client.hold(Notes, { session: "S1" }, context);
			const { hold: newer } = await peer.next("hold");
			a.retry();
			await peer.next("retry");
			peer.send({ kind: "loading", hold });
			bindHold(peer, hold);
			bindHold(peer, newer);
			await delivered();
			expect([a.state.value.kind, c.state.value.kind]).toEqual(["live", "live"]);
			a.release();
			await delivered();
			expect((await peer.next("release")).hold).toBe(hold);
			const d = client.hold(Notes, { session: "S1" }, context);
			expect([d.state.value.kind, taken(peer, "hold")]).toEqual(["live", 0]);
		});

		it("a refused hold's retry restarts it for every reference sharing it (accepted difference 8)", async () => {
			const { client, peer } = await rawProvider();
			const first = client.hold(Notes, { session: "S1" }, context);
			const second = client.hold(Notes, { session: "S1" }, context);
			const { hold } = await peer.next("hold");
			const error = wireError(new ChordError({ code: "unavailable", message: "not served" }));
			peer.send({ kind: "failed", hold, cause: { kind: "waiting", error } });
			await delivered();
			const states = [statesOf(await first.state.watch(context)), statesOf(await second.state.watch(context))];
			first.retry();
			expect(await peer.next("retry")).toMatchObject({ hold });
			peer.send({ kind: "loading", hold });
			peer.send({ kind: "failed", hold, cause: { kind: "waiting", error } });
			await delivered();
			expect(states).toEqual([
				["loading", "failed: not served"],
				["loading", "failed: not served"],
			]);
		});
	});

	describe("too_large/part and the retry alone", () => {
		function placedType() {
			const throws = { now: false };
			const Placed = remote("app.placed", {
				version: 1,
				params: {},
				hostAddress: () => {
					if (throws.now) {
						throw new Error("no address");
					}
					return Server();
				},
				state: { text: str() },
				methods: {},
			});
			const names = wireNames(Placed);
			const textMember = must(names.state.text, "Placed.text");
			const bindText = (peer: RawPeer, hold: number, text: string): void => {
				peer.send({
					kind: "bound",
					holds: [
						{
							hold,
							granted: names.granted,
							members: [{ member: textMember, value: jsonPart(text) }],
							failed: [],
						},
					],
				});
			};
			return { Placed, throws, textMember, bindText };
		}

		it("fails every binding broken; a new reference holds anew; a retry moves only its binding, keeping its last value", async () => {
			const { Placed, textMember, bindText } = placedType();
			const { client, peer } = await rawProvider({ limits: { part: 64 } });
			const a1 = client.hold(Placed, {}, context);
			const a2 = client.hold(Placed, {}, context);
			const { hold } = await peer.next("hold");
			bindText(peer, hold, "short");
			await waitLive(a2);
			const watch = changesOf(await a1.text.watch(context));
			sendState(peer, hold, { members: [{ member: textMember, ops: jsonPart([["r", "x".repeat(100)]]) }] });
			await delivered();
			expect(await peer.next("release")).toMatchObject({ hold });
			expect([a1.state.value, a2.state.value]).toMatchObject([
				{ kind: "failed", cause: { kind: "broken", error: { code: "too_large" } } },
				{ kind: "failed", cause: { kind: "broken", error: { code: "too_large" } } },
			]);
			const c = client.hold(Placed, {}, context);
			const held = await peer.next("hold");
			a1.retry();
			const retried = await peer.next("hold");
			expect(retried.hold).not.toBe(held.hold);
			expect([a1.state.value.kind, a2.state.value.kind, a1.text.value]).toEqual(["loading", "failed", "short"]);
			bindText(peer, retried.hold, "again");
			await waitLive(a1);
			await delivered();
			const seen = valuesOf(watch);
			expect(seen).toHaveLength(2);
			const firstSeen = seen[0];
			if (typeof firstSeen !== "object") {
				throw new Error("expected failed watch entry");
			}
			expect(firstSeen.failed).toContain("over the wire limit");
			expect(seen[1]).toBe("again");
			bindText(peer, held.hold, "c");
			await waitLive(c);
			const d = client.hold(Placed, {}, context);
			expect([d.state.value.kind, d.text.value, taken(peer, "hold")]).toEqual(["live", "c", 0]);
			a2.release();
			c.release();
			await delivered();
			expect(taken(peer, "release")).toBe(0);
			d.release();
			a1.release();
			await delivered();
			const releasedHolds = peer.received
				.flatMap((message) => (message.kind === "release" ? [message.hold] : []))
				.sort((left, right) => left - right);
			expect(releasedHolds).toEqual([held.hold, retried.hold].sort((left, right) => left - right));
		});

		it("a retry whose placement throws fails only that binding; the old object's last binding retrying ends it", async () => {
			const { Placed, throws, bindText } = placedType();
			const { client, peer } = await rawProvider({ limits: { part: 64 } });
			const a1 = client.hold(Placed, {}, context);
			const a2 = client.hold(Placed, {}, context);
			const { hold } = await peer.next("hold");
			bindText(peer, hold, "x".repeat(100));
			await delivered();
			await peer.next("release");
			throws.now = true;
			a1.retry();
			const a1State = a1.state.value;
			if (a1State.kind !== "failed") {
				throw new Error("expected failed state");
			}
			expect(a1State.cause.kind).toBe("broken");
			expect(a1State.cause.error.message).toContain("no address");
			expect(a2.state.value).toMatchObject({ kind: "failed", cause: { error: { code: "too_large" } } });
			throws.now = false;
			a2.retry();
			const { hold: again } = await peer.next("hold");
			bindText(peer, again, "ok");
			await waitLive(a2);
			a1.retry();
			expect((await peer.next("hold")).hold).toBe(again + 1);
		});
	});

	describe("a shared object keeps no consumer's contract (hot swap)", () => {
		it("the first generation's contract is collected while a joiner of the second keeps the hold", async () => {
			const pool = createGenerationPool();
			const { client, peer } = await rawProvider();
			const { second, first } = await (async () => {
				const g0 = pool.generation(0);
				const a = client.hold(g0.Type, {}, context);
				bindGen(peer, (await peer.next("hold")).hold, "one");
				await waitLive(a);
				const b = client.hold(pool.generation(1).Type, {}, context);
				expect([b.state.value.kind, taken(peer, "hold")]).toEqual(["live", 0]);
				a.release();
				return { second: b, first: g0.token };
			})();
			await delivered();
			await expectCollected(first);
			expect([second.state.value.kind, second.text.value, taken(peer, "release")]).toEqual(["live", "one", 0]);
			second.release();
		});

		it("the first generation retries alone and leaves: the old object keeps the second, not the first's contract", async () => {
			const { peer, refs, first, placements } = await sharedTooLarge();
			await (async () => {
				await retryAlone(peer, refs[0], "zero");
				expect([placements, refs[1].state.value.kind]).toEqual([[0], "failed"]);
				refs[0].release();
			})();
			await delivered();
			await expectCollected(first);
			placements.length = 0;
			await retryAlone(peer, refs[1], "one");
			expect([placements, refs[1].text.value]).toEqual([[1], "one"]);
			refs[1].release();
		});

		it("the second generation retries alone first: placed by its own contract, the first's collected once it leaves", async () => {
			const { peer, refs, first, placements } = await sharedTooLarge();
			await retryAlone(peer, refs[1], "one");
			expect([placements, refs[0].state.value.kind]).toEqual([[1], "failed"]);
			refs[0].release();
			await delivered();
			await expectCollected(first);
			expect([refs[1].state.value.kind, refs[1].text.value]).toEqual(["live", "one"]);
			refs[1].release();
		});

		it("a repeated retry alone places by the retrying reference's contract each time", async () => {
			const { peer, refs, first, placements } = await sharedTooLarge();
			refs[1].retry();
			bindGen(peer, (await peer.next("hold")).hold, "x".repeat(100));
			await delivered();
			await peer.next("release");
			expect([placements, refs[1].state.value.kind]).toEqual([[1], "failed"]);
			refs[0].release();
			await delivered();
			await expectCollected(first);
			placements.length = 0;
			await retryAlone(peer, refs[1], "one");
			expect([placements, refs[1].text.value]).toEqual([[1], "one"]);
			refs[1].release();
		});

		it("a retry whose placement computes another address holds there: its path and address from one placement", async () => {
			const { peer, refs, placing, placements } = await sharedTooLarge();
			placing.set(1, "s2");
			const moved = await retryAlone(peer, refs[1], "one");
			const stayed = await retryAlone(peer, refs[0], "zero");
			expect([moved.address, stayed.address, placements]).toEqual([
				{ kind: "session", params: { id: "s2" } },
				{ kind: "session", params: { id: "s1" } },
				[1, 0],
			]);
			for (const ref of refs) {
				ref.release();
			}
		});

		it("a placement that throws fails only its own generation's retry; the other's retry is placed by its own", async () => {
			const { peer, refs, first, placing, placements } = await sharedTooLarge();
			placing.set(0, () => {
				throw new Error("wrong placement");
			});
			await retryAlone(peer, refs[1], "one");
			expect(placements).toEqual([1]);
			refs[0].retry();
			const state0 = refs[0].state.value;
			if (state0.kind !== "failed") {
				throw new Error("expected failed state");
			}
			expect([placements, state0.cause.kind, refs[1].state.value.kind]).toEqual([[1, 0], "broken", "live"]);
			expect(state0.cause.error.message).toContain("wrong placement");
			refs[0].release();
			await delivered();
			await expectCollected(first);
			expect(refs[1].text.value).toBe("one");
			refs[1].release();
		});

		it("a private retry's hold span names the kind of the host its placement chose; a failed placement's the old one", async () => {
			const telemetry = new InMemoryTelemetryContext();
			const { peer, refs, placing } = await sharedTooLarge(telemetry);
			placing.set(1, () => {
				throw new Error("no address");
			});
			refs[1].retry();
			placing.set(1, () => Server());
			const moved = await retryAlone(peer, refs[1], "one");
			const holds = telemetry.getSpans().filter(({ name }) => name === "chord.hold");
			expect(moved.address).toEqual({ kind: "server", params: {} });
			expect(holds.slice(-2).map(({ attributes }) => attributes)).toMatchObject([
				{ "address.kind": "session", outcome: "failed" },
				{ "address.kind": "server", outcome: "bound" },
			]);
			for (const ref of refs) {
				ref.release();
			}
		});

		it.each(["while the other stays", "as the old object's last"] as const)(
			"a reference released while its retry's placement runs holds nothing (%s)",
			async (order) => {
				const { peer, refs, placing, placements } = await sharedTooLarge();
				if (order === "as the old object's last") {
					await retryAlone(peer, refs[1], "one");
					placements.length = 0;
				}
				placing.set(0, () => {
					refs[0].release();
					return Session({ id: "s1" });
				});
				refs[0].retry();
				await delivered();
				expect([placements, refs[0].state.value.kind, refs[1].state.value.kind, taken(peer, "hold")]).toEqual([
					[0],
					"ended",
					order === "as the old object's last" ? "live" : "failed",
					0,
				]);
				refs[1].release();
			},
		);

		it("a reference retried again while its retry's placement runs holds once, by the inner retry", async () => {
			const { peer, refs, placing, placements } = await sharedTooLarge();
			let nested = true;
			placing.set(0, () => {
				if (nested) {
					nested = false;
					refs[0].retry();
				}
				return Session({ id: "s1" });
			});
			refs[0].retry();
			const { hold } = await peer.next("hold");
			bindGen(peer, hold, "zero");
			await waitLive(refs[0]);
			await delivered();
			expect([placements, refs[0].text.value, refs[1].state.value.kind, taken(peer, "hold")]).toEqual([
				[0, 0],
				"zero",
				"failed",
				0,
			]);
			for (const ref of refs) {
				ref.release();
			}
		});
	});

	describe("a kept failure keeps no live stack (hot swap)", () => {
		const thrown: readonly [string, () => Error, string][] = [
			["a ChordError", () => new ChordError({ code: "unavailable", message: "no address now" }), "no address now"],
			[
				"an Error, kept as the cause of its ChordError",
				() => new Error("no address now"),
				"app.gen: no address now",
			],
			[
				"a ChordError with an Error as its cause",
				() => new ChordError({ code: "unavailable", message: "no address now" }, { cause: new Error("below") }),
				"no address now",
			],
		];

		const cases = thrown.flatMap(([what, make, message]) =>
			([0, 1] as const).map((which) => [what, which, make, message] as const),
		);

		it.each(cases)(
			"a retry whose placement throws %s keeps none of its frames (generation %i retries)",
			async (_what, which, make, message) => {
				const { refs, placing } = await sharedTooLarge();
				const scope = (() => {
					const captured = { thrown: 0 };
					placing.set(which, () => {
						captured.thrown++;
						throw make();
					});
					return new WeakRef(captured);
				})();
				const target = which === 0 ? refs[0] : refs[1];
				const other = which === 0 ? refs[1] : refs[0];
				target.retry();
				placing.delete(which);
				expect(target.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken", error: { message } } });
				expect(other.state.value.kind).toBe("failed");
				await expectCollected(scope);
				expect(target.state.value).toMatchObject({ cause: { error: { message } } });
				for (const ref of refs) {
					ref.release();
				}
			},
		);
	});

	describe("seen members", () => {
		it("a join to a live object with a failed member: no last value, its watch waits until a value arrives", async () => {
			const { client, peer } = await rawProvider();
			const a = client.hold(Panel, {}, context);
			const { hold } = await peer.next("hold");
			bindPanel(peer, hold, "wide", { x: 7, y: 1 });
			await waitLive(a);
			setX(peer, hold, undefined);
			await delivered();
			const b = client.hold(Panel, {}, context);
			expect([await opened(a.x), await opened(b.x)]).toEqual([{ opened: 7 }, { waiting: "x threw" }]);
			const waiting = b.x.watch(context);
			setX(peer, hold, 8);
			await delivered();
			const watch = await waiting;
			expect(watch.value).toBe(8);
			await watch.stop();
			expect(await opened(b.x)).toEqual({ opened: 8 });
		});

		it("a member not granted at the join: likewise, also across grants (missing, present, missing)", async () => {
			const { client, peer } = await rawProvider();
			const a = client.hold(Panel, {}, context);
			const { hold } = await peer.next("hold");
			bindPanel(peer, hold, "wide", { x: 1, y: 2 });
			await waitLive(a);
			const ay = must(a.y, "a.y");
			peer.send({ kind: "loading", hold });
			bindPanel(peer, hold, "narrow", { x: 3 });
			await delivered();
			const b = client.hold(Panel, {}, context);
			expect((await opened(ay)).opened).toBe(2);
			expect([a.y, b.y]).toEqual([undefined, undefined]);
			peer.send({ kind: "loading", hold });
			bindPanel(peer, hold, "wide", { x: 4, y: 5 });
			await delivered();
			const by = must(b.y, "b.y");
			peer.send({ kind: "loading", hold });
			bindPanel(peer, hold, "narrow", { x: 6 });
			await delivered();
			expect((await opened(by)).opened).toBe(5);
		});

		it("a join while loading sees nothing of before: the reconnect's snapshot with x failed has its watch wait; the old one starts at 7", async () => {
			const { client, peer } = await rawProvider();
			const a = client.hold(Panel, {}, context);
			bindPanel(peer, (await peer.next("hold")).hold, "wide", { x: 7, y: 1 });
			await waitLive(a);
			expect(a.x.value).toBe(7);
			peer.close();
			await transported();
			const b = client.hold(Panel, {}, context);
			const next = await rawParent(client);
			bindPanel(next, (await next.next("hold")).hold, "wide", { y: 2 });
			await waitLive(b);
			expect([await opened(a.x), await opened(b.x)]).toEqual([{ opened: 7 }, { waiting: "member threw" }]);
		});

		it("failed, then good, then failed again before the joiner's first read: the joiner keeps that value as its own", async () => {
			const { client, peer } = await rawProvider();
			const a = client.hold(Panel, {}, context);
			const { hold } = await peer.next("hold");
			bindPanel(peer, hold, "wide", { x: 7, y: 1 });
			await waitLive(a);
			setX(peer, hold, undefined);
			await delivered();
			const b = client.hold(Panel, {}, context);
			setX(peer, hold, 9);
			setX(peer, hold, undefined);
			await delivered();
			expect(await opened(b.x)).toEqual({ opened: 9 });
		});

		it("unseen members and own last values survive the retry alone after too_large/part", async () => {
			const { client, peer } = await rawProvider({ limits: { part: 64 } });
			const a = client.hold(Panel, {}, context);
			const { hold } = await peer.next("hold");
			bindPanel(peer, hold, "wide", { x: 7, y: 1 });
			await waitLive(a);
			setX(peer, hold, undefined);
			await delivered();
			const b = client.hold(Panel, {}, context);
			expect((await opened(must(b.y, "b.y"))).opened).toBe(1);
			const yMember = must(WIDE.state.y, "Panel.y");
			sendState(peer, hold, { members: [{ member: yMember, ops: jsonPart([["r", "y".repeat(100)]]) }] });
			await delivered();
			await peer.next("release");
			b.retry();
			const { hold: own } = await peer.next("hold");
			bindPanel(peer, own, "wide", { y: 2 });
			await waitLive(b);
			expect(await opened(b.x)).toEqual({ waiting: "member threw" });
			setX(peer, own, 3);
			setX(peer, own, undefined);
			await delivered();
			expect(await opened(b.x)).toEqual({ opened: 3 });
		});
	});

	describe("the accepted differences", () => {
		it("presence and activity at the provider: one entry and count per hold; a non-final release changes neither", async () => {
			const { server, client } = await linked((h) => {
				serveNotes(h);
			});
			const listed = (): number => server.references(Notes).value.length;
			const a = await client.get(Notes, { session: "S1" }, context);
			const b = await client.get(Notes, { session: "S1" }, context);
			const other = await client.get(Notes, { session: "S2" }, context);
			await transported();
			expect([listed(), server.activity.value.references]).toEqual([2, 2]);
			a.release();
			await transported();
			expect([listed(), server.activity.value.references]).toEqual([2, 2]);
			b.release();
			other.release();
			await transported();
			expect([listed(), server.activity.value.references]).toEqual([0, 0]);
		});

		it("a commit in transit: a joiner first reads the replica, then gets the commit", async () => {
			const { client, peer } = await rawProvider();
			const a = client.hold(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer, [{ text: "a" }]);
			await waitLive(a);
			sendState(peer, hold, { members: [{ member: countMember, ops: jsonPart([["r", 2]]) }] });
			const b = client.hold(Notes, { session: "S1" }, context);
			expect(b.count.value).toBe(1);
			await delivered();
			expect(b.count.value).toBe(2);
		});

		it("part limits apply to received parts: a value grown past the limit by deltas does not fail a joiner; an oversized call result fails only its call", async () => {
			const { client, peer } = await rawProvider({ limits: { part: 64 } });
			const a = client.hold(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer);
			await waitLive(a);
			for (let n = 0; n < 6; n++) {
				const ops = jsonPart([["p", [], n, 0, [{ text: "0123456789" }]]]);
				sendState(peer, hold, { members: [{ member: notesMember, ops }] });
			}
			await delivered();
			expect(JSON.stringify(a.notes.value).length).toBeGreaterThan(64);
			const b = client.hold(Notes, { session: "S1" }, context);
			expect(b.state.value).toEqual({ kind: "live" });
			const calling = rejection(must(b.add, "b.add")({ text: "x" }, context));
			const { call } = await peer.next("call");
			peer.send({ kind: "result", call, value: jsonPart("y".repeat(100)) });
			expect(await calling).toMatchObject({ code: "too_large" });
			expect([a.state.value.kind, b.state.value.kind]).toEqual(["live", "live"]);
		});

		it("watch callbacks of one shared commit run in subscription order, not hold order (accepted difference 9)", async () => {
			const { client, peer } = await rawProvider();
			const a = client.hold(Notes, { session: "S1" }, context);
			const b = client.hold(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer);
			await waitLive(b);
			const order: string[] = [];
			(await b.count.watch(context)).start(async () => {
				order.push("b");
			});
			(await a.count.watch(context)).start(async () => {
				order.push("a");
			});
			sendState(peer, hold, { members: [{ member: countMember, ops: jsonPart([["r", 4]]) }] });
			await delivered();
			expect(order).toEqual(["b", "a"]);
		});

		it("a joining getter makes no hold and no window turn: it resolves with the replica at once", async () => {
			const { client, peer } = await rawProvider();
			const a = await (async () => {
				const getting = client.get(Notes, { session: "S1" }, context);
				await bindNext(peer, [{ text: "a" }]);
				return getting;
			})();
			const b = await client.get(Notes, { session: "S1" }, context);
			expect([b.count.value, taken(peer, "hold")]).toEqual([1, 0]);
			expect(a.notes.value).toBe(b.notes.value);
		});
	});

	describe("events", () => {
		const PLAYER = wireNames(Match, MATCH_PLAYER);
		const scoreMember = must(PLAYER.state.score, "Match.score");
		const paddleEvent = must(PLAYER.events.paddle, "Match.paddle");

		const paddle = (peer: RawPeer, hold: number, ...ys: number[]): void => {
			peer.send({
				kind: "event",
				events: ys.map((y) => ({ hold, member: paddleEvent, at: 1, value: jsonPart({ y }) })),
			});
		};

		const match = async () => {
			const { client, peer } = await rawProvider();
			const a = client.hold(Match, { id: 1 }, context);
			const { hold } = await peer.next("hold");
			peer.send({
				kind: "bound",
				holds: [
					{ hold, granted: PLAYER.granted, members: [{ member: scoreMember, value: jsonPart(0) }], failed: [] },
				],
			});
			await waitLive(a);
			return { client, peer, hold, a };
		};

		it("a subscription survives its reference's retry alone after too_large/part: the private hold's events reach it", async () => {
			const { client, peer } = await rawProvider({ limits: { part: 64 } });
			const a1 = client.hold(Match, { id: 1 }, context);
			const a2 = client.hold(Match, { id: 1 }, context);
			const { hold } = await peer.next("hold");
			const bound = (id: number): void => {
				peer.send({
					kind: "bound",
					holds: [
						{
							hold: id,
							granted: PLAYER.granted,
							members: [{ member: scoreMember, value: jsonPart(0) }],
							failed: [],
						},
					],
				});
			};
			bound(hold);
			await waitLive(a1);
			const heard: string[] = [];
			await must(a1.paddle, "a1.paddle").on(({ value }) => {
				heard.push(`a1:${value.y}`);
			}, context);
			await must(a2.paddle, "a2.paddle").on(({ value }) => {
				heard.push(`a2:${value.y}`);
			}, context);
			sendState(peer, hold, { members: [{ member: scoreMember, ops: jsonPart([["r", "x".repeat(100)]]) }] });
			await delivered();
			await peer.next("release");
			a1.retry();
			const { hold: own } = await peer.next("hold");
			bound(own);
			await waitLive(a1);
			paddle(peer, own, 1);
			paddle(peer, hold, 2);
			await delivered();
			expect([heard, a2.state.value.kind]).toEqual([["a1:1"], "failed"]);
		});

		it.each(["gone", "the host's close", "revocation"] as const)(
			"%s ends every reference sharing the hold once: its watches, event subscriptions and running calls",
			async (terminal) => {
				const client = createHost<TestPrincipal>({
					revokedBy: (principal) => (principal.kind === "guest" ? [principal.session] : []),
					onError: () => {},
				});
				await client.load([], context);
				const peer = await rawParent(client);
				const refs: Reference<typeof Match>[] = [];
				const ready = deferred();
				const scope = client
					.root(
						async (ctx) => {
							for (let n = 0; n < 2; n++) {
								refs.push(await ctx.get(Match, { id: 1 }));
							}
							ready.resolve();
							await new Promise(() => {});
						},
						context,
						{ principal: { kind: "guest", session: "S1" } },
					)
					.catch(() => {});
				const { hold } = await peer.next("hold");
				peer.send({
					kind: "bound",
					holds: [
						{ hold, granted: PLAYER.granted, members: [{ member: scoreMember, value: jsonPart(0) }], failed: [] },
					],
				});
				await ready.promise;
				const states = await Promise.all(refs.map(async (ref) => statesOf(await ref.state.watch(context))));
				const watches = await Promise.all(refs.map((ref) => ref.score.watch(context)));
				const heard: string[] = [];
				const paddles = refs.map((ref) => must(ref.paddle, "ref.paddle"));
				for (const [index, member] of paddles.entries()) {
					await member.on(({ value }) => {
						heard.push(`${index}:${value.y}`);
					}, context);
				}
				const calls = refs.map((ref) => rejection(must(ref.bump, "ref.bump")(context)));
				await peer.next("call");
				await peer.next("call");
				paddle(peer, hold, 1);
				await delivered();
				expect(heard).toEqual(["0:1", "1:1"]);
				if (terminal === "gone") {
					const error = { kind: "chord", error: { code: "released", reason: "ended", message: "ended" } } as const;
					peer.send({ kind: "gone", hold, error });
					await delivered();
				} else if (terminal === "revocation") {
					client.revoke("S1", context);
				} else {
					await client.close(context);
				}
				const code = terminal === "revocation" ? "forbidden" : "released";
				expect([refs.map((ref) => ref.state.value.kind), states]).toEqual([
					["ended", "ended"],
					[[], []],
				]);
				expect(await Promise.all(watches.map((watch) => watch.closed))).toEqual([
					{ kind: "ended" },
					{ kind: "ended" },
				]);
				const called = terminal === "the host's close" ? "unavailable" : code;
				expect((await Promise.all(calls)).map((error) => errorCode(error))).toEqual([called, called]);
				expect(refs.map((ref, index) => [ref.score.value, ref.paddle === paddles[index]])).toEqual([
					[0, true],
					[0, true],
				]);
				expect(await rejection(must(paddles[0], "paddles[0]").on(() => {}, context))).toMatchObject({ code });
				if (!peer.closed) {
					paddle(peer, hold, 2);
				}
				await delivered();
				expect(heard).toEqual(["0:1", "1:1"]);
				await client.close(context);
				await scope;
			},
		);

		it("two references subscribed to one member each get every event once; stopping one leaves the other's", async () => {
			const { client, peer, hold, a } = await match();
			const b = client.hold(Match, { id: 1 }, context);
			const seen: string[] = [];
			const stopA = await must(a.paddle, "a.paddle").on(({ value }) => {
				seen.push(`a${value.y}`);
			}, context);
			await must(b.paddle, "b.paddle").on(({ value }) => {
				seen.push(`b${value.y}`);
			}, context);
			paddle(peer, hold, 1);
			await delivered();
			stopA.stop();
			paddle(peer, hold, 2);
			await delivered();
			expect(seen).toEqual(["a1", "b1", "b2"]);
		});

		it("an event in transit when a reference joins reaches it; one queued for the host's flush before it bound does not", async () => {
			const { client, peer, hold, a } = await match();
			const seen: string[] = [];
			paddle(peer, hold, 1);
			const b = client.hold(Match, { id: 1 }, context);
			await must(b.paddle, "b.paddle").on(({ value }) => {
				seen.push(`b${value.y}`);
			}, context);
			await delivered();
			expect(seen).toEqual(["b1"]);
			let c: Reference<typeof Match> | undefined;
			const pendingSub: Promise<unknown>[] = [];
			await must(a.paddle, "a.paddle").on(({ value }) => {
				if (value.y !== 2 || c !== undefined) {
					return;
				}
				c = client.hold(Match, { id: 1 }, context);
				pendingSub.push(
					must(c.paddle, "c.paddle").on(({ value: later }) => {
						seen.push(`c${later.y}`);
					}, context),
				);
			}, context);
			paddle(peer, hold, 2, 3);
			await delivered();
			await Promise.all(pendingSub);
			paddle(peer, hold, 4);
			await delivered();
			expect(seen).toEqual(["b1", "b2", "b3", "b4", "c4"]);
		});

		it("a binding's event cutoff stays when another binding joins", async () => {
			const { client, peer, hold, a } = await match();
			const seen: number[] = [];
			await must(a.paddle, "a.paddle").on(({ value }) => {
				seen.push(value.y);
			}, context);
			paddle(peer, hold, 1);
			client.hold(Match, { id: 1 }, context);
			await delivered();
			expect(seen).toEqual([1]);
		});
	});

	describe("cancellation (accepted difference 4)", () => {
		it("a non-final release: the caller gets released, the provider's handler aborted, a sibling's call survives; the last release: released", async () => {
			let probe: ReturnType<typeof serveNotes> | undefined;
			const { client } = await linked((h) => {
				probe = serveNotes(h);
			});
			const a = await client.get(Notes, { session: "S1" }, context);
			const b = await client.get(Notes, { session: "S1" }, context);
			const aCall = rejection(a.wait(context));
			const bCall = rejection(b.wait(context));
			await transported();
			const recorded = must(probe, "probe");
			expect(recorded.waits).toHaveLength(2);
			a.release();
			expect(await aCall).toMatchObject({ code: "released" });
			await transported();
			expect(recorded.waits.map((ctx) => errorCode(ctx.abortSignal?.reason))).toEqual(["aborted", undefined]);
			b.release();
			expect(await bCall).toMatchObject({ code: "released" });
			await transported();
			expect(errorCode(must(recorded.waits[1], "waits[1]").abortSignal?.reason)).toBe("released");
		});

		const Waiter = remote("app.waiter", {
			version: 1,
			params: { session: str() },
			hostAddress: ({ session }) => Session({ id: session }),
			state: { n: int() },
			methods: { wait: method(str()) },
		});

		const serveWaiter = (h: FacetHost<TestPrincipal>, seen: string[]): void => {
			h.serve(Waiter, () => ({
				n: constant(0),
				wait: async (tag, ctx) => {
					seen.push(tag);
					await untilSignal(ctx.abortSignal);
					return null;
				},
			}));
		};

		it("through a relay with an upstream window of 1 (A1 running, A2 and B1 queued there): the worker sees A1 and B1, never A2", async () => {
			const seen: string[] = [];
			const { tab } = await relayed({ workerCallWindow: 1, worker: (h) => serveWaiter(h, seen) });
			const a = await tab.get(Waiter, { session: "S1" }, context);
			const b = await tab.get(Waiter, { session: "S1" }, context);
			const calls = [rejection(a.wait("A1", context)), rejection(a.wait("A2", context))];
			const sibling = rejection(b.wait("B1", context));
			await transported();
			expect(seen).toEqual(["A1"]);
			a.release();
			await Promise.all(calls);
			await transported();
			expect(seen).toEqual(["A1", "B1"]);
			b.release();
			expect(await sibling).toMatchObject({ code: "released" });
		});

		it("through two relays with upstream windows 2 and 1, owners interleaved: the provider never sees the released owner's queued call", async () => {
			const Deep = hostKind("deep");
			const DeepWaiter = remote("app.deep-waiter", {
				version: 1,
				params: {},
				hostAddress: () => Deep(),
				state: { n: int() },
				methods: { wait: method(str()) },
			});
			const seen: string[] = [];
			const provider = createHost<TestPrincipal>({
				address: Deep(),
				principal: { kind: "server" },
				callWindow: 1,
				onError: () => {},
			});
			await provider.load(
				[
					{
						name: "@test/deep",
						facet: defineFacet<TestPrincipal>((h) =>
							h.serve(DeepWaiter, () => ({
								n: constant(0),
								wait: async (tag, ctx) => {
									seen.push(tag);
									await untilSignal(ctx.abortSignal);
									return null;
								},
							})),
						),
					},
				],
				context,
			);
			const relay = async (upstream: Host<TestPrincipal>, callWindow: number) => {
				const host = createHost<TestPrincipal>({
					address: Server(),
					principal: { kind: "server" },
					callWindow,
					onError: () => {},
				});
				host.route(
					Deep,
					{
						authorize: () => true,
						resolve: async () => {
							const [near, far] = memoryLinkPair();
							upstream.connect(far, { principal: { kind: "server" }, codec: testCodec() }, context);
							return { link: near, principal: { kind: "server" } as const, codec: testCodec() };
						},
					},
					context,
				);
				await host.load([], context);
				return host;
			};
			const inner = await relay(provider, 2);
			const outer = await relay(inner, 2);
			const tab = createHost<TestPrincipal>({ onError: () => {} });
			await tab.load([], context);
			const [near, far] = memoryLinkPair();
			outer.accept(far, { principal: { kind: "owner" }, codec: testCodec() }, context);
			tab.connect(near, { principal: { kind: "server" }, codec: testCodec() }, context);
			const a = await tab.get(DeepWaiter, {}, context);
			const b = await tab.get(DeepWaiter, {}, context);
			const calls = [
				rejection(a.wait("A1", context)),
				rejection(a.wait("A2", context)),
				rejection(b.wait("B1", context)),
				rejection(b.wait("B2", context)),
			];
			for (let i = 0; i < 6; i++) {
				await transported();
			}
			expect(seen).toEqual(["A1"]);
			a.release();
			for (let i = 0; i < 6; i++) {
				await transported();
			}
			expect(seen).toEqual(["A1", "B1"]);
			b.release();
			expect((await Promise.all(calls)).map((error) => errorCode(error))).toEqual([
				"released",
				"released",
				"released",
				"released",
			]);
			for (let i = 0; i < 6; i++) {
				await transported();
			}
			expect(seen).toEqual(["A1", "B1"]);
			for (const host of [tab, outer, inner, provider]) {
				await host.close(context);
			}
		});
	});

	describe("admission (accepted difference 2)", () => {
		it("a relay's authorize turned false after A is held: B joins with no hold upstream and no authorization", async () => {
			let allowed = true;
			let asked = 0;
			const { tab, server } = await relayed({
				authorize: () => {
					asked++;
					return allowed;
				},
			});
			const a = await tab.get(PlacedNotes, { session: "S1" }, context);
			await transported();
			const holds = server.activity.value.references;
			allowed = false;
			const before = asked;
			const b = await tab.get(PlacedNotes, { session: "S1" }, context);
			await transported();
			expect([asked - before, b.state.value.kind, server.activity.value.references]).toEqual([0, "live", holds]);
			expect(a.state.value.kind).toBe("live");
		});
	});

	describe("cost", () => {
		it("two references, one hold: one encode per commit", async () => {
			const telemetry = new InMemoryTelemetryContext();
			const { client } = await linked(
				(h) => {
					serveNotes(h);
				},
				{ telemetry },
			);
			const a = await client.get(Notes, { session: "S1" }, context);
			const b = await client.get(Notes, { session: "S1" }, context);
			await transported();
			const encodes = () =>
				telemetry
					.getMetrics()
					.filter(({ name }) => name === "chord.link.encodes")
					.reduce((sum, { value }) => sum + value, 0);
			const before = encodes();
			await must(a.add, "a.add")({ text: "x" }, context);
			await must(b.add, "b.add")({ text: "y" }, context);
			await transported();
			expect(encodes() - before).toBe(2);
			expect([a.count.value, b.count.value]).toEqual([2, 2]);
		});
	});

	describe("telemetry", () => {
		it("the shared hold is a root linked to its first getter; a joining getter links to it while open; an untraced first getter gives a root without a link", async () => {
			const telemetry = new InMemoryTelemetryContext();
			const { client, peer } = await rawProvider({ telemetry });
			await telemetry.startSpan({ name: "first" }, async (span) => {
				client.hold(Notes, { session: "S1" }, withTelemetry(span, context));
			});
			await telemetry.startSpan({ name: "second" }, async (span) => {
				client.hold(Notes, { session: "S1" }, withTelemetry(span, context));
			});
			client.hold(Notes, { session: "S2" }, context);
			await telemetry.startSpan({ name: "third" }, async (span) => {
				client.hold(Notes, { session: "S2" }, withTelemetry(span, context));
			});
			await bindNext(peer);
			await bindNext(peer);
			await delivered();
			const spans = telemetry.getSpans();
			const named = (name: string) => spans.filter((span) => span.name === name);
			const [s1, s2] = named("chord.hold");
			const holdS1 = must(s1, "s1");
			const holdS2 = must(s2, "s2");
			const first = must(named("first")[0], "first");
			const second = must(named("second")[0], "second");
			const third = must(named("third")[0], "third");
			expect([holdS1.parentId, holdS2.parentId]).toEqual([null, null]);
			expect(holdS1.links.map(({ context: carrier }) => carrier)).toEqual([first.context]);
			expect(holdS2.links).toEqual([]);
			expect(second.links.map(({ context: carrier }) => carrier)).toEqual([holdS1.context]);
			expect(third.links.map(({ context: carrier }) => carrier)).toEqual([holdS2.context]);
		});

		it("a re-hold is a fresh root linked to the first hold's, also when the first getter was untraced; the NOOP adapter records none", async () => {
			const telemetry = new InMemoryTelemetryContext();
			const { client, peer } = await rawProvider({ telemetry });
			const held = client.hold(Notes, { session: "S1" }, context);
			await bindNext(peer);
			await waitLive(held);
			peer.close();
			await transported();
			await bindNext(await rawParent(client));
			await delivered();
			const [firstSpan, againSpan] = telemetry.getSpans().filter((span) => span.name === "chord.hold");
			const first = must(firstSpan, "first");
			const again = must(againSpan, "again");
			expect([first.parentId, again.parentId, again.links.map(({ context: carrier }) => carrier)]).toEqual([
				null,
				null,
				[first.context],
			]);
			const untraced = await rawProvider();
			await telemetry.startSpan({ name: "getter" }, async (span) => {
				untraced.client.hold(Notes, { session: "S1" }, withTelemetry(span, context));
			});
			expect((await untraced.peer.next("hold")).trace).toBeUndefined();
		});
	});

	describe("GC", () => {
		const objects = instancesOf(RemoteObject, "attach");
		const paths = instancesOf(Path, "attach");

		it("no remote object stays after its last release while the path lives; a released reference kept by the app keeps none", async () => {
			const { server, client } = await linked((h) => {
				serveNotes(h);
			});
			const { kept, refs } = await (async () => {
				const made = objects.length;
				const a = await client.get(Notes, { session: "S1" }, context);
				const b = await client.get(Notes, { session: "S1" }, context);
				const tracked = objects.slice(made);
				expect(tracked).toHaveLength(1);
				a.release();
				b.release();
				await transported();
				return { kept: [a, b], refs: tracked };
			})();
			await expectCollected(...refs);
			expect([kept, server, client]).toBeDefined();
		});

		it("a released reference (its calls cancelled, its watches) is not kept by a live sibling, its object or its link", async () => {
			let probe: ReturnType<typeof serveNotes> | undefined;
			const { server, client } = await linked((h) => {
				probe = serveNotes(h);
			});
			const b = await client.get(Notes, { session: "S1" }, context);
			const refs = await (async () => {
				const a = await client.get(Notes, { session: "S1" }, context);
				const call = rejection(a.wait(context));
				(await a.count.watch(context)).start(async () => {});
				await transported();
				const tracked = [new WeakRef(a), new WeakRef(must(resolveWatchable(a.count), "count watchable"))];
				a.release();
				await call;
				return tracked;
			})();
			await transported();
			await expectCollected(...refs);
			expect([b.state.value.kind, probe, server]).toEqual(["live", probe, server]);
		});

		it("a released joiner with queued calls and unseen members is kept by no queue, call record or sibling", async () => {
			const client = createHost<TestPrincipal>({ onError: () => {} });
			await client.load([], context);
			const [near, far] = memoryLinkPair();
			client.connect(near, { principal: { kind: "server" }, codec: testCodec() }, context);
			const peer = new RawPeer(far, { calls: 1 });
			await peer.next("hello");
			const b = client.hold(Panel, {}, context);
			const { hold } = await peer.next("hold");
			bindPanel(peer, hold, "wide", { x: 7, y: 1 });
			await waitLive(b);
			setX(peer, hold, undefined);
			await delivered();
			const sibling = must(b.poke, "b.poke")("B1", context);
			const refs = await (async () => {
				const a = client.hold(Panel, {}, context);
				expect(await opened(a.x)).toEqual({ waiting: "x threw" });
				const poke = must(a.poke, "a.poke");
				const queued = [rejection(poke("A1", context)), rejection(poke("A2", context))];
				const tracked = [new WeakRef(a), new WeakRef(must(resolveWatchable(a.x), "a.x watchable"))];
				a.release();
				await Promise.all(queued);
				return tracked;
			})();
			await transported();
			await expectCollected(...refs);
			const { call } = await peer.next("call");
			peer.send({ kind: "result", call, value: jsonPart(1) });
			expect([await sibling, b.state.value.kind, taken(peer, "call")]).toEqual([1, "live", 0]);
		});

		it("after a retry alone, the old object keeps neither the moved binding nor the private object's forked replicas", async () => {
			const { client, peer } = await rawProvider({ limits: { part: 64 } });
			const kept = client.hold(Notes, { session: "S1" }, context);
			const refs = await (async () => {
				const moved = client.hold(Notes, { session: "S1" }, context);
				const hold = await bindNext(peer);
				await waitLive(moved);
				sendState(peer, hold, {
					members: [{ member: notesMember, ops: jsonPart([["r", [{ text: "x".repeat(100) }]]]) }],
				});
				await delivered();
				await peer.next("release");
				moved.retry();
				bindHold(peer, (await peer.next("hold")).hold);
				await waitLive(moved);
				const own = must(objects.at(-1)?.deref(), "private RemoteObject");
				const tracked = [new WeakRef(moved), new WeakRef(own), new WeakRef(own.member("count"))];
				moved.release();
				return tracked;
			})();
			await transported();
			await expectCollected(...refs);
			expect(kept.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } });
		});

		it("a route path dropped after its last holder takes its sharing table", async () => {
			const { server, routeLinks } = await relayed();
			const refs = await (async () => {
				const made = paths.length;
				const notes = await server.get(PlacedNotes, { session: "S1" }, context);
				const tracked = paths.slice(made);
				notes.release();
				await transported();
				return tracked;
			})();
			for (const link of routeLinks) {
				link.close();
			}
			await transported();
			await expectCollected(...refs);
			expect(server).toBeDefined();
		});
	});
});
