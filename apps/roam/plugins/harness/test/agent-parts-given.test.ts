// A tool waiting for a new thing observes the installed give, withdrawal, or cancellation.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentTool, BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { defined } from "../../../test/defined.ts";
import type { HarnessPart, HeldThing, SessionObjects } from "../harness-part.ts";
import type { KindPart } from "../thing-harness.ts";
import {
	held,
	holdingOf,
	kindToolsOf,
	type PartsFixture,
	partsFixture,
	partsOf,
	tablesWith,
	task,
	testNames,
	tool,
} from "./parts-fixture.ts";
import { turn as settled } from "./runtime-world.ts";

const suites: Promise<void>[] = [];
suites.push(
	describe("a thing given to its kind's part (SessionObjects.given)", async () => {
		const cases: Promise<void>[] = [];
		const Coding = testNames.thing("coding", { version: 1, ticks: {} });
		const thing = ids.thing("c1");

		/** Agent parts with the coding kind's part, the objects it was given, and an apply of `things`. */
		const coding = (agentParts: PartsFixture["agentParts"], readyMs = 10_000, extra: Partial<HarnessPart> = {}) => {
			const parts = agentParts({}, new Map(), readyMs);
			let objects: SessionObjects | undefined;
			const part: KindPart = (_things, given) => {
				objects = given;
				return { ...extra };
			};
			const give = (things: readonly HeldThing[], fn: KindPart = part) =>
				parts.apply(holdingOf({ "test.coding": things }), tablesWith({ parts: partsOf({ "test.coding": fn }) }));
			give([]);
			return { parts, give, objects: () => defined(objects), part };
		};

		cases.push(
			it("answers last once a give holds the thing nearest, not-last behind a nearer one", async (t) => {
				const { agentParts } = await partsFixture(t);
				const c = coding(agentParts);
				let answered: string | undefined;
				const waiting = c
					.objects()
					.given(Coding, thing, context)
					.then((answer) => {
						answered = answer;
						return answer;
					});
				await settled();
				assert.equal(answered, undefined);
				c.give([held("c1")]);
				assert.equal(await waiting, "last");
				c.give([held("c1"), held("c2")]);
				assert.equal(await c.objects().given(Coding, thing, context), "not-last");
			}),
		);

		cases.push(
			it("waits while Durable refuses the give's extension, answering once one with the thing is installed", async (t) => {
				const { agentParts } = await partsFixture(t);
				const c = coding(agentParts, 10_000, { tasks: [task("pi.generation")] });
				c.give([held("c1")]);
				let answered: string | undefined;
				const waiting = c
					.objects()
					.given(Coding, thing, context)
					.then((answer) => {
						answered = answer;
						return answer;
					});
				await settled();
				assert.equal(answered, undefined, "a refused install is no give");
				c.give([held("c1"), held("c0")], () => ({}));
				assert.equal(await waiting, "not-last");
			}),
		);

		cases.push(
			it("answers not-given at the bound, on a withdrawal and at its context's end", async (t) => {
				const { agentParts } = await partsFixture(t);
				const bounded = coding(agentParts, 30);
				assert.equal(await bounded.objects().given(Coding, thing, context), "not-given");
				const withdrawn = coding(agentParts);
				let answered: string | undefined;
				const waiting = withdrawn
					.objects()
					.given(Coding, thing, context)
					.then((answer) => {
						answered = answer;
						return answer;
					});
				withdrawn.parts.withdraw();
				// Answered at the withdrawal, long before the bound.
				await settled();
				assert.equal(answered, "not-given");
				await waiting;
				const left = coding(agentParts);
				const { context: own, cancel } = withCancel(context);
				const leaving = left.objects().given(Coding, thing, own);
				cancel();
				assert.equal(await leaving, "not-given");
			}),
		);

		cases.push(
			it("answers from the successor's give across a reload of the kind's plugin (a new part function)", async (t) => {
				const { agentParts } = await partsFixture(t);
				const c = coding(agentParts);
				const waiting = c.objects().given(Coding, thing, context);
				c.give([held("c1"), held("c2")], () => ({ description: "Reloaded." }));
				assert.equal(await waiting, "not-last");
			}),
		);
		cases.push(
			it("answers not-given for a mixed kind whose shaping part threw, though its acting tools are installed", async (t) => {
				const { agentParts, toolsOf } = await partsFixture(t);
				const parts = agentParts({}, new Map(), 10);
				const Mixed = testNames.thing("mixed", { version: 1, ticks: {} });
				let objects: SessionObjects | undefined;
				let fail = true;
				const table = partsOf({
					[Mixed.name]: () => {
						if (fail) {
							throw new Error("part failed");
						}
						return {};
					},
				});
				const tools = kindToolsOf({
					kind: ids.kind(Mixed.name),
					description: "Mixed.",
					tools: (given) => {
						objects = given;
						return [tool("make")];
					},
				});
				parts.apply(holdingOf({ [Mixed.name]: [held("x")] }), tablesWith({ parts: table, tools }));
				assert.deepEqual(toolsOf(Mixed.name), [agentTool(Mixed.name, "make")]);
				assert.equal(await defined(objects).given(Mixed, ids.thing("x"), context), "not-given");
				// A later successful give answers a waiter already waiting.
				const slow = agentParts({}, new Map(), 10_000);
				slow.apply(holdingOf({ [Mixed.name]: [held("x")] }), tablesWith({ parts: table, tools }));
				const waiting = defined(objects).given(Mixed, ids.thing("x"), context);
				fail = false;
				slow.apply(holdingOf({ [Mixed.name]: [held("x")] }), tablesWith({ parts: table, tools }));
				assert.equal(await waiting, "last");
			}),
		);

		cases.push(
			it("answers not-given to a caller already ended and after the harness closed, never a stale last", async (t) => {
				const { agentParts } = await partsFixture(t);
				const parts = agentParts({}, new Map(), 10);
				const Shape = testNames.thing("shape", { version: 1, ticks: {} });
				let objects: SessionObjects | undefined;
				const table = partsOf({
					[Shape.name]: (_things, given) => {
						objects = given;
						return {};
					},
				});
				parts.apply(holdingOf({ [Shape.name]: [held("x")] }), tablesWith({ parts: table }));
				const { context: ended, cancel } = withCancel(context);
				cancel();
				assert.equal(await defined(objects).given(Shape, ids.thing("x"), ended), "not-given");
				assert.equal(await defined(objects).given(Shape, ids.thing("x"), context), "last");
				parts.close();
				assert.equal(await defined(objects).given(Shape, ids.thing("x"), context), "not-given");
			}),
		);
		await Promise.all(cases);
	}),
);

await Promise.all(suites);
