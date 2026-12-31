// Things and management rows: scope, access, order, things that move, and the cost of maintaining a held list.

import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	ManagedThingsList,
	NO_KIND,
	NOT_ASKED,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	sessionOf,
	type ThingId,
	ThingsList,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { within } from "@earendil-works/pi-roam/v1/testing";
import { WorkspaceKinds } from "../../src/things/contract.server.ts";
import { ThingRowOrder } from "../../src/things/lists.ts";
import { locatedThing } from "../../src/things/locate.ts";
import { locatedOf } from "../../src/things/located.ts";
import { thingsPlugin } from "../../src/things/plugin.ts";
import { FIXED_FACET, Kit, Sealed, TestCrew, TestRoom, Tools } from "./kinds.ts";
import { BY, type Held, listWorld, names } from "./list-fixture.ts";

describe("a workspace's things", () => {
	it("lists what the caller is let in on, each from where it lives (an id on their own path)", async (t) => {
		const { pi, plain, board, person, holding } = await listWorld(t);
		const team = await plain(pi, "Team");
		const deploy = await plain(team, "Deploy");
		const ann = await person("Ann", deploy);
		await board(pi, "zebra");
		await board(team, "Apple");
		await board(deploy, "Ärger");
		await holding(
			ann.principal,
			(ctx, options) => ctx.get(ThingsList, { workspace: deploy, kind: NO_KIND, from: "" }, options),
			async (held) => {
				assert.deepEqual(names(held.rows()), ["Apple", "Ärger", "zebra"]);
				// Living in Team and Pi: workspaces on Ann's own path (inert for her), named by id; Deploy's own: null.
				assert.deepEqual(
					held.rows().map(({ from }) => from),
					[team, null, pi],
				);
				assert.ok(held.rows().every(({ letIn }) => letIn));
			},
		);
		// Filtered by where they come from: living here, or from above.
		for (const [from, shown] of [
			["here", ["Ärger"]],
			["above", ["Apple", "zebra"]],
		] as const) {
			await holding(
				ann.principal,
				(ctx, options) => ctx.get(ThingsList, { workspace: deploy, kind: NO_KIND, from }, options),
				async (held) => {
					assert.deepEqual(names(held.rows()), shown, from);
				},
			);
		}
	});

	it("denies a caller not present in the workspace", async (t) => {
		const { pi, plain, person, holding } = await listWorld(t);
		const team = await plain(pi, "Team");
		const bob = await person("Bob");
		await assert.rejects(
			holding(
				bob.principal,
				(ctx, options) => ctx.get(ThingsList, { workspace: team, kind: NO_KIND, from: "" }, options),
				async () => {},
			),
			/denied|not/i,
		);
	});

	it("lists Pi's things for `\"\"` (`PI_WORKSPACE`) as for Pi's id, live; one only present below is denied", async (t) => {
		const { pi, plain, board, person, holding } = await listWorld(t);
		const team = await plain(pi, "Team");
		const ann = await person("Ann", pi);
		const bob = await person("Bob", team);
		await board(pi, "zebra");
		await board(team, "Apple");
		await holding(
			ann.principal,
			(ctx, options) => ctx.get(ThingsList, { workspace: PI_WORKSPACE, kind: NO_KIND, from: "" }, options),
			async (held, ctx) => {
				assert.deepEqual(names(held.rows()), ["zebra"]);
				assert.deepEqual(
					held.rows().map(({ from }) => from),
					[null],
					"living at Pi: its own",
				);
				// Filed at Pi's id: a thing made at Pi comes in.
				await board(pi, "Apricot");
				await until(held.ref.list, (list) => list.rows.length === 2, within("the new row", ctx));
				assert.deepEqual(names(held.rows()), ["Apricot", "zebra"]);
			},
		);
		// Inert at Pi (present in Team only): denied, as by Pi's id.
		for (const workspace of [PI_WORKSPACE, pi])
			await assert.rejects(
				holding(
					bob.principal,
					(ctx, options) => ctx.get(ThingsList, { workspace, kind: NO_KIND, from: "" }, options),
					async () => {},
				),
				/denied|not/i,
				workspace,
			);
	});
});

