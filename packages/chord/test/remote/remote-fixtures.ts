// Shared fixtures for remote-object and hold tests: state/hold wire helpers, raw server setup and Halves contract.

import { expect } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { int, method, obj, remote } from "../../src/contracts/index.ts";
import { defineDocument } from "../../src/documents/index.ts";
import {
	createHost,
	defineFacet,
	type Facet,
	type FacetHost,
	type Host,
	type HostError,
} from "../../src/host/index.ts";
import { memoryLinkPair } from "../../src/link/index.ts";
import { type FailedMember, type FreshMember, jsonPart, type Part } from "../../src/link/internal.ts";
import {
	must,
	RawPeer,
	rawLinked,
	SERVER_ADDRESS,
	Server,
	type TestPrincipal,
	testCodec,
	wireNames,
} from "../support.ts";

/** Resolves once `signal` aborts. */
export function untilSignal(signal: AbortSignal | undefined): Promise<undefined> {
	return new Promise((resolve) => {
		signal?.addEventListener("abort", () => {
			resolve(undefined);
		});
	});
}

/** Sends a `state` frame for one hold with empty defaults for omitted lists. */
export function sendState(
	peer: RawPeer,
	hold: number,
	entry: {
		readonly members?: readonly { readonly member: number; readonly ops: Part }[];
		readonly failed?: readonly FailedMember[];
		readonly retired?: readonly number[];
		readonly fresh?: readonly FreshMember[];
	},
): void {
	peer.send({
		kind: "state",
		holds: [
			{
				hold,
				members: [...(entry.members ?? [])],
				failed: [...(entry.failed ?? [])],
				retired: [...(entry.retired ?? [])],
				fresh: [...(entry.fresh ?? [])],
			},
		],
	});
}

/** A counter document shared by hold test contracts. */
export const N = defineDocument("n", { schema: obj({ n: int() }), version: 1, initial: () => ({ n: 0 }) });

/** `half` throws once `n` is 2: a member failing after the object is live (W1). */
export const Halves = remote("app.halves", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	state: { n: obj({ n: int() }), half: int() },
	methods: { set: method(int()), wait: method() },
});

/** The wire's indexes of `Halves`. */
export const HALVES = wireNames(Halves);

/** Serves `Halves` over an in-memory `N` document; `half` throws when `n === 2`. */
export function serveHalves(h: FacetHost<TestPrincipal>): void {
	h.serve(Halves, (_, _principal, self) => {
		const n = self.document(N);
		return {
			n,
			half: self.derive([n], ([{ n: current }]) => {
				if (current === 2) {
					throw new Error("half threw");
				}
				return current / 2;
			}),
			set: async (value, ctx) => {
				await n.change((draft) => {
					draft.n = value;
				}, ctx);
				return null;
			},
			wait: async (ctx) => {
				await untilSignal(ctx.abortSignal);
				return null;
			},
		};
	});
}

/** A server serving `Halves` and a raw peer; `set` writes `n` through hold 0, the object of the link's principal. */
export async function halves(): Promise<
	Awaited<ReturnType<typeof rawLinked>> & { readonly set: (value: number) => Promise<void> }
> {
	const connected = await rawLinked(serveHalves);
	let calls = 0;
	const setMethod = must(HALVES.methods.set, "Halves.set");
	const set = async (value: number): Promise<void> => {
		const call = calls++;
		connected.peer.send({ kind: "call", call, hold: 0, method: setMethod, args: jsonPart(value) });
		expect((await connected.peer.next("result")).call).toBe(call);
	};
	return { ...connected, set };
}

/** Sends a `hold` message for `Type` with empty params at `SERVER_ADDRESS`. */
export function sendHold(
	peer: RawPeer,
	id: number,
	Type: { readonly name: string; readonly version: number; readonly fingerprint: string },
): void {
	const { name: type, version, fingerprint } = Type;
	peer.send({ kind: "hold", hold: id, type, version, fingerprint, params: "{}", address: SERVER_ADDRESS });
}

/** Creates a server loaded with one facet (`@test/app`) and an accepted raw peer after `hello`. */
export async function rawServer(
	setupOrFacet: Facet<TestPrincipal> | ((host: FacetHost<TestPrincipal>) => void),
	options: {
		readonly ack?: boolean;
		readonly closeTimeout?: number;
		readonly readyTimeout?: number;
		readonly revokedBy?: (principal: TestPrincipal) => readonly string[];
		readonly onError?: (error: HostError) => void;
	} = {},
): Promise<{ readonly server: Host<TestPrincipal>; readonly peer: RawPeer }> {
	const facet = typeof setupOrFacet === "function" ? defineFacet<TestPrincipal>(setupOrFacet) : setupOrFacet;
	const server = createHost<TestPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		closeTimeout: options.closeTimeout,
		readyTimeout: options.readyTimeout,
		revokedBy: options.revokedBy,
		onError: options.onError ?? (() => {}),
	});
	await server.load([{ name: "@test/app", facet }], context);
	const [a, b] = memoryLinkPair();
	server.accept(a, { principal: { kind: "owner" }, codec: testCodec() }, context);
	const peer = new RawPeer(b, { ack: options.ack });
	await peer.next("hello");
	return { server, peer };
}
