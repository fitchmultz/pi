// View order, filters, time windows, and row projection, through the real World and its test clock.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	bool,
	BACKGROUND_CONTEXT as context,
	defineSummary,
	foldName,
	int,
	isChordError,
	type KindName,
	obj,
	oneOf,
	opt,
	plugin,
	str,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { sourceKey } from "../../src/things/contract.ts";
import { type Condition, SelectionRowOrder, type ViewSpec } from "../../src/things/selection-spec.ts";
import { isThing, type ViewOp } from "../../src/things/world-view.ts";
import { collected } from "../until.ts";
import { Board, TestArea } from "./kinds.ts";
import { probe, probeKinds } from "./world-probe.ts";
import {
	keyOfRef,
	Pinned,
	RECENT_MS,
	ReadAt,
	relevant,
	Session,
	sessionsIn,
	setUp,
	specs,
	testNames,
} from "./world-view-fixture.ts";

describe("views, fixed cases", () => {
	// Astra, round 9: target §14's example sorts by a summary's text field (`title`).
	it("sorts by a summary's text field ascending, folded as names are, a missing one last; the folded text held per summary", async (t) => {
		const Titled = testNames.workspace("titled", {
			leaf: true,
			make: { atLeast: "editor" },
			input: obj({}),
			summary: defineSummary({ version: 1, schema: obj({ title: opt(str()) }), fields: ["title"] }),
		});
		const { world, write, tables, put, caches } = await setUp(t, probeKinds([Titled]));
		await write((tx) => {
			for (const [id, title] of [
				["a", "Zebra"],
				["b", "apple"],
				["c", undefined],
				["d", "Ärger"],
			] as const) {
				put.line(tx, ids.workspace(id), ids.workspace("coding"), { kind: Titled.name });
				tx.update(
					tables.workspaces,
					{ workspace: ids.workspace(id) },
					{ summaryVersion: 1, summary: title === undefined ? {} : { title } },
				);
			}
		});
		const view = world.views.open("title", {
			viewer: { kind: "person", person: ids.person("owner") },
			under: ids.workspace("coding"),
			rows: { kind: "kinds", kinds: [Titled.name] },
			depth: "here",
			sort: [{ by: "summary", field: "title", dir: "asc" }],
		});
		assert.deepEqual(view.rows.map(keyOfRef), ["b", "d", "a", "c"]);
		// Projected inside a function: a projected row holds its summary.
		(() => {
			const projected = view.rows.map((ref) => view.project(ref));
			assert.deepEqual(
				projected.map(({ m1, s1 }) => [m1, s1]),
				[
					[false, "apple"],
					[false, foldName("Ärger")],
					[false, "zebra"],
					[true, ""],
				],
			);
		})();
		// A title written again moves its row; the summary it replaced, folded once, is let go of with its record.
		const old = (() => new WeakRef(caches.workspaces.get({ workspace: ids.workspace("a") })!.summary as object))();
		await write((tx) =>
			tx.update(tables.workspaces, { workspace: ids.workspace("a") }, { summary: { title: "aardvark" } }),
		);
		assert.deepEqual(view.rows.map(keyOfRef), ["a", "b", "d", "c"]);
		assert.ok(await collected([old]), "a replaced summary is held by its folded text");
	});

	// Astra, round 10: a field of texts in any form the schema allows (`oneOf`, `lit`) is a text.
	it("sorts by a summary field declared as a `oneOf` of texts by its text", async (t) => {
		const Titled = testNames.workspace("titled", {
			leaf: true,
			make: { atLeast: "editor" },
			input: obj({}),
			summary: defineSummary({ version: 1, schema: obj({ title: oneOf("Zebra", "Apple") }), fields: ["title"] }),
		});
		const { world, write, tables, put } = await setUp(t, probeKinds([Titled]));
		await write((tx) => {
			for (const [id, title] of [
				["a", "Zebra"],
				["b", "Apple"],
			] as const) {
				put.line(tx, ids.workspace(id), ids.workspace("coding"), { kind: Titled.name });
				tx.update(tables.workspaces, { workspace: ids.workspace(id) }, { summaryVersion: 1, summary: { title } });
			}
		});
		const view = world.views.open("title", {
			viewer: { kind: "person", person: ids.person("owner") },
			under: ids.workspace("coding"),
			rows: { kind: "kinds", kinds: [Titled.name] },
			depth: "here",
			sort: [{ by: "summary", field: "title", dir: "asc" }],
		});
		assert.deepEqual(view.rows.map(keyOfRef), ["b", "a"]);
	});

	it("refuses a descending sort by a summary's text field, and a field that is a text in one kind and a number in another", async (t) => {
		const Titled = testNames.workspace("titled", {
			leaf: true,
			make: { atLeast: "editor" },
			input: obj({}),
			summary: defineSummary({ version: 1, schema: obj({ title: str() }), fields: ["title"] }),
		});
		const Numbered = testNames.workspace("numbered", {
			leaf: true,
			make: { atLeast: "editor" },
			input: obj({}),
			summary: defineSummary({ version: 1, schema: obj({ title: int() }), fields: ["title"] }),
		});
		const { world } = await setUp(t, probeKinds([Titled, Numbered]));
		const open = (kinds: KindName[], dir: "asc" | "desc") =>
			world.views.open(`title-${dir}-${kinds.length}`, {
				viewer: { kind: "person", person: ids.person("owner") },
				under: ids.workspace("coding"),
				rows: { kind: "kinds", kinds },
				depth: "here",
				sort: [{ by: "summary", field: "title", dir }],
			});
		assert.throws(() => open([Titled.name], "desc"), /is a text: it sorts ascending/);
		assert.throws(() => open([Titled.name, Numbered.name], "asc"), /holds texts and numbers/);
		assert.equal(open([Numbered.name], "desc").rows.length, 0);
	});

	it("orders by the folded name: case and accents dropped, the id breaking ties", async (t) => {
		const { world, write, put } = await setUp(t);
		await write((tx) => {
			for (const name of ["Zebra", "apple", "Ärger", "Arm"]) put.line(tx, ids.workspace(name), ids.workspace("p2"));
		});
		const view = world.views.open("by-name", {
			viewer: { kind: "person", person: ids.person("owner") },
			under: ids.workspace("p2"),
			depth: "here",
			rows: { kind: "kinds", kinds: [TestArea.name] },
			sort: [{ by: "name", dir: "asc" }],
		});
		assert.deepEqual(view.rows.map(keyOfRef), ["apple", "Ärger", "Arm", "Zebra"]);
	});

	it("a group viewer sees what a person in that group alone would: a private session it is put in, not another", async (t) => {
		const { world, write, put } = await setUp(t);
		await write((tx) => {
			put.line(tx, ids.workspace("shared"), ids.workspace("p1"), { kind: Session.name, private: true });
			put.role(tx, ids.workspace("shared"), { kind: "group", group: ids.group("team") }, "editor");
			put.line(tx, ids.workspace("private"), ids.workspace("p1"), { kind: Session.name, private: true });
			put.role(tx, ids.workspace("private"), { kind: "person", person: ids.person("cy") }, "editor");
		});
		const view = world.views.open("team", specs().get("team-projects")!);
		assert.deepEqual(view.rows.map(keyOfRef), ["shared"]);
	});

	it("a mass change of what rows show tells their windows, though their records are the same", async (t) => {
		const { world, write, put, tables } = await setUp(t);
		await write((tx) => {
			for (let i = 0; i < 16; i++) put.board(tx, ids.thing(`b${i}`), ids.workspace("p1"));
		});
		const view = world.views.open("everything", specs().get("everything")!);
		const told: ViewOp[] = [];
		view.observers.add((op) => told.push(op));
		await write((tx) => {
			for (let i = 0; i < 16; i++)
				tx.update(tables.things, { thing: ids.thing(`b${i}`) }, { touchedAt: ids.epochMs(9000 + i) });
		});
		assert.ok(view.counts.passes > 0);
		// One pass, the rows told whole: the same records, what they show changed.
		assert.deepEqual(
			told.map((op) => op[0]),
			["r"],
		);
	});

	it("a summary's meaning changing re-resolves and rebuilds the views reading it", async (t) => {
		const { world, write, put, tables, summaries } = await setUp(t);
		await write((tx) => {
			sessionsIn(put, tx, ids.workspace("p1"), ["aa", "bb", "cc"]);
			for (const id of ["aa", "bb", "cc"])
				tx.update(
					tables.workspaces,
					{ workspace: ids.workspace(id) },
					{ summary: { answeredAt: ids.epochMs(5) }, summaryVersion: 1 },
				);
		});
		const answered: ViewSpec = {
			viewer: { kind: "person", person: ids.person("ada") },
			rows: { kind: "kinds", kinds: [Session.name] },
			under: ids.workspace("p1"),
			depth: "here",
			// Answered after 0 (the clock at its start).
			where: { op: "within", field: "summary.answeredAt", ms: RECENT_MS },
			sort: [{ by: "name", dir: "asc" }],
		};
		const view = world.views.open("answered", answered);
		assert.deepEqual(view.rows.map(keyOfRef), ["aa", "bb", "cc"]);
		// The kind's next summary judged: every row reads migrated (answeredAt 5 becomes 0), the view built again at once.
		summaries.judge(
			Session.name,
			defineSummary({
				version: 2,
				schema: obj({ answeredAt: opt(int()) }),
				fields: ["answeredAt"],
				migrate: () => ({ answeredAt: ids.epochMs(0) }),
			}),
			context,
		);
		world.views.redeclared();
		assert.deepEqual(view.rows.map(keyOfRef), []);
		await write((tx) =>
			tx.update(
				tables.workspaces,
				{ workspace: ids.workspace("aa") },
				{ summary: { answeredAt: ids.epochMs(9) }, summaryVersion: 2 },
			),
		);
		assert.deepEqual(view.rows.map(keyOfRef), ["aa"]);
	});

	it("a container that lost its last child is ordered by its own name again; removed subtrees keep no names", async (t) => {
		const { world, write, put, tables } = await setUp(t);
		await write((tx) => {
			put.line(tx, ids.workspace("a"), ids.workspace("p1"));
			put.line(tx, ids.workspace("child"), ids.workspace("a"));
			put.board(tx, ids.thing("in-a"), ids.workspace("a"));
			put.board(tx, ids.thing("in-child"), ids.workspace("child"));
			put.line(tx, ids.workspace("m"), ids.workspace("p1"));
			put.board(tx, ids.thing("in-m"), ids.workspace("m"));
		});
		const view = world.views.open("everything", {
			...specs().get("everything")!,
			rows: { kind: "kinds", kinds: [Board.name] },
		});
		const paths = world.views.held().paths;
		await write((tx) => {
			tx.delete(tables.workspaces, { workspace: ids.workspace("child") });
			tx.delete(tables.places, { thing: ids.thing("in-child") });
		});
		await write((tx) => tx.update(tables.workspaces, { workspace: ids.workspace("a") }, { name: "z", sort: "z" }));
		assert.deepEqual(view.rows.map(keyOfRef), ["in-m@m", "in-a@a"]);
		assert.ok(world.views.held().paths <= paths, `${world.views.held().paths} names kept, ${paths} before`);
	});

	it("tells a held view about a newly visible session in a single update", async (t) => {
		const { world, write, put, tables } = await setUp(t);
		const view = world.views.open("project-ada", relevant(ids.person("ada"), ids.workspace("p1")));
		const told: string[][] = [];
		view.observers.add(() => told.push(view.rows.map(keyOfRef)));
		await write((tx) => {
			put.line(tx, ids.workspace("s-new"), ids.workspace("p1"), { kind: Session.name });
			put.role(tx, ids.workspace("s-new"), { kind: "person", person: ids.person("ada") }, "editor");
			tx.update(tables.workspaces, { workspace: ids.workspace("s-new") }, { touchedAt: ids.epochMs(10) });
		});
		assert.deepEqual(told, [["s-new"]]);
	});

	it("sorts every number, the largest safe one and negatives too, and missing ones last either way", async (t) => {
		const { world, write, put, tables } = await setUp(t);
		const values: Record<string, number | undefined> = {
			none: undefined,
			one: 1,
			big: Number.MAX_SAFE_INTEGER,
			low: -Number.MAX_SAFE_INTEGER,
		};
		await write((tx) => {
			sessionsIn(put, tx, ids.workspace("p1"), Object.keys(values));
			for (const [id, answeredAt] of Object.entries(values))
				tx.update(
					tables.workspaces,
					{ workspace: ids.workspace(id) },
					{ summary: answeredAt === undefined ? {} : { answeredAt }, summaryVersion: 1 },
				);
		});
		for (const [dir, order] of [
			["desc", ["big", "one", "low", "none"]],
			["asc", ["low", "one", "big", "none"]],
		] as const) {
			const view = world.views.open(`n-${dir}`, {
				viewer: { kind: "person", person: ids.person("ada") },
				rows: { kind: "kinds", kinds: [Session.name] },
				under: ids.workspace("p1"),
				depth: "here",
				sort: [{ by: "summary", field: "answeredAt", dir }],
			});
			const projected = view.rows.map((ref) => view.project(ref));
			assert.deepEqual(view.rows.map(keyOfRef), order, dir);
			assert.deepEqual(
				projected.map(({ m1 }) => m1),
				[false, false, false, true],
				dir,
			);
			assert.equal(projected.at(-1)?.n1, 0, "a missing number has no numeric sort value");
			assert.deepEqual(
				[...projected].sort((a, b) => SelectionRowOrder.compare(a, b)),
				projected,
				dir,
			);
		}
	});

	it("refuses a summary field a selected kind doesn't declare, a kind with no summary too", async (t) => {
		const { world } = await setUp(t);
		assert.throws(
			() =>
				world.views.open("plain", {
					viewer: { kind: "person", person: ids.person("ada") },
					rows: { kind: "kinds", kinds: [TestArea.name] },
					under: ids.workspace("coding"),
					depth: "here",
					sort: [{ by: "summary", field: "fictional", dir: "asc" }],
				}),
			(error) => isChordError(error, "invalid"),
		);
	});

	it("unread (a read-at before its activity, none stored) and pinned at its fallback mean what they say", async (t) => {
		const { world, write, put, tables } = await setUp(t);
		await write((tx) => {
			sessionsIn(put, tx, ids.workspace("p1"), ["read", "unread", "never"]);
			for (const id of ["read", "unread", "never"])
				tx.update(tables.workspaces, { workspace: ids.workspace(id) }, { touchedAt: ids.epochMs(100) });
			tx.put(tables.marks, { person: ids.person("ada"), row: ids.thing("read"), mark: ReadAt.name, value: 150 });
			tx.put(tables.marks, { person: ids.person("ada"), row: ids.thing("unread"), mark: ReadAt.name, value: 50 });
			tx.put(tables.marks, { person: ids.person("ada"), row: ids.thing("read"), mark: Pinned.name, value: true });
		});
		const base: Omit<ViewSpec, "where"> = {
			viewer: { kind: "person", person: ids.person("ada") },
			rows: { kind: "kinds", kinds: [Session.name] },
			under: ids.workspace("p1"),
			depth: "here",
			sort: [{ by: "name", dir: "asc" }],
		};
		const unread = world.views.open("unread", {
			...base,
			where: { op: "before", mark: ReadAt.name, field: "touchedAt" },
		});
		assert.deepEqual(unread.rows.map(keyOfRef), ["unread"]);
		const notPinned = world.views.open("not-pinned", {
			...base,
			where: { op: "mine", mark: Pinned.name, value: false },
		});
		assert.deepEqual(notPinned.rows.map(keyOfRef), ["never", "unread"]);
	});
});