describe("hidden things and the management listing", () => {
	it("shows a thing hidden here to a Hide holder only, last, as they would be let in on it if shown", async (t) => {
		const { store, pi, plain, board, person, holding } = await listWorld(t);
		const team = await plain(pi, "Team");
		const ann = await person("Ann", team);
		// A Participant has no Hide (people hide at Editor).
		const bob = await person("Bob", team, "participant");
		const shown = await board(pi, "shown");
		const hidden = await board(pi, "hidden");
		await store.setSwitch({ workspace: team, item: { kind: "thing", thing: hidden }, shown: false }, context);
		const rows = async (who: PiRoamPrincipal) => {
			let seen: readonly { thing: ThingId; hidden: boolean }[] = [];
			await holding(
				who,
				(ctx, options) => ctx.get(ThingsList, { workspace: team, kind: NO_KIND, from: "" }, options),
				async (held) => {
					seen = held.rows();
				},
			);
			return seen.map(({ thing, hidden }) => [thing, hidden]);
		};
		assert.deepEqual(await rows(ann.principal), [
			[shown, false],
			[hidden, true],
		]);
		assert.deepEqual(await rows(bob.principal), [[shown, false]]);
	});

	// Every listed thing opens (things-decisions 228): a row only for a thing its reader opens: let in, or managed
	// there (Move, Hide, Share).
	it("lists a thing let in; a bare row for a Move holder of one living here; neither: no row", async (t) => {
		const { pi, plain, board, role, person, listings } = await listWorld(t);
		const team = await plain(pi, "Team");
		const ann = await person("Ann", team);
		const dan = await person("Dan", team, "participant");
		const open = await board(team, "open");
		const closed = await board(team, "closed");
		// Neither is let in on `closed` (their own None row on it); Ann (Editor) may move it, Dan (Participant) not.
		for (const { party } of [ann, dan]) await role(team, party, "none", closed);
		assert.deepEqual(await listings(ann.principal, team), {
			managed: [
				[closed, false],
				[open, true],
			],
			things: [open],
		});
		assert.deepEqual(await listings(dan.principal, team), { managed: [[open, true]], things: [open] });
	});

	it("gives a Hide holder a bare row of a thing from above, an override kind's too", async (t) => {
		const { store, pi, plain, board, person, listings } = await listWorld(t);
		const team = await plain(pi, "Team");
		const ann = await person("Ann", team);
		const dan = await person("Dan", team, "participant");
		// Kinds no person is let in on (ticks for agents only); the kit an override kind, which Hide hides with its kind
		// from above (things-decisions 235). A thing from above lets an Editor below in at Participant (rule (c)), so a
		// person-facing kind would let both in.
		const tools = await board(pi, "tools", Tools.name);
		const kit = await board(pi, "kit", Kit.name);
		const both = { managed: [[kit, false] as const, [tools, false] as const], things: [] };
		assert.deepEqual(await listings(ann.principal, team), both);
		// Hidden here: still Ann's to show again (her bare row, hidden), nobody else's.
		await store.setSwitch({ workspace: team, item: { kind: "thing", thing: tools }, shown: false }, context);
		assert.deepEqual(await listings(ann.principal, team), both);
		assert.deepEqual(await listings(dan.principal, team), { managed: [], things: [] });
		// The kit's Share holder (the owner: Admin where it lives) has its bare row, below too.
		const owner = await store.machineOwner({}, context);
		const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: owner.name };
		assert.deepEqual((await listings(asOwner, team)).managed, [
			[kit, false],
			[tools, false],
		]);
	});

	// Astra, step 2 round 1: a bare Share row is the row `Workspace.share` accepts: Share in the workspace, and Admin on
	// the thing as seen from there; Admin on the thing alone offers no action.
	it("gives a bare row of a thing to one who may share it there: Share in the workspace and Admin on it", async (t) => {
		const { pi, plain, board, role, person, listings } = await listWorld(t);
		const team = await plain(pi, "Team");
		const ann = await person("Ann", team, "participant");
		const cara = await person("Cara", team, "admin");
		const bob = await person("Bob", team, "participant");
		const kit = await board(pi, "kit", Kit.name);
		for (const who of [ann, cara]) await role(pi, who.party, "admin", kit);
		assert.deepEqual(
			await listings(cara.principal, team),
			{ managed: [[kit, false]], things: [] },
			"a Share holder's bare row",
		);
		assert.deepEqual(await listings(ann.principal, team), { managed: [], things: [] }, "Admin on it alone");
		assert.deepEqual(await listings(bob.principal, team), { managed: [], things: [] });
	});

	it("lists a kind with no tick at all to nobody, the owner included", async (t) => {
		const { store, pi, plain, board, listings } = await listWorld(t);
		const team = await plain(pi, "Team");
		const vault = await board(team, "vault", Sealed.name);
		const owner = await store.machineOwner({}, context);
		const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: owner.name };
		for (const at of [pi, team]) assert.deepEqual(await listings(asOwner, at), { managed: [], things: [] }, vault);
	});
});

