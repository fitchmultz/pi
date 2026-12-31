// Shared reference contracts and a gate for store-backed member reads.

import type { Context } from "../../../src/context/index.ts";
import { int, local, method, obj } from "../../../src/contracts/index.ts";
import { defineDocument, type SingletonHandle } from "../../../src/documents/index.ts";
import type { Self } from "../../../src/host/index.ts";
import { Read } from "../../../src/store/read.ts";
import { deferred, patchMethod } from "../../support.ts";

const Doc = defineDocument("doc", { schema: obj({ n: int() }), version: 1, initial: () => ({ n: 0 }) });
/** Counter with one exposed document and an increment method. */
export const Counter = local("app.counter", {
	version: 1,
	params: {},
	members: { doc: obj({ n: int() }), bump: method() },
});
/** Viewer keyed by id, exposing a single number. */
export const Viewer = local("app.viewer", { version: 1, params: { id: int() }, members: { n: int() } });

/** A counter: one document, exposed, and a method that increments it. */
export function serveCounter(self: Self): {
	doc: SingletonHandle<{ n: number }>;
	bump: (ctx: Context) => Promise<null>;
} {
	const doc = self.document(Doc);
	return {
		doc,
		bump: async (ctx: Context) => {
			await doc.change((draft) => {
				draft.n++;
			}, ctx);
			return null;
		},
	};
}

/** Parks store reads after execution but before their values reach the references. */
export function holdReferenceReads(scope: "first" | "all"): {
	entered: Promise<undefined>;
	letGo: () => void;
} {
	const entered = deferred();
	const gate = deferred();
	let first = true;
	patchMethod(
		Read.prototype,
		"fetch",
		(fetch) =>
			async function (this: Read, ...args) {
				const held = first || scope === "all";
				first = false;
				const run = await fetch.apply(this, args);
				if (held) {
					entered.resolve();
					await gate.promise;
				}
				return run;
			},
	);
	return { entered: entered.promise, letGo: gate.resolve };
}