describe("a children list's level and its rows (Astra, round 1)", () => {
	const asker = { kind: "person", person: ids.person("ann") } as const;
	const by = { kind: "plugin", plugin: ids.plugin("test.maker") } as const;
	const ann = {
		person: ids.person("ann"),
		name: "Ann",
		owner: 1,
		madeBy: by,
		madeByKey: sourceKey({ kind: "plugin", plugin: ids.plugin("test.maker") }),
	} as const;
	const quiet = { advance() {}, end() {} };

	// Astra 3: projecting walked the mark registry and put each fallback on every row.
	it("carries on each row only the marks its viewer has stored, however many marks are declared", async (t) => {
		const marks = [
			plugin("coding").mark("pin", bool(), false),
			plugin("coding").mark("read", bool(), false),
			plugin("notes").mark("star", bool(), false),
		];
		const { world, put, write, tables } = await probe(t, probeKinds([], marks));
		await write((tx) => {
			put.line(tx, ids.workspace("pi"));
			tx.put(tables.persons, ann);
			// The owner's Admin row at Pi, as the store writes it with the owner flag.
			put.role(tx, ids.workspace("pi"), asker, "admin");
		});
		for (let batch = 0; batch < 10; batch++) {
			await write((tx) => {
				for (let i = 1000 * batch; i < 1000 * (batch + 1); i++)
					put.line(tx, ids.workspace(`w${i}`), ids.workspace("pi"));
			});
		}
		await write((tx) =>
			tx.put(tables.marks, { person: ids.person("ann"), row: ids.thing("w0"), mark: "coding.pin", value: true }),
		);
		const held = (await world.attachChildren({ viewer: asker, workspace: ids.workspace("pi") }, quiet))!;
		assert.equal(held.value.length, 10_000);
		let entries = 0;
		for (const ref of held.value) {
			assert.ok(!isThing(ref));
			const { presence } = held.projectChild(ref);
			if (presence.kind === "present") entries += Object.keys(presence.marks).length;
		}
		held.detach();
		assert.equal(entries, 1);
	});

	// Astra 6: a pin evaluated its row in every view of its person, wherever it sat.
	it("evaluates a mark's row only in its person's views whose scope can hold it", async (t) => {
		const pin = testNames.mark("pinned", bool(), false);
		const { world, put, write, tables } = await probe(t, probeKinds([], [pin]));
		await write((tx) => {
			put.line(tx, ids.workspace("pi"));
			tx.put(tables.persons, ann);
			// The owner's Admin row at Pi, as the store writes it with the owner flag.
			put.role(tx, ids.workspace("pi"), asker, "admin");
			for (let i = 0; i < 12; i++) {
				put.line(tx, ids.workspace(`p${i}`), ids.workspace("pi"));
				put.line(tx, ids.workspace(`s${i}`), ids.workspace(`p${i}`));
			}
		});
		const holds = await Promise.all(
			Array.from(
				{ length: 12 },
				async (_, i) => (await world.attachChildren({ viewer: asker, workspace: ids.workspace(`p${i}`) }, quiet))!,
			),
		);
		const before = holds.map((hold) => hold.view.counts.evaluated);
		await write((tx) =>
			tx.put(tables.marks, { person: ids.person("ann"), row: ids.thing("s0"), mark: pin.name, value: true }),
		);
		assert.deepEqual(
			holds.map((hold, i) => hold.view.counts.evaluated - before[i]!),
			[1, ...Array(11).fill(0)],
		);
		for (const hold of holds) hold.detach();
	});

	it("is built again when a registered workspace kind's summary in use changes (its rows' summaries read anew)", async (t) => {
		const { world, put, write, tables } = await probe(t);
		await write((tx) => {
			put.line(tx, ids.workspace("pi"));
			put.line(tx, ids.workspace("a"), ids.workspace("pi"));
			tx.put(tables.persons, ann);
			// The owner's Admin row at Pi, as the store writes it with the owner flag.
			put.role(tx, ids.workspace("pi"), asker, "admin");
		});
		let told = 0;
		const held = (await world.attachChildren(
			{ viewer: asker, workspace: ids.workspace("pi") },
			{
				advance: () => {
					told++;
				},
				end() {},
			},
		))!;
		world.views.redeclaredFor([TestArea.name]);
		assert.equal(told, 1);
		held.detach();
	});

	// Astra 4: a workspace whose kind no plugin registers dropped out of its parent's level.
	it("keeps a workspace of a kind no plugin registers in its parent's level, the way to what is below it", async (t) => {
		const { world, put, write, tables } = await probe(t);
		await write((tx) => {
			put.line(tx, ids.workspace("pi"));
			put.line(tx, ids.workspace("project"), ids.workspace("pi"), { kind: ids.kind("absent.project") });
			put.line(tx, ids.workspace("notes"), ids.workspace("project"));
			tx.put(tables.persons, ann);
			// The owner's Admin row at Pi, as the store writes it with the owner flag.
			put.role(tx, ids.workspace("pi"), asker, "admin");
		});
		const level = async (workspace: WorkspaceId) => {
			const held = (await world.attachChildren({ viewer: asker, workspace }, quiet))!;
			const names = held.value.map((ref) => held.project(ref).name);
			held.detach();
			return names;
		};
		assert.deepEqual(await level(ids.workspace("project")), ["notes"]);
		assert.deepEqual(await level(ids.workspace("pi")), ["project"]);
	});
});