describe("a workspace's things, nearest last", () => {
	/** The idList of `held`'s rows in the order the World keeps them (not the page's by name). */
	const kept = (held: Held<{ thing: ThingId }>) => held.ref.list.value.rows.map(({ thing }) => thing);

	it("keeps both listings in member order: farthest first, nearest last, ties by key", async (t) => {
		const { pi, plain, board, person, holding } = await listWorld(t);
		const team = await plain(pi, "Team");
		const deploy = await plain(team, "Deploy");
		const ann = await person("Ann", pi);
		const here = await board(deploy, "Apple");
		const near = [await board(team, "Yew"), await board(team, "Birch")].sort();
		const far = await board(pi, "Zebra");
		for (const [List, listing] of [
			[ThingsList, "Things"],
			[ManagedThingsList, "Management"],
		] as const) {
			await holding(
				ann.principal,
				(ctx, options) => ctx.get(List, { workspace: deploy, kind: NO_KIND, from: "" }, options),
				async (held) => {
					const rows = held.ref.list.value.rows;
					assert.deepEqual(
						rows.map(({ thing, level }) => [thing, level]),
						[[far, 0], ...near.map((thing) => [thing, 1]), [here, 2]],
						`${listing}: each thing once, nearest last`,
					);
					assert.deepEqual(
						[...rows].sort((a, b) => ThingRowOrder.compare(a, b)),
						rows,
						listing,
					);
				},
			);
		}
	});

	it("moves a thing to the end, live, when it is moved here, nearer than where it came from", async (t) => {
		const { store, pi, plain, board, person, holding } = await listWorld(t);
		const team = await plain(pi, "Team");
		const deploy = await plain(team, "Deploy");
		const ann = await person("Ann", pi);
		const far = await board(pi, "Far");
		const near = await board(team, "Near");
		await holding(
			ann.principal,
			(ctx, options) => ctx.get(ThingsList, { workspace: deploy, kind: NO_KIND, from: "" }, options),
			async (held, ctx) => {
				assert.deepEqual(kept(held), [far, near]);
				await store.move({ workspace: deploy, from: pi, thing: far }, context);
				await until(held.ref.list, (list) => list.rows.at(-1)?.thing === far, within("moved here", ctx));
				assert.deepEqual(kept(held), [near, far]);
			},
		);
	});
});

