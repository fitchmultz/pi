// Shared test contracts and facets for host lifecycle tests.

import assert from "node:assert/strict";
import { int, local, method, str } from "../../../src/contracts/index.ts";
import type { Principal } from "../../../src/data/index.ts";
import { ChordHost } from "../../../src/host/host.ts";
import { defineFacet, type Facet, type FacetHost, type Host } from "../../../src/host/index.ts";
import { constant } from "../../../src/state/index.ts";

/** A host-lifetime local type with a title. */
export const Info = local("app.info", { version: 1, params: {}, members: { title: str() } });
/** A host-lifetime local counter with an action. */
export const Counter = local("app.counter", { version: 1, params: {}, members: { count: int(), bump: method() } });
/** A local page keyed by id. */
export const Page = local("app.page", { version: 1, params: { id: int() }, members: { id: int() } });
/** A local service whose lifetime follows its references. */
export const Svc = local("app.svc", { version: 1, params: { id: int() }, members: { n: int() } });
/** A host-lifetime local dependency. */
export const Core = local("app.core", { version: 1, params: {}, members: { n: int() } });

/** Ignore host errors in cases that do not assert on them. */
export const noErrors = { onError: (): void => {} };

/** Serves `Svc`: one native whose open waits for `gate` and whose close records its value and reason in `closes`. */
export function serveGated(h: FacetHost, gate: Promise<void>, closes: string[]): void {
	h.serve(Svc, ({ id }, self) => {
		self.open(
			async () => {
				await gate;
				return `svc ${id}`;
			},
			(value, reason) => {
				closes.push(`${value} ${reason.kind}`);
			},
		);
		return { n: constant(id) };
	});
}

/** A plugin's facet serving `Info` with the title `title` (a new facet value each call: a changed plugin). */
export function infoFacet(title: string): Facet<Principal> {
	return defineFacet((h) => h.serve(Info, () => ({ title: constant(title) })));
}

/** Exposes host internals to tests exercising explicit batch boundaries. */
export function hostImplementation(host: Host): Pick<ChordHost, "batch" | "registryRecord"> {
	assert(host instanceof ChordHost);
	return host;
}