describe("a view's time windows", () => {
	/** The owner's view of the sessions right in p1 passing `where`, newest first (the owner sees every line). */
	const windowed = (where: ViewSpec["where"]): ViewSpec => ({
		viewer: { kind: "person", person: ids.person("owner") },
		rows: { kind: "kinds", kinds: [Session.name] },
		under: ids.workspace("p1"),
		depth: "here",
		where,
		sort: [{ by: "touchedAt", dir: "desc" }],
	});
	/** A window of 300 ms: at the clock's start (1000), rows touched after 700. */
	const WINDOW_MS = 300;
	const recent = windowed({ op: "within", field: "touchedAt", ms: WINDOW_MS });

	/** Sessions in p1, each touched at its time (and with its attention, when given). */
	async function touched(
		p: Awaited<ReturnType<typeof setUp>>,
		sessions: Readonly<Record<string, number>>,
		attention: Readonly<Record<string, "working">> = {},
	) {
		await p.write((tx) => {
			sessionsIn(p.put, tx, ids.workspace("p1"), Object.keys(sessions));
			for (const [id, at] of Object.entries(sessions))
				tx.update(
					p.tables.workspaces,
					{ workspace: ids.workspace(id) },
					{ touchedAt: ids.epochMs(at), attention: attention[id] ?? "none" },
				);
		});
	}

	it("lists a row inside its window, and takes it out as the window ends, told as one splice", async (t) => {
		const p = await setUp(t);
		// At 1000, a window of 300: 900 and 750 in, 650 out.
		await touched(p, { s1: 900, s2: 750, s3: 650 });
		const view = p.world.views.open("recent", recent);
		assert.deepEqual(view.rows.map(keyOfRef), ["s1", "s2"], "inside the window at 1000: 900 and 750");
		assert.equal(p.world.views.held().expiring, 2, "the two rows kept through the window are queued");
		const told: ViewOp[] = [];
		view.observers.add((op) => told.push(op));
		p.clock.advance(49);
		assert.deepEqual(view.rows.map(keyOfRef), ["s1", "s2"], "s2's window ends at 1050");
		p.clock.advance(1);
		assert.deepEqual(view.rows.map(keyOfRef), ["s1"], "s2 left as its window ended at 1050");
		assert.deepEqual(told, [["p", [], 1, 1, []]]);
		assert.equal(p.world.views.held().expiring, 1);
		p.clock.advance(150);
		assert.deepEqual(view.rows.map(keyOfRef), []);
		assert.equal(p.world.views.held().expiring, 0);
		assert.equal(p.clock.armed, 0);
	});

	it("keeps a row touched again, its time moved, not added", async (t) => {
		const p = await setUp(t);
		await touched(p, { s1: 900, s2: 750 });
		const view = p.world.views.open("recent", recent);
		await p.write((tx) =>
			tx.update(p.tables.workspaces, { workspace: ids.workspace("s2") }, { touchedAt: ids.epochMs(1000) }),
		);
		assert.equal(p.world.views.held().expiring, 2);
		p.clock.advance(250);
		assert.deepEqual(view.rows.map(keyOfRef), ["s2"], "s1's window ended at 1200, s2's is at 1300");
		p.clock.advance(50);
		assert.deepEqual(view.rows.map(keyOfRef), []);
	});

	it("evaluates the whole where again: a row an `or` keeps otherwise stays, one an `and` needs leaves", async (t) => {
		const p = await setUp(t);
		await touched(p, { s1: 900, s2: 900 }, { s1: "working" });
		const window: Condition = { op: "within", field: "touchedAt", ms: WINDOW_MS };
		const busy: Condition = { op: "attention", values: ["working"] };
		const either = p.world.views.open("either", windowed({ op: "or", conditions: [window, busy] }));
		const both = p.world.views.open("both", windowed({ op: "and", conditions: [window, busy] }));
		assert.deepEqual(either.rows.map(keyOfRef), ["s1", "s2"]);
		assert.deepEqual(both.rows.map(keyOfRef), ["s1"]);
		p.clock.advance(200);
		assert.deepEqual(either.rows.map(keyOfRef), ["s1"], "still working");
		assert.deepEqual(both.rows.map(keyOfRef), []);
		// Kept by `attention` alone: nothing left to age out.
		assert.equal(p.world.views.held().expiring, 0);
	});

	it("ages out by a summary's field, and a thing's row at its link", async (t) => {
		const p = await setUp(t);
		await p.write((tx) => {
			sessionsIn(p.put, tx, ids.workspace("p1"), ["s1"]);
			tx.update(
				p.tables.workspaces,
				{ workspace: ids.workspace("s1") },
				{ summary: { answeredAt: ids.epochMs(950) }, summaryVersion: 1 },
			);
			p.put.board(tx, ids.thing("board"), ids.workspace("p1"));
			tx.update(p.tables.things, { thing: ids.thing("board") }, { touchedAt: ids.epochMs(900) });
		});
		const answered = p.world.views.open(
			"answered",
			windowed({ op: "within", field: "summary.answeredAt", ms: WINDOW_MS }),
		);
		const boards = p.world.views.open("boards", {
			...recent,
			rows: { kind: "kinds", kinds: [Board.name] },
		});
		assert.deepEqual([answered.rows.map(keyOfRef), boards.rows.map(keyOfRef)], [["s1"], ["board@p1"]]);
		p.clock.advance(200);
		assert.deepEqual([answered.rows.map(keyOfRef), boards.rows.map(keyOfRef)], [["s1"], []]);
		p.clock.advance(50);
		assert.deepEqual(answered.rows.map(keyOfRef), []);
	});

	it("queues nothing for views without a window, and leaves nothing for one closed or built again", async (t) => {
		const p = await setUp(t);
		await touched(p, { s1: 900, s2: 800 });
		p.world.views.open("projects-ada", specs().get("projects-ada")!);
		p.world.views.open("newest-ada", specs().get("newest-ada")!);
		assert.equal(p.world.views.held().expiring, 0);
		assert.equal(p.clock.armed, 0);
		const view = p.world.views.open("recent", recent);
		assert.equal(p.world.views.held().expiring, 2);
		p.world.views.redeclared();
		assert.equal(p.world.views.held().expiring, 2, "built again: its rows' times anew, none twice");
		p.world.views.close(view);
		assert.equal(p.world.views.held().expiring, 0);
	});

	it("measures from now when a World opens its view: one made after the window ended lists the row not", async (t) => {
		const p = await setUp(t);
		await touched(p, { s1: 900, s2: 750 });
		p.clock.advance(100);
		const later = p.fresh();
		try {
			assert.deepEqual(later.views.open("recent", recent).rows.map(keyOfRef), ["s1"]);
		} finally {
			later.close();
		}
	});

	it("plans a `here` window through the newest lines, down to the window's start", async (t) => {
		const p = await setUp(t);
		await touched(p, { s1: 900, s2: 800, s3: 600, s4: 500, s5: 400, s6: 300 });
		const view = p.world.views.open("recent", recent);
		assert.deepEqual(view.rows.map(keyOfRef), ["s1", "s2"]);
		assert.equal(view.counts.evaluated, 2, "only the lines inside the window are evaluated");
	});

	it("arms one timer for a build, however many rows it queues (Astra, round 1)", async (t) => {
		const p = await setUp(t);
		const sessions: Record<string, number> = {};
		// 100 distinct times inside the window, the newest first in the plan's walk: each a new earliest entry.
		for (let i = 0; i < 100; i++) sessions[`s${i}`] = 801 + i;
		await touched(p, sessions);
		const armed = t.mock.method(p.clock, "setTimer");
		const view = p.world.views.open("recent", recent);
		assert.equal(view.rows.length, 100);
		assert.equal(armed.mock.callCount(), 1, "one timer armed for the build");
	});

	it("disarms its timer when the World closes", async (t) => {
		const p = await setUp(t);
		await touched(p, { s1: 900 });
		const other = p.fresh();
		other.views.open("recent", recent);
		assert.equal(p.clock.armed, 1);
		other.close();
		assert.equal(p.clock.armed, 0);
	});
});