describe("a things list's upkeep", () => {
	it("follows a role and a rename live: the row leaves with the caller's None row on it, and moves with its new name", async (t) => {
		const { store, pi, plain, board, role, person, holding } = await listWorld(t);
		const team = await plain(pi, "Team");
		const ann = await person("Ann", team);
		const first = await board(team, "b first");
		await board(team, "c second");
		await holding(
			ann.principal,
			(ctx, options) => ctx.get(ThingsList, { workspace: team, kind: NO_KIND, from: "" }, options),
			async (held) => {
				await store.rename({ thing: first, name: "z last" }, context);
				// Told in the rename's commit: the list holds it once the write answered.
				assert.deepEqual(names(held.rows()), ["c second", "z last"]);
				await role(team, ann.party, "none", first);
				assert.deepEqual(names(held.rows()), ["c second"]);
			},
		);
	});

	it("a commit recomputes only the lists of the workspaces it reaches; an unrelated one none", async (t) => {
		const { w, pi, plain, board, person, holding } = await listWorld(t);
		const team = await plain(pi, "Team");
		const other = await plain(pi, "Other");
		const ann = await person("Ann", team);
		await holding(
			ann.principal,
			(ctx, options) => ctx.get(ThingsList, { workspace: team, kind: NO_KIND, from: "" }, options),
			async (held) => {
				const before = w.count(thingsPlugin.id("world-lists"));
				await board(other, "elsewhere");
				const unrelated = w.count(thingsPlugin.id("world-lists")) - before;
				await board(team, "here");
				await until(held.ref.list, (list) => list.rows.length === 1, within("the board", context));
				assert.deepEqual([unrelated, w.count(thingsPlugin.id("world-lists")) - before], [0, 1]);
			},
		);
	});

	it("re-rows only the renamed thing: no other thing of the list is read", async (t: TestContext) => {
		const { w, engine, store, pi, plain, board, person, holding } = await listWorld(t);
		const team = await plain(pi, "Team");
		const ann = await person("Ann", team);
		const boards: ThingId[] = [];
		for (let i = 0; i < 32; i++) boards.push(await board(team, `b${String(i).padStart(2, "0")}`));
		await holding(
			ann.principal,
			(ctx, options) => ctx.get(ThingsList, { workspace: team, kind: NO_KIND, from: "" }, options),
			async (held) => {
				const others = new Set(boards.slice(1));
				const get = engine.c.things.get.bind(engine.c.things);
				let read = 0;
				t.mock.method(engine.c.things, "get", (key: { readonly thing: ThingId }) => {
					if (others.has(key.thing)) read++;
					return get(key);
				});
				const lists = w.count(thingsPlugin.id("world-lists"));
				await store.rename({ thing: boards[0]!, name: "zz" }, context);
				assert.equal(names(held.rows()).at(-1), "zz");
				// Astra, round 5: the source was computed whole, reading the 31 other boards.
				assert.deepEqual([read, w.count(thingsPlugin.id("world-lists")) - lists], [0, 0]);
			},
		);
	});
});

describe("a computed source's routes", () => {
	// Astra, round 6, item 6: one rename patched every Locate of a thing at the workspace (24 patches, 23 things read).
	it("patches only the Locate of the renamed thing among the Locates at its workspace", async (t: TestContext) => {
		const { w, engine, store, pi, plain, board, person } = await listWorld(t);
		const team = await plain(pi, "Team");
		const ann = await person("Ann", team);
		const boards: ThingId[] = [];
		for (let i = 0; i < 24; i++) boards.push(await board(team, `b${i}`));
		const told: ThingId[] = [];
		const held = [];
		for (const thing of boards) {
			const source = {
				kind: "locate",
				workspace: team,
				asker: ann.caller,
				thing,
				person: NOT_ASKED.person,
				group: NOT_ASKED.group,
				under: NOT_ASKED.under,
			} as const;
			held.push(await engine.attachValue(source, { advance: () => void told.push(thing), end: () => {} }));
		}
		const others = new Set(boards.slice(1));
		const get = engine.c.things.get.bind(engine.c.things);
		let read = 0;
		t.mock.method(engine.c.things, "get", (key: { readonly thing: ThingId }) => {
			if (others.has(key.thing)) read++;
			return get(key);
		});
		const patches = w.count(thingsPlugin.id("world-patches"));
		await store.rename({ thing: boards[0]!, name: "After" }, context);
		assert.deepEqual([w.count(thingsPlugin.id("world-patches")) - patches, read, told], [1, 0, [boards[0]]]);
		for (const attached of held) attached?.detach();
	});

	// Astra, round 6, item 10: a list let go of inside its own call was filed again after it, and told again.
	it("files no more a list its holder let go of inside the call that told it", async (t) => {
		const { w, engine, store, pi, plain, role, person } = await listWorld(t);
		const team = await plain(pi, "Team");
		const lab = await plain(team, "Lab");
		// An Admin: present in Lab, Private by its agents' row at Team, so its agent is named for her.
		const ann = await person("Ann", team, "admin");
		await role(team, { kind: "agent", session: sessionOf(lab) }, "editor");
		// Another list kept open, so the workspace stays watched.
		const kept = await engine.attachList(
			{ list: "things", workspace: team, asker: ann.caller, kind: NO_KIND, from: "" },
			{ advance: () => {}, end: () => {} },
		);
		let calls = 0;
		const observer = (() => {
			let attached: { detach(): void } | undefined;
			const observer = {
				advance: () => {
					calls++;
					attached?.detach();
				},
				end: () => {},
			};
			return {
				observer,
				attach: async () => {
					attached = await engine.attachList(
						{ list: "share", workspace: team, asker: ann.caller, thing: "" },
						observer,
					);
				},
			};
		})();
		await observer.attach();
		await store.renameWorkspace({ workspace: lab, name: "First" }, context);
		const patches = w.count(thingsPlugin.id("world-patches"));
		await store.renameWorkspace({ workspace: lab, name: "Second" }, context);
		assert.deepEqual([calls, w.count(thingsPlugin.id("world-patches")) - patches], [1, 0]);
		// Let go of inside a whole computation's call (a role row at the workspace asks it whole): the same.
		await observer.attach();
		await role(team, (await person("Bob")).party, "editor");
		const asked = w.count(thingsPlugin.id("world-patches"));
		await store.renameWorkspace({ workspace: lab, name: "Third" }, context);
		assert.deepEqual([calls, w.count(thingsPlugin.id("world-patches")) - asked], [2, 0]);
		kept?.detach();
	});
});

