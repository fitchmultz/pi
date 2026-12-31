// GC of holds, encoders, pending activations and refused placement code; isolated because it wraps Delta's encoder.

import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { int, local, remote } from "../../src/contracts/index.ts";
import type * as Delta from "../../src/delta/index.ts";
import { ChordHost } from "../../src/host/host.ts";
import { createHost, defineFacet, type FacetHost, type Host } from "../../src/host/index.ts";
import { memoryLinkPair } from "../../src/link/index.ts";
import { jsonPart } from "../../src/link/internal.ts";
import { Hold } from "../../src/remote/hold.ts";
import { constant } from "../../src/state/index.ts";
import {
	expectCollected,
	forEachCodec,
	instancesOf,
	must,
	RawPeer,
	rawLinked,
	SERVER_ADDRESS,
	Server,
	type TestPrincipal,
	testCodec,
	transported,
} from "../support.ts";
import { waitFor } from "../wait-for.ts";
import { HALVES, Halves, halves, sendHold, untilSignal } from "./remote-fixtures.ts";

/** Every Delta encoder made while this file runs, weakly: the holds' member encoders among them. */
const encoders = vi.hoisted((): WeakRef<object>[] => []);

vi.mock("../../src/delta/index.ts", async (importOriginal) => {
	const original = await importOriginal<typeof Delta>();
	return {
		...original,
		encoder: () => {
			const made = original.encoder();
			encoders.push(new WeakRef(made));
			return made;
		},
	};
});

const holds = instancesOf(Hold, "start");

const Pending = remote("app.pending", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	state: { n: int() },
});

function servePending(h: FacetHost<TestPrincipal>): void {
	h.serve(Pending, (_, _principal, self) => {
		self.open(
			(ctx) => untilSignal(ctx.abortSignal),
			() => {},
		);
		return { n: constant(1) };
	});
}

function providerObject(server: Host<TestPrincipal>) {
	if (!(server instanceof ChordHost)) {
		throw new Error("expected ChordHost");
	}
	const { name: type, version, fingerprint } = Halves;
	const request = { type, version, fingerprint, params: "{}", address: SERVER_ADDRESS };
	const served = server.serving(request, {}, { kind: "owner" }, context);
	if (served.kind !== "object") {
		throw new Error("Halves is served here");
	}
	return served.object;
}

forEachCodec(() => {
	describe("GC", () => {
		it("a closed link retained by the test keeps no hold, encoder or object", async () => {
			const { server, refs, link } = await (async () => {
				const { server: srv } = await halves();
				const [a, b] = memoryLinkPair();
				srv.accept(a, { principal: { kind: "owner" }, codec: testCodec() }, context);
				const peer = new RawPeer(b);
				const [held, made] = [holds.length, encoders.length];
				sendHold(peer, 0, Halves);
				await peer.next("bound");
				// A member's encoder is made by its first change: none at the binding.
				expect(encoders.length - made).toBe(0);
				peer.send({
					kind: "call",
					call: 0,
					hold: 0,
					method: must(HALVES.methods.set, "Halves.set"),
					args: jsonPart(4),
				});
				await peer.next("state");
				const tracked: WeakRef<object>[] = [
					new WeakRef(providerObject(srv)),
					...holds.slice(held),
					...encoders.slice(made),
				];
				expect(tracked).toHaveLength(4);
				peer.close();
				await transported();
				return { server: srv, refs: tracked, link: a };
			})();
			await expectCollected(...refs);
			expect([server, link]).toBeDefined();
		});

		it("a released pending hold is kept neither by its object, still activating for another hold, nor by its waits", async () => {
			const { server, peer, refs } = await (async () => {
				const { server: srv, peer: rawPeer } = await rawLinked((h) => servePending(h));
				sendHold(rawPeer, 0, Pending);
				await transported();
				const held = holds.length;
				sendHold(rawPeer, 1, Pending);
				await transported();
				const tracked = holds.slice(held);
				expect(tracked).toHaveLength(1);
				rawPeer.send({ kind: "release", hold: 1 });
				await transported();
				return { server: srv, peer: rawPeer, refs: tracked };
			})();
			await expectCollected(...refs);
			expect([server, peer]).toBeDefined();
		});

		it("a pending activation on a closed link keeps no hold", async () => {
			const { server, link, refs } = await (async () => {
				const { server: srv } = await rawLinked((h) => servePending(h));
				const [a, b] = memoryLinkPair();
				srv.accept(a, { principal: { kind: "owner" }, codec: testCodec() }, context);
				const peer = new RawPeer(b);
				const held = holds.length;
				sendHold(peer, 0, Pending);
				await transported();
				const tracked = holds.slice(held);
				peer.close();
				await transported();
				return { server: srv, link: a, refs: tracked };
			})();
			await expectCollected(...refs);
			expect([server, link]).toBeDefined();
		});

		it("a hold released while waiting for load is not kept by the wait", async () => {
			const Slow = local("app.slow", { version: 1, params: {}, members: { n: int() } });
			let loading: Promise<unknown> | undefined;
			const { server, refs } = await (async () => {
				const srv = createHost<TestPrincipal>({
					address: Server(),
					principal: { kind: "server" },
					readyTimeout: 2_000,
					onError: () => {},
				});
				const facet = defineFacet<TestPrincipal>((h) => {
					servePending(h);
					h.serve(Slow, (_, self) => {
						self.open(
							() => new Promise(() => {}),
							() => {},
						);
						return { n: constant(1) };
					});
				});
				loading = srv.load([{ name: "@test/app", facet }], context).catch(() => undefined);
				const [a, b] = memoryLinkPair();
				srv.accept(a, { principal: { kind: "owner" }, codec: testCodec() }, context);
				const peer = new RawPeer(b);
				const held = holds.length;
				sendHold(peer, 0, Pending);
				await transported();
				peer.send({ kind: "release", hold: 0 });
				await transported();
				return { server: srv, refs: holds.slice(held) };
			})();
			expect(refs).toHaveLength(1);
			await expectCollected(...refs);
			expect(server).toBeDefined();
			await server.close(context);
			await loading;
		});
	});
});

describe("what a refused reference keeps (hot swap)", () => {
	const Placed = remote("gc.placed", { version: 1, params: {}, hostAddress: () => Server(), state: { n: int() } });

	function provider(generation: number) {
		const token = { generation };
		const Type = remote("gc.placed", {
			version: 1,
			params: {},
			hostAddress: () => {
				if (token.generation === 0) {
					throw new Error("no address", { cause: new Error("below") });
				}
				return Server();
			},
			state: { n: int() },
		});
		const facet = defineFacet((h) => h.serve(Type, () => ({ n: constant(1) })));
		return { plugins: [{ name: "@gc/placed", facet }], code: new WeakRef(token) };
	}

	it("over a link: refused at the provider (its hold keeps the refusal) broken by the provider's placement, it keeps none of that code once replaced", async () => {
		const server = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const code = await (async () => {
			const built = provider(0);
			await server.load(built.plugins, context);
			return built.code;
		})();
		const client = createHost({ onError: () => {} });
		await client.load([], context);
		const [toClient, toServer] = memoryLinkPair();
		server.accept(toClient, { principal: { kind: "owner" } }, context);
		client.connect(toServer, { principal: { kind: "server" } }, context);
		try {
			const ref = client.hold(Placed, {}, context);
			await waitFor(() => expect(ref.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } }));
			await server.reload(provider(1).plugins, context);
			await expectCollected(code);
			expect(ref.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } });
			ref.release();
		} finally {
			await client.close(context);
			await server.close(context);
		}
	});
});