describe("the server's views, and a viewer who sees every line", () => {
	it("shows the server every line and thing below, with no marks: a person's pin reaches it not", async (t) => {
		const p = await setUp(t);
		await p.write((tx) => {
			sessionsIn(p.put, tx, ids.workspace("p1"), ["s1", "s2"]);
			p.put.board(tx, ids.thing("board"), ids.workspace("p2"));
			tx.put(p.tables.marks, {
				person: ids.person("ada"),
				row: ids.workspace("s1"),
				mark: Pinned.name,
				value: true,
			});
		});
		const everything = p.world.views.open("server-everything", {
			viewer: { kind: "server" },
			rows: { kind: "all" },
			under: ids.workspace("coding"),
			depth: "everything",
			sort: [],
		});
		assert.deepEqual(everything.rows.map(keyOfRef).sort(), ["board@p2", "p0", "p1", "p2", "p3", "s1", "s2"]);
		const pinned = p.world.views.open("server-pinned", {
			viewer: { kind: "server" },
			rows: { kind: "kinds", kinds: [Session.name] },
			under: ids.workspace("p1"),
			depth: "here",
			where: { op: "mine", mark: Pinned.name, value: true },
			sort: [],
		});
		assert.deepEqual(pinned.rows.map(keyOfRef), []);
		const unpinned = p.world.views.open("server-unpinned", {
			viewer: { kind: "server" },
			rows: { kind: "kinds", kinds: [Session.name] },
			under: ids.workspace("p1"),
			depth: "here",
			where: { op: "mine", mark: Pinned.name, value: false },
			sort: [],
		});
		assert.deepEqual(unpinned.rows.map(keyOfRef), ["s1", "s2"]);
		assert.deepEqual(unpinned.project(unpinned.rows[0]!).marks, {});
	});

	it("rebuilds no view of one who sees every line (the server, an owner) for a member change; a person's", async (t) => {
		const p = await setUp(t);
		await p.write((tx) => sessionsIn(p.put, tx, ids.workspace("p1"), ["s1", "s2", "s3"]));
		const spec = (viewer: ViewSpec["viewer"]): ViewSpec => ({
			viewer,
			rows: { kind: "kinds", kinds: [Session.name] },
			under: ids.workspace("pi"),
			depth: "everything",
			sort: [],
		});
		const server = p.world.views.open("server", spec({ kind: "server" }));
		const owner = p.world.views.open("owner", spec({ kind: "person", person: ids.person("owner") }));
		const cy = p.world.views.open("cy", spec({ kind: "person", person: ids.person("cy") }));
		const before = [server, owner, cy].map((view) => view.counts.evaluated);
		await p.write((tx) =>
			p.put.role(tx, ids.workspace("coding"), { kind: "person", person: ids.person("cy") }, "viewer"),
		);
		const after = [server, owner, cy].map((view, i) => view.counts.evaluated - before[i]!);
		assert.deepEqual(after.slice(0, 2), [0, 0], "the server's and the owner's views are not built again");
		assert.ok(after[2]! > 0, "a person's view is built again");
		assert.deepEqual(server.rows.map(keyOfRef), ["s1", "s2", "s3"]);
	});
});