describe("a hidden thing's row", () => {
	it("is a Hide holder's bare row while she isn't let in on it, shown or hidden; Locate answers the same", async (t) => {
		const { engine, store, pi, plain, board, person, holding } = await listWorld(t);
		const team = await plain(pi, "Team");
		const ann = await person("Ann", team);
		// Not let in on it: a kind with ticks for agents only.
		const sample = await board(pi, "sample", Tools.name);
		await holding(
			ann.principal,
			(ctx, options) => ctx.get(ManagedThingsList, { workspace: team, kind: NO_KIND, from: "" }, options),
			async (held) => {
				const shape = () => {
					const row = held.rows().find(({ thing }) => thing === sample)!;
					return [row.hidden, row.letIn];
				};
				// Locate finds it by the same rule: its management row as the listing has it.
				const located = () => {
					const source = {
						workspace: team,
						asker: ann.caller,
						thing: sample,
						person: NOT_ASKED.person,
						group: NOT_ASKED.group,
						under: NOT_ASKED.under,
					};
					const answer = locatedOf(engine.listReads(), source).value;
					const row = locatedThing(answer);
					return row === undefined ? undefined : [row.hidden, row.letIn];
				};
				const states = [shape()];
				for (const shown of [false, true]) {
					await store.setSwitch({ workspace: team, item: { kind: "thing", thing: sample }, shown }, context);
					states.push(shape());
					assert.deepEqual(located(), shape());
				}
				// Astra, round 5: hiding it let Ann in.
				assert.deepEqual(states, [
					[false, false],
					[true, false],
					[false, false],
				]);
			},
		);
	});
});

describe("a fixed thing's rows", () => {
	it("are marked `fixed` in the things list and the management listing; a plain thing's are not", async (t) => {
		const { w, store, pi, board, person, holding } = await listWorld(t, [FIXED_FACET]);
		await until(await w.host.registry(WorkspaceKinds, context), (kinds) => kinds.has(TestCrew.name), context);
		const ada = await person("Ada");
		// A session's shape (its agent-shaped fixed thing) and a crew (a fixed thing in a workspace that holds others).
		for (const kind of [TestRoom.name, TestCrew.name]) {
			const made = await store.makeWorkspace({ kind, name: "W", workspace: pi, input: {}, by: ada.caller }, context);
			await board(made, "Plain");
			for (const List of [ThingsList, ManagedThingsList]) {
				await holding(
					ada.principal,
					(ctx, options) => ctx.get(List, { workspace: made, kind: NO_KIND, from: "here" }, options),
					async (held) => {
						const marks = held.rows().map(({ name, fixed }) => `${name} ${fixed}`);
						assert.deepEqual(marks, [kind === TestRoom.name ? "Agent true" : "Board true", "Plain false"], kind);
					},
				);
			}
		}
	});
});

describe("a thing shared by a row on it alone", () => {
	// Astra, step 2 round 1, must 2: a guest whose only grant is a row on the thing was denied by Locate.
	it("is located at its home, its path inert, and nowhere else; denied once the row goes", async (t) => {
		const { engine, store, pi, plain, board, role, person } = await listWorld(t);
		const team = await plain(pi, "Team");
		const deploy = await plain(team, "Deploy");
		const notes = await board(team, "Notes");
		const guest = await person("Guest");
		await role(team, guest.party, "viewer", notes);
		const located = (workspace: WorkspaceId) =>
			locatedOf(engine.listReads(), { ...NOT_ASKED, workspace, thing: notes, asker: guest.caller }).value;
		const answer = located(team);
		assert.ok(answer.kind === "ready");
		assert.deepEqual(
			[
				answer.placement,
				"thing" in answer.row && answer.row.thing,
				answer.path.map(({ workspace, present }) => [workspace, present]),
			],
			[
				"here",
				notes,
				[
					[pi, false],
					[team, false],
				],
			],
		);
		// Below its home (where the thing comes down) and above it: nothing opens through it.
		assert.equal(located(deploy).kind, "denied");
		assert.equal(located(pi).kind, "denied");
		await store.unsetRole({ workspace: team, thing: notes, party: guest.party }, context);
		assert.equal(located(team).kind, "denied");
	});
});

describe("a management row's actions", () => {
	it("marks a thing's row `shares` where the reader may share it: Admin here and on the thing", async (t) => {
		const { store, pi, plain, board, role, person, holding } = await listWorld(t);
		const team = await plain(pi, "Team");
		const ann = await person("Ann", team, "admin");
		const bob = await person("Bob", team, "editor");
		const above = await board(pi, "From Pi");
		const other = await board(pi, "Other");
		await role(pi, ann.party, "admin", above);
		const shares = async (who: PiRoamPrincipal) => {
			let seen: Record<string, boolean> = {};
			await holding(
				who,
				(ctx, options) => ctx.get(ThingsList, { workspace: team, kind: NO_KIND, from: "" }, options),
				async (held) => {
					seen = Object.fromEntries(held.rows().map((row) => [row.name, row.shares]));
				},
			);
			return seen;
		};
		assert.deepEqual(
			await shares(ann.principal),
			{ "From Pi": true, Other: false },
			"Ann shares the thing she is Admin on",
		);
		assert.deepEqual(await shares(bob.principal), { "From Pi": false, Other: false }, "an Editor shares nothing");
		// The write agrees: Ann may give a role on it from Team.
		await store.setRole(
			{
				workspace: team,
				thing: above,
				party: bob.party,
				role: "viewer",
				source: BY,
				by: ann.party,
				caller: ann.caller,
			},
			context,
		);
		void other;
	});

	// A manager shut out of a thing may delete it, never move it where others read it.
	it("refuses moving a thing its mover isn't let in on, though they hold Move at both ends; deleting it passes", async (t) => {
		const { store, pi, plain, board, role, person } = await listWorld(t);
		const team = await plain(pi, "Team");
		const lab = await plain(team, "Lab");
		const kim = await person("Kim", team, "editor");
		await role(lab, kim.party, "admin");
		const plan = await board(team, "Plan");
		await role(team, kim.party, "none", plan);
		await assert.rejects(
			store.move({ workspace: lab, thing: plan, from: team, caller: kim.caller }, context),
			/no Move where/,
			"a bare row's thing is never moved",
		);
		await store.remove({ workspace: team, thing: plan, caller: kim.caller }, context);
	});
});
