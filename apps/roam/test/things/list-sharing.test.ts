// Share and Locate: role provenance, visible names, owners, and live changes on held lists.

import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import {
	arr,
	callerKeyOf,
	BACKGROUND_CONTEXT as context,
	Locate,
	NO_TIME,
	NOT_ASKED,
	type Party,
	type PartyKey,
	type PersonId,
	type PiRoamPrincipal,
	type Source,
	sessionOf,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ids, within } from "@earendil-works/pi-roam/v1/testing";
import { GroupAccess } from "../../src/things/contract.server.ts";
import { partyKey, sourceKey } from "../../src/things/contract.ts";
import { hereOf, shareList, shareRow } from "../../src/things/list-rows.ts";
import {
	InviteAgents,
	PartyInherited,
	PersonRoles,
	PrivatePreview,
	ShareList,
	ShareRow,
} from "../../src/things/lists.ts";
import { thingsPlugin } from "../../src/things/plugin.ts";
import type { World as Engine } from "../../src/things/world.ts";
import { defined } from "../defined.ts";
import { holdSweeps } from "./held-sweeps.ts";
import { Kit, TestArea } from "./kinds.ts";
import { BY, listWorld, PROBE_PERSON, readListValue } from "./list-fixture.ts";
import { probe } from "./world-probe.ts";

const ShareRows = arr(ShareRow);

function setterName(by: ShareRow["by"] | undefined): string | undefined {
	return by?.kind === "person" || by?.kind === "agent" ? by.name : undefined;
}

await Promise.all([
	describe("a workspace's people (the share list)", async () => {
		await Promise.all([
			it("lists every party with a role there, for anyone present; a party's own None row takes it out", async (t) => {
				const { store, pi, plain, role, person, sharePeople } = await listWorld(t);
				const team = await plain(pi, "Team");
				const deploy = await plain(team, "Deploy");
				const ann = await person("Ann", team);
				const bob = await person("Bob", team);
				await role(deploy, bob.party, "none");
				const guests = await store.makeGroup(
					{ name: "Guests", managedBy: { kind: "workspace", workspace: deploy } },
					context,
				);
				const kim = await person("Kim");
				await store.addToGroup({ group: guests, person: kim.id, source: BY }, context);
				await role(deploy, { kind: "group", group: guests }, "viewer");
				// The store's owner (the machine's user), renamed apart from Ann: listed for everyone, through their Pi row.
				await store.renamePerson({ person: (await store.machineOwner({}, context)).person, name: "Olga" }, context);
				const places = { [pi]: "Pi", [team]: "Team" };
				const listed = ["Ann (Team) editor", "Guests (here) viewer", "Olga (Pi) admin owner"];
				assert.deepEqual(await sharePeople(ann.principal, deploy, places), listed);
				// A Viewer through a group sees the same list (anyone with a role sees the people list).
				assert.deepEqual(await sharePeople(kim.principal, deploy, places), listed);
				const lea = await person("Lea", deploy, "participant");
				assert.deepEqual(await sharePeople(lea.principal, deploy, places), [
					"Ann (Team) editor",
					"Guests (here) viewer",
					"Lea (here) participant",
					"Olga (Pi) admin owner",
				]);
				// Bob is not present at Deploy: denied.
				await assert.rejects(sharePeople(bob.principal, deploy, places), /denied|not/i);
			}),

			it("lists the parties with a row on a thing beside the workspace's, each from where its row sits", async (t) => {
				const { store, pi, plain, board, role, person, sharePeople } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team);
				const kim = await person("Kim");
				const plan = await board(team, "Plan");
				await role(team, kim.party, "viewer", plan);
				await store.renamePerson({ person: (await store.machineOwner({}, context)).person, name: "Olga" }, context);
				const places = { [pi]: "Pi", [team]: "Team" };
				assert.deepEqual(await sharePeople(ann.principal, team, places, plan), [
					"Ann (Team) editor",
					"Kim (here) viewer",
					"Olga (Pi) admin owner",
				]);
				// Kim, let in on the plan only, is no party of Team itself.
				assert.deepEqual(await sharePeople(ann.principal, team, places), [
					"Ann (here) editor",
					"Olga (Pi) admin owner",
				]);
			}),

			// ERNDL-1503 step 3: Share's "Why?" says a row came through an invite link and names the link's maker.
			it("says a row an invite link wrote came through the link, naming its maker", async (t) => {
				const { store, pi, plain, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team, "admin");
				const link = await store.createInvite({ workspace: team, role: "participant", by: ann.party }, context);
				const kim = await store.createPerson({ name: "Kim", madeBy: BY }, context);
				assert.equal((await store.redeemInvite({ link: link.link, person: kim }, context)).kind, "joined");
				await holding(
					ann.principal,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (held) => {
						const by = (party: Party) => held.rows().find((row) => row.partyKey === partyKey(party))?.by;
						const kims = by({ kind: "person", person: kim });
						assert.deepEqual(
							kims,
							{ kind: "link", maker: { kind: "person", person: ann.id, name: "Ann" } },
							"a row an invite link wrote names the link and its maker",
						);
						assert.deepEqual(
							by(ann.party),
							{ kind: "plugin", plugin: "test.maker" },
							"a row set otherwise names its setter",
						);
					},
				);
			}),

			it("names a session's agent only for a caller present in that session", async (t) => {
				const { pi, plain, role, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const session = await plain(team, "Fix the login");
				const ann = await person("Ann", team);
				const bob = await person("Bob", team);
				await role(session, ann.party, "editor");
				await role(session, bob.party, "none");
				await role(team, { kind: "agent", session: sessionOf(session) }, "editor");
				const labels = async (who: PiRoamPrincipal) => {
					let seen: readonly { partyKey: PartyKey; name: string }[] = [];
					await holding(
						who,
						(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
						async (held) => {
							seen = held.rows();
						},
					);
					return seen.filter(({ partyKey: key }) => key.startsWith("agent/")).map(({ name }) => name);
				};
				assert.deepEqual(await labels(ann.principal), ["Fix the login"]);
				assert.deepEqual(await labels(bob.principal), [""]);
			}),
		]);
	}),

	describe("the owners' rows", async () => {
		await Promise.all([
			it("lists every owner from Pi by their Admin row there, also one given a lower role or None below", async (t) => {
				const { store, pi, plain, role, person, sharePeople } = await listWorld(t);
				const owner = await store.machineOwner({}, context);
				await store.renamePerson({ person: owner.person, name: "Olga" }, context);
				const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: "Olga" };
				const team = await plain(pi, "Team");
				const deploy = await plain(team, "Deploy");
				const ann = await person("Ann", team);
				const places = { [pi]: "Pi", [team]: "Team" };
				assert.deepEqual(
					await sharePeople(asOwner, pi, places),
					["Olga (here) admin owner"],
					"the owner's own row in Pi, from here",
				);
				assert.deepEqual(
					await sharePeople(ann.principal, deploy, places),
					["Ann (Team) editor", "Olga (Pi) admin owner"],
					"the owner's row at Deploy, from Pi",
				);
				assert.deepEqual(
					await sharePeople(asOwner, deploy, places),
					["Ann (Team) editor", "Olga (Pi) admin owner"],
					"the owner's own",
				);
				// An Editor row at Team and a None row at Deploy: an Admin row from above passes both (who wins, row 9).
				const olga: Party = { kind: "person", person: owner.person };
				await role(team, olga, "editor");
				await role(deploy, olga, "none");
				assert.deepEqual(
					await sharePeople(ann.principal, deploy, places),
					["Ann (Team) editor", "Olga (Pi) admin owner"],
					"an owner given Editor at Team and None at Deploy: one row, from Pi, Admin",
				);
				assert.deepEqual(await sharePeople(ann.principal, team, places), [
					"Ann (here) editor",
					"Olga (Pi) admin owner",
				]);
			}),

			it("lists a person made an owner, marked, from Pi, in every people list live, and drops them taken off", async (t) => {
				const { store, pi, plain, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team);
				const kim = await person("Kim");
				const places = { [pi]: "Pi", [team]: "Team" };
				await store.renamePerson({ person: (await store.machineOwner({}, context)).person, name: "Olga" }, context);
				await holding(
					ann.principal,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (held, ctx) => {
						const shown = () =>
							held
								.rows()
								.map(
									({ name, from, role, owner }) =>
										`${name} (${from === null ? "here" : places[from]}) ${role}${owner ? " owner" : ""}`,
								);
						await store.setOwner({ person: kim.id, owner: true }, context);
						await until(
							held.ref.list,
							() => shown().includes("Kim (Pi) admin owner"),
							within("Kim an owner", ctx),
						);
						await store.setOwner({ person: kim.id, owner: false }, context);
						await until(
							held.ref.list,
							() => !shown().some((row) => row.startsWith("Kim")),
							within("Kim taken off", ctx),
						);
						assert.deepEqual(shown(), ["Ann (here) editor", "Olga (Pi) admin owner"]);
					},
				);
			}),

			it("shows an owner by their Pi row whatever nearer Admin row they have: a maker's, a group's", async (t) => {
				const { store, pi, plain, role, person, holding } = await listWorld(t);
				// Astra, ERNDL-1787 round 1: the share list credited ownership to the owner's nearer Admin row (Team's maker).
				const ann = await person("Ann");
				const team = await store.makeWorkspace(
					{ kind: TestArea.name, workspace: pi, name: "Team", input: {}, by: { kind: "person", person: ann.id } },
					context,
				);
				const deploy = await plain(team, "Deploy");
				const bea = await person("Bea");
				const admins = await store.makeGroup({ name: "Admins", managedBy: { kind: "people" } }, context);
				await store.addToGroup({ group: admins, person: bea.id, source: BY }, context);
				await role(deploy, { kind: "group", group: admins }, "admin");
				const owner = await store.machineOwner({}, context);
				const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: owner.name };
				type Row = ShareRow;
				const shown = async (workspace: WorkspaceId, who: PersonId) => {
					let found: Row | undefined;
					await holding(
						asOwner,
						(ctx, options) => ctx.get(ShareList, { workspace, thing: NOT_ASKED.thing }, options),
						async (held) => {
							found = held.rows().find((row) => row.party.kind === "person" && row.party.person === who);
						},
					);
					return found === undefined ? undefined : [found.owner, found.from, found.by];
				};
				const BY_OWNER = { kind: "system", as: "owner" };
				assert.deepEqual(await shown(team, ann.id), [false, null, { kind: "system", as: "maker" }]);
				await store.setOwner({ person: ann.id, owner: true }, context);
				await store.setOwner({ person: bea.id, owner: true }, context);
				assert.deepEqual(await shown(team, ann.id), [true, pi, BY_OWNER], "Ann, Team's maker, an owner from Pi");
				assert.deepEqual(
					await shown(deploy, bea.id),
					[true, pi, BY_OWNER],
					"Bea, Admin at Deploy by a group, from Pi",
				);
				await store.setOwner({ person: ann.id, owner: false }, context);
				assert.deepEqual(
					await shown(team, ann.id),
					[false, null, { kind: "system", as: "maker" }],
					"taken off: her maker row again",
				);
			}),

			it("reads no person beyond those with a row on the path (the owner by their Pi row)", async (t: TestContext) => {
				const { engine, pi, plain, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team);
				const others = new Set<string>();
				for (let i = 0; i < 30; i++) {
					others.add((await person(`P${i}`)).id);
				}
				const get = engine.c.persons.get.bind(engine.c.persons);
				let read = 0;
				t.mock.method(engine.c.persons, "get", (key: { readonly person: PersonId }) => {
					if (others.has(key.person)) {
						read++;
					}
					return get(key);
				});
				// Astra, ERNDL-1524 round 1: a scan of every person (`rows()`) passed a count of `get` alone.
				const scans = t.mock.method(engine.c.persons, "rows");
				await holding(
					ann.principal,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (held) => {
						assert.equal(held.rows().length, 2);
					},
				);
				assert.deepEqual([read, scans.mock.callCount()], [0, 0], "no other person read, no scan of the persons");
			}),

			// Astra, ERNDL-1524 round 1: the owner flag and the name were two reads of the same person.
			it("reads each person's row once for their row: the owner flag and the name", async (t: TestContext) => {
				const { world, put, tables, write } = await probe(t);
				await write((tx) => {
					put.line(tx, ids.workspace("pi"));
					put.line(tx, ids.workspace("w"), ids.workspace("pi"));
					for (const id of ["olga", "ada"]) {
						tx.put(tables.persons, {
							...PROBE_PERSON,
							person: ids.person(id),
							name: id,
							owner: id === "olga" ? 1 : 0,
						});
						put.role(tx, ids.workspace("w"), { kind: "person", person: ids.person(id) }, "editor");
					}
				});
				const r = world.listReads();
				const here = defined(hereOf(r, ids.workspace("w"), { kind: "person", person: ids.person("ada") }));
				const get = t.mock.method(world.c.persons, "get");
				assert.deepEqual(
					[
						shareRow(r, here, partyKey({ kind: "person", person: ids.person("olga") }), undefined)?.owner,
						shareRow(r, here, partyKey({ kind: "person", person: ids.person("ada") }), undefined)?.owner,
						get.mock.callCount(),
					],
					[true, false, 2],
					"one read per person row",
				);
			}),

			it("patches an owner flag turned on or off, or its person gone, into every share list as a fresh World lists", async (t: TestContext) => {
				const { world, fresh, write, tables, put, count } = await probe(t);
				const by = { kind: "plugin", plugin: ids.plugin("test.maker") } as const;
				const olga = {
					person: ids.person("olga"),
					name: "Olga",
					owner: 0,
					madeBy: by,
					madeByKey: sourceKey({ kind: "plugin", plugin: ids.plugin("test.maker") }),
				} as const;
				const ada = { kind: "person", person: ids.person("ada") } as const;
				await write((tx) => {
					put.line(tx, ids.workspace("pi"));
					put.line(tx, ids.workspace("team"), ids.workspace("pi"));
					put.line(tx, ids.workspace("deploy"), ids.workspace("team"));
					put.role(tx, ids.workspace("team"), ada, "editor");
					put.role(tx, ids.workspace("team"), { kind: "person", person: olga.person }, "editor");
					tx.put(tables.persons, { ...olga, person: ids.person("ada"), name: "Ada" });
					tx.put(tables.persons, olga);
				});
				const lists = async (w: Engine) => {
					const told: Record<string, readonly { readonly partyKey: PartyKey; readonly owner: boolean }[]> = {};
					const held: { readonly detach: () => void }[] = [];
					for (const workspace of ["team", "deploy"]) {
						const attached = await w.attachList(
							{ list: "share", workspace: ids.workspace(workspace), asker: ada, thing: "" },
							{
								advance: (call) => {
									if (call.kind === "value") {
										told[workspace] = readListValue(ShareRows, call.value);
									}
								},
								end: () => {},
							},
						);
						told[workspace] = readListValue(ShareRows, defined(attached).value);
						held.push(defined(attached));
					}
					const owners = () =>
						["team", "deploy"].map((at) =>
							told[at]
								.filter(({ owner }) => owner)
								.map(({ partyKey: key }) => key)
								.join(","),
						);
					return {
						owners,
						detach: () => {
							for (const one of held) {
								one.detach();
							}
						},
					};
				};
				const open = await lists(world);
				const both = async () => {
					const clean = fresh();
					const again = await lists(clean);
					const pair = [open.owners(), again.owners()];
					again.detach();
					clean.close();
					return pair;
				};
				const snaps = [await both()];
				const asked = count(thingsPlugin.id("world-lists"));
				for (const owner of [1, 0, 1]) {
					await write((tx) => tx.update(tables.persons, { person: ids.person("olga") }, { owner }));
					snaps.push(await both());
				}
				await write((tx) => tx.delete(tables.persons, { person: ids.person("olga") }));
				snaps.push(await both());
				open.detach();
				const none = ["", ""];
				const olgaKey = partyKey({ kind: "person", person: ids.person("olga") });
				const both2 = [olgaKey, olgaKey];
				assert.deepEqual(
					snaps,
					[
						[none, none],
						[both2, both2],
						[none, none],
						[both2, both2],
						[none, none],
					],
					"each list patched to the owners a fresh World lists",
				);
				// Ada's lists are patched, never asked whole: the persons changed are no asker's and decide no access there.
				assert.equal(count(thingsPlugin.id("world-lists")) - asked, 0);
			}),
		]);
	}),

	describe("a Share list and Locate follow changes", async () => {
		await Promise.all([
			it("follows a person's groups in others' share lists: one who comes to be present through a group comes in", async (t) => {
				const { store, pi, plain, role, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				await store.setPrivate({ workspace: team, private: true }, context);
				const owner = await store.machineOwner({}, context);
				const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: "Owner" };
				// Kim's own row is on Team's path (at Pi) but stops at Team (Private); the crew's row is at Team.
				const kim = await person("Kim", pi, "viewer");
				const crew = await store.makeGroup({ name: "Crew", managedBy: { kind: "people" } }, context);
				await role(team, { kind: "group", group: crew }, "participant");
				await holding(
					asOwner,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (held) => {
						const kims = () =>
							held
								.rows()
								.filter(({ name }) => name === "Kim")
								.map(({ role: given }) => given);
						assert.deepEqual(kims(), []);
						await store.addToGroup({ group: crew, person: kim.id, source: BY }, context);
						assert.deepEqual(kims(), ["participant"]);
					},
				);
			}),

			it("lists no party without a row of its own on the path: a member present through a group is the group's row", async (t) => {
				const { store, pi, plain, role, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const owner = await store.machineOwner({}, context);
				const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: "Owner" };
				const kim = await person("Kim");
				const crew = await store.makeGroup({ name: "Crew", managedBy: { kind: "people" } }, context);
				await role(team, { kind: "group", group: crew }, "viewer");
				await holding(
					asOwner,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (held) => {
						await store.addToGroup({ group: crew, person: kim.id, source: BY }, context);
						assert.ok(!held.rows().some(({ name }) => name === "Kim"));
					},
				);
			}),

			it("patches a renamed setter into the rows they set, by key: Share's set by follows their name", async (t) => {
				const { w, store, pi, plain, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team, "admin");
				const bob = await person("Bob", team, "viewer");
				await store.setRole(
					{ workspace: team, party: bob.party, role: "participant", source: BY, by: ann.party },
					context,
				);
				await holding(
					ann.principal,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (held) => {
						const setter = () => setterName(held.rows().find(({ name }) => name === "Bob")?.by);
						assert.equal(setter(), "Ann");
						const lists = w.count(thingsPlugin.id("world-lists"));
						await store.renamePerson({ person: ann.id, name: "Ann II" }, context);
						assert.deepEqual([setter(), w.count(thingsPlugin.id("world-lists")) - lists], ["Ann II", 0]);
					},
				);
			}),

			it("re-rows a row a session's agents set as its reader comes to be present in that session (the hidden-names rule)", async (t) => {
				const { store, pi, plain, role, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const lab = await plain(pi, "Lab");
				const ann = await person("Ann", team, "admin");
				const bob = await person("Bob", team, "viewer");
				const agents: Source = { kind: "agent", session: sessionOf(lab) };
				await store.setRole(
					{ workspace: team, party: bob.party, role: "participant", source: BY, by: agents },
					context,
				);
				await holding(
					ann.principal,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (held) => {
						const setter = () => setterName(held.rows().find(({ name }) => name === "Bob")?.by);
						assert.equal(setter(), "");
						await role(lab, ann.party, "editor");
						assert.equal(setter(), "Lab");
					},
				);
			}),

			// Astra, step 2's recheck: the row's setter was filed by its label, so one removed and back was named no more.
			it("names a row's setter again when its session comes back from an archive", async (t) => {
				const { store, pi, plain, role, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const lab = await plain(pi, "Lab");
				const ann = await person("Ann", team, "admin");
				const bob = await person("Bob", team, "viewer");
				await role(lab, ann.party, "editor");
				const agents: Source = { kind: "agent", session: sessionOf(lab) };
				await store.setRole(
					{ workspace: team, party: bob.party, role: "participant", source: BY, by: agents },
					context,
				);
				await holding(
					ann.principal,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (held) => {
						const setter = () => held.rows().find(({ name }) => name === "Bob")?.by;
						assert.equal(setterName(setter()), "Lab");
						await store.setArchived({ parent: pi, workspace: lab, archived: true }, context);
						assert.equal(setter()?.kind, "removed");
						await store.setArchived({ parent: pi, workspace: lab, archived: false }, context);
						assert.equal(setterName(setter()), "Lab");
					},
				);
			}),

			// Astra, step 2's final recheck: a row reading the same was not filed by the setter it names now.
			it("files a row by its new setter while it reads the same, so that setter's label patches it later", async (t) => {
				const { store, pi, plain, board, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const lab = await plain(pi, "Lab");
				const bob = await person("Bob", pi, "viewer");
				const g1 = await store.makeWorkspaceGroup({ workspace: team, name: "G1" }, context);
				const g2 = await store.makeWorkspaceGroup({ workspace: team, name: "G2" }, context);
				const owner = await store.machineOwner({}, context);
				const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: "Owner" };
				// G1's row set by a thing (shown removed), G2's by Lab's agents (removed while Lab is archived).
				const maker: Source = { kind: "thing", thing: await board(team, "Maker") };
				const agents: Source = { kind: "agent", session: sessionOf(lab) };
				await store.setRole(
					{ workspace: team, party: { kind: "group", group: g1 }, role: "editor", source: BY, by: maker },
					context,
				);
				await store.setRole(
					{ workspace: team, party: { kind: "group", group: g2 }, role: "editor", source: BY, by: agents },
					context,
				);
				await store.addToGroup({ group: g1, person: bob.id, source: BY }, context);
				await store.setArchived({ parent: pi, workspace: lab, archived: true }, context);
				await holding(
					asOwner,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (held) => {
						const row = (name: string) => held.rows().find((r) => r.name === name);
						const bobs = () => [row("Bob")?.role, row("Bob")?.by.kind];
						assert.deepEqual(bobs(), ["editor", "removed"]);
						// Bob's row comes through G2 now: it reads the same, its setter is Lab's agents.
						await store.addToGroup({ group: g2, person: bob.id, source: BY }, context);
						await store.removeFromGroup({ group: g1, person: bob.id, source: BY }, context);
						assert.deepEqual(bobs(), ["editor", "removed"]);
						await store.setArchived({ parent: pi, workspace: lab, archived: false }, context);
						assert.equal(setterName(row("G2")?.by), "Lab");
						assert.equal(setterName(row("Bob")?.by), "Lab");
					},
				);
			}),

			// The same as asked whole: a role row changing asks the list again, and Bob's row reads the same.
			it("files a row by its new setter when the list is asked whole and the row reads the same", async (t) => {
				const { store, pi, plain, board, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const lab = await plain(pi, "Lab");
				const bob = await person("Bob");
				const owner = await store.machineOwner({}, context);
				const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: "Owner" };
				const maker: Source = { kind: "thing", thing: await board(team, "Maker") };
				const agents: Source = { kind: "agent", session: sessionOf(lab) };
				await store.setRole({ workspace: team, party: bob.party, role: "editor", source: BY, by: maker }, context);
				await store.setArchived({ parent: pi, workspace: lab, archived: true }, context);
				await holding(
					asOwner,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (held) => {
						const bobs = () => held.rows().find((r) => r.name === "Bob")?.by;
						assert.equal(bobs()?.kind, "removed");
						await store.setRole(
							{ workspace: team, party: bob.party, role: "editor", source: BY, by: agents },
							context,
						);
						assert.equal(bobs()?.kind, "removed");
						await store.setArchived({ parent: pi, workspace: lab, archived: false }, context);
						assert.equal(setterName(bobs()), "Lab");
					},
				);
			}),

			// A Locate value asked again reading the same, as Share's list above.
			it("files a Locate of a person by its new setter when it is asked again and reads the same", async (t) => {
				const { store, pi, plain, board, person, locating } = await listWorld(t);
				const team = await plain(pi, "Team");
				const lab = await plain(pi, "Lab");
				const bob = await person("Bob");
				const maker: Source = { kind: "thing", thing: await board(team, "Maker") };
				const agents: Source = { kind: "agent", session: sessionOf(lab) };
				await store.setRole({ workspace: team, party: bob.party, role: "editor", source: BY, by: maker }, context);
				await store.setArchived({ parent: pi, workspace: lab, archived: true }, context);
				const located = await locating(team, bob.id);
				try {
					assert.equal(located.setter(), "removed");
					await store.setRole(
						{ workspace: team, party: bob.party, role: "editor", source: BY, by: agents },
						context,
					);
					assert.equal(located.setter(), "removed");
					await store.setArchived({ parent: pi, workspace: lab, archived: false }, context);
					assert.equal(located.setter(), "Lab");
				} finally {
					located.detach();
				}
			}),

			it("names who set the group's row a Locate of a person finds them through", async (t) => {
				const { store, pi, plain, person, locating } = await listWorld(t);
				const team = await plain(pi, "Team");
				const lab = await plain(pi, "Lab");
				const bob = await person("Bob");
				const crew = await store.makeWorkspaceGroup({ workspace: team, name: "Crew" }, context);
				const agents: Source = { kind: "agent", session: sessionOf(lab) };
				const group: Party = { kind: "group", group: crew };
				await store.setRole({ workspace: team, party: group, role: "editor", source: BY, by: agents }, context);
				await store.addToGroup({ group: crew, person: bob.id, source: BY }, context);
				await store.setArchived({ parent: pi, workspace: lab, archived: true }, context);
				const located = await locating(team, bob.id);
				try {
					assert.equal(located.setter(), "removed");
					await store.setArchived({ parent: pi, workspace: lab, archived: false }, context);
					assert.equal(located.setter(), "Lab");
				} finally {
					located.detach();
				}
			}),

			// Astra, step 2's final recheck: a patch asking about a party with no row there kept an entry for it.
			it("keeps who set a share row only for the rows there are, not for every party a patch asks about", async (t: TestContext) => {
				const { engine, pi, plain, person } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team, "admin");
				const computed = shareList(engine.listReads(), team, ann.caller, "");
				const absent = [...Array(20).keys()].map((i) =>
					partyKey({ kind: "person", person: ids.person(`absent-${i}`) }),
				);
				const set: unknown = Reflect.getOwnPropertyDescriptor(Map.prototype, "set")?.value;
				assert.ok(typeof set === "function");
				const maps = new Set<Map<unknown, unknown>>();
				const spy = t.mock.method(
					Map.prototype,
					"set",
					function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
						if (absent.some((id) => id === key)) {
							maps.add(this);
						}
						Reflect.apply(set, this, [key, value]);
						return this;
					},
				);
				try {
					for (const key of absent) {
						assert.equal(computed.rowOf(key), undefined);
					}
				} finally {
					spy.mock.restore();
				}
				assert.equal(
					[...maps].reduce((n, map) => n + absent.filter((key) => map.has(key)).length, 0),
					0,
				);
			}),

			it("patches a renamed person into the share list showing them, by key: the list is never asked whole", async (t) => {
				const { w, store, pi, plain, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team);
				const bob = await person("Bob", team);
				const key = partyKey(bob.party);
				await holding(
					ann.principal,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (people) => {
						const lists = w.count(thingsPlugin.id("world-lists"));
						const patches = w.count(thingsPlugin.id("world-patches"));
						await store.renamePerson({ person: bob.id, name: "Robert" }, context);
						// A name decides nobody's access: only Bob's row is told, in the rename's commit.
						assert.deepEqual(
							[
								people.rows().find((row) => row.partyKey === key)?.name,
								w.count(thingsPlugin.id("world-lists")) - lists,
								w.count(thingsPlugin.id("world-patches")) - patches,
							],
							["Robert", 0, 1],
						);
					},
				);
			}),

			it("patches a renamed group into the share list showing it, by key: no list asked whole, no group view asked", async (t) => {
				const { w, store, pi, plain, role, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team, "admin");
				const kids = await store.makeWorkspaceGroup({ workspace: team, name: "Kids" }, context);
				const party: Party = { kind: "group", group: kids };
				await role(team, party, "viewer");
				const key = partyKey(party);
				await holding(
					ann.principal,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (people) => {
						// Ann's view of Kids (its manager): a rename asks it nothing.
						const view = await w.host.get(
							GroupAccess,
							{ group: kids, callerKey: callerKeyOf(ann.caller) },
							context,
						);
						assert.equal(view.access.value, "change");
						const lists = w.count(thingsPlugin.id("world-lists"));
						const patches = w.count(thingsPlugin.id("world-patches"));
						const groups = w.count(thingsPlugin.id("world-group-asks"));
						await store.renameGroup({ group: kids, name: "Children" }, context);
						// A group's name decides nobody's access: only its row is told, in the rename's commit.
						assert.deepEqual(
							[
								people.rows().find((row) => row.partyKey === key)?.name,
								w.count(thingsPlugin.id("world-lists")) - lists,
								w.count(thingsPlugin.id("world-patches")) - patches,
								w.count(thingsPlugin.id("world-group-asks")) - groups,
							],
							["Children", 0, 1, 0],
							"a group's rename patches its row alone",
						);
						view.release();
					},
				);
			}),

			it("names a session's agent as the caller comes to be present in that session, wherever the list is", async (t) => {
				const { store, pi, plain, role, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const area = await plain(pi, "Area");
				const lab = await plain(area, "Lab");
				const ann = await person("Ann", team);
				const agent: Party = { kind: "agent", session: sessionOf(lab) };
				// A row for Lab's agents outside Lab makes Lab Private in the same commit.
				await role(team, agent, "editor");
				const key = partyKey(agent);
				await holding(
					ann.principal,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async (people) => {
						const label = () => people.rows().find((row) => row.partyKey === key)?.name;
						assert.equal(label(), "");
						// Astra, round 5: a presence change in the session (beside Team) never reached Team's lists.
						await role(lab, ann.party, "editor");
						assert.equal(label(), "Lab");
						await store.unsetRole({ workspace: lab, party: ann.party }, context);
						assert.equal(label(), "");
						// Above the session: an Editor of Area is stopped by Lab's Private; an Admin there passes it.
						await role(area, ann.party, "editor");
						assert.equal(label(), "");
						await role(area, ann.party, "admin");
						assert.equal(label(), "Lab");
						await store.unsetRole({ workspace: area, party: ann.party }, context);
						assert.equal(label(), "");
					},
				);
			}),
		]);
	}),

	describe("an agent's label (the hidden-names rule), re-rowed on presence", async () => {
		// Astra, round 6, item 1: a session cut and restored: its agent's row never came back in a list beside it.
		await Promise.all([
			it("brings a session's agent row back into a people list when the session comes back after a cut", async (t: TestContext) => {
				const { world, fresh, write, put, tables } = await probe(t);
				await write((tx) => {
					put.line(tx, ids.workspace("pi"));
					put.line(tx, ids.workspace("p0"), ids.workspace("pi"));
					put.line(tx, ids.workspace("p2"), ids.workspace("pi"));
					put.line(tx, ids.workspace("s"), ids.workspace("p2"));
					put.role(tx, ids.workspace("p0"), { kind: "agent", session: ids.session("s") }, "editor");
				});
				const source = {
					list: "share",
					workspace: ids.workspace("p0"),
					asker: { kind: "server" },
					thing: "",
				} as const;
				const shows = async (w: Engine) => {
					let rows: readonly { readonly partyKey: PartyKey }[] = [];
					const held = await w.attachList(source, {
						advance: (call) => {
							if (call.kind === "value") {
								rows = readListValue(ShareRows, call.value);
							}
						},
						end: () => {},
					});
					rows = readListValue(ShareRows, defined(held).value);
					return {
						has: () =>
							rows.some((row) => row.partyKey === partyKey({ kind: "agent", session: ids.session("s") })),
						detach: () => defined(held).detach(),
					};
				};
				const held = await shows(world);
				const both = async () => {
					const clean = fresh();
					const again = await shows(clean);
					const pair = [held.has(), again.has()];
					again.detach();
					clean.close();
					return pair;
				};
				const snaps = [await both()];
				const line = await tables.workspaces.get({ workspace: ids.workspace("s") }, context);
				await write((tx) => tx.delete(tables.workspaces, { workspace: ids.workspace("s") }));
				snaps.push(await both());
				await write((tx) => tx.put(tables.workspaces, defined(line)));
				snaps.push(await both());
				held.detach();
				assert.deepEqual(snaps, [
					[true, true],
					[false, false],
					[true, true],
				]);
			}),

			// Astra, round 6, item 4: a board made at Lab asked 24 agents' presence in the sessions below it.
			it("re-rows no agent for a commit that changes no presence: a board made above their sessions", async (t: TestContext) => {
				const { w, engine, pi, plain, board, role, person, holding } = await listWorld(t);
				const team = await plain(pi, "Team");
				const lab = await plain(pi, "Lab");
				const ann = await person("Ann", team);
				const sessions = new Set<string>();
				for (let i = 0; i < 24; i++) {
					const session = await plain(lab, `S${i}`);
					sessions.add(session);
					await role(team, { kind: "agent", session: sessionOf(session) }, "editor");
				}
				await holding(
					ann.principal,
					(ctx, options) => ctx.get(ShareList, { workspace: team, thing: NOT_ASKED.thing }, options),
					async () => {
						const presentAt = engine.rules.presentAt.bind(engine.rules);
						let asked = 0;
						t.mock.method(
							engine.rules,
							"presentAt",
							(workspace: WorkspaceId, who: Parameters<typeof presentAt>[1]) => {
								if (sessions.has(workspace)) {
									asked++;
								}
								return presentAt(workspace, who);
							},
						);
						const patches = w.count(thingsPlugin.id("world-patches"));
						await board(lab, "note");
						assert.deepEqual([asked, w.count(thingsPlugin.id("world-patches")) - patches], [0, 0]);
					},
				);
			}),

			// Astra, round 6's control: a session moved under another parent, then renamed (no API moves a workspace yet).
			it("names a moved session's agent as its reader's presence at the new place says", async (t: TestContext) => {
				const { world, write, put, tables } = await probe(t);
				const ada = { kind: "person", person: ids.person("ada") } as const;
				await write((tx) => {
					put.line(tx, ids.workspace("pi"));
					put.line(tx, ids.workspace("p0"), ids.workspace("pi"));
					put.line(tx, ids.workspace("one"), ids.workspace("pi"));
					put.line(tx, ids.workspace("two"), ids.workspace("pi"));
					put.line(tx, ids.workspace("s"), ids.workspace("one"));
					put.role(tx, ids.workspace("p0"), { kind: "agent", session: ids.session("s") }, "editor");
					put.role(tx, ids.workspace("p0"), ada, "editor");
					put.role(tx, ids.workspace("two"), ada, "editor");
				});
				let rows: readonly { readonly partyKey: PartyKey; readonly name: string }[] = [];
				const held = await world.attachList(
					{ list: "share", workspace: ids.workspace("p0"), asker: ada, thing: "" },
					{
						advance: (call) => {
							if (call.kind === "value") {
								rows = readListValue(ShareRows, call.value);
							}
						},
						end: () => {},
					},
				);
				rows = readListValue(ShareRows, defined(held).value);
				const label = () =>
					rows.find((row) => row.partyKey === partyKey({ kind: "agent", session: ids.session("s") }))?.name;
				const labels = [label()];
				await write((tx) => put.line(tx, ids.workspace("s"), ids.workspace("two")));
				labels.push(label());
				await write((tx) =>
					tx.update(tables.workspaces, { workspace: ids.workspace("s") }, { name: "After", sort: "after" }),
				);
				labels.push(label());
				defined(held).detach();
				assert.deepEqual(labels, ["", "s", "After"]);
			}),
		]);
	}),

	describe("Share on a thing whose ticks are its agents' only", async () => {
		// Astra, step 2 round 1, must 4: the owner's Share list of an agents-only Kit was empty.
		await it("shows its people to one who may share it, and to nobody else", async (t) => {
			const { store, pi, board, person, holding } = await listWorld(t);
			const kit = await board(pi, "Kit", Kit.name);
			const owner = await store.machineOwner({}, context);
			const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: "Owner" };
			const bea = await person("Bea", pi);
			const shown = async (who: PiRoamPrincipal) => {
				let rows: readonly { readonly name: string; readonly owner: boolean }[] = [];
				await holding(
					who,
					(ctx, options) => ctx.get(ShareList, { workspace: pi, thing: kit }, options),
					async (held) => {
						rows = held.rows();
					},
				);
				return rows.map(({ name, owner: isOwner }) => `${name}${isOwner ? " owner" : ""}`);
			};
			const name = (await store.persons.one.page({ person: owner.person }, 1, context)).items[0].name;
			assert.deepEqual(
				await shown(asOwner),
				["Bea", `${name} owner`].sort(),
				"every party with a role, the owner's locked row",
			);
			assert.deepEqual(await shown(bea.principal), [], "an Editor: no Share there");
		});
	}),

	describe("Share's answers from the World", async () => {
		await Promise.all([
			it("says who Private would stop, by the World's walk: a group row here keeps a member (`PrivatePreview`)", async (t) => {
				const { store, pi, plain, role, person, holdingRows } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team, "admin");
				const kim = await person("Kim", pi, "editor");
				const leo = await person("Leo", pi, "editor");
				const max = await person("Max", pi, "admin");
				const crew = await store.makeWorkspaceGroup({ workspace: team, name: "Crew" }, context);
				await store.addToGroup({ group: crew, person: kim.id, source: BY }, context);
				await role(team, { kind: "group", group: crew }, "viewer");
				await holdingRows(
					ann.principal,
					async (ctx) => (await ctx.get(PrivatePreview, { workspace: team })).leaving,
					async (rows) => {
						const leaving = new Set(rows().map(({ partyKey: key }) => key));
						assert.ok(!leaving.has(partyKey(kim.party)), "Kim stays through Crew's row here");
						assert.ok(leaving.has(partyKey(leo.party)), "Leo's row from Pi stops");
						assert.ok(!leaving.has(partyKey(max.party)), "an Admin row from above passes");
						assert.ok(!leaving.has(partyKey(ann.party)));
					},
				);
			}),

			it("names the rung the deciding row was set to where a thing from above caps it, and whether a row is the party's own", async (t) => {
				const { store, pi, plain, board, role, person, shareRowOf } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team, "admin");
				const kim = await person("Kim", team, "editor");
				const above = await board(pi, "From Pi");
				const kims = await shareRowOf(ann.principal, team, kim.party, above);
				assert.deepEqual(
					[kims?.role, kims?.set],
					["participant", "editor"],
					"Editor at Team, Participant on the thing",
				);
				const leo = await person("Leo", pi, "viewer");
				const crew = await store.makeWorkspaceGroup({ workspace: team, name: "Crew" }, context);
				await store.addToGroup({ group: crew, person: leo.id, source: BY }, context);
				await role(team, { kind: "group", group: crew }, "editor");
				const leos = await shareRowOf(ann.principal, team, leo.party);
				assert.deepEqual(
					[leos?.role, leos?.rowHere],
					["editor", false],
					"Crew's row decides; Leo has none of his own here",
				);
				assert.equal((await shareRowOf(ann.principal, team, kim.party))?.rowHere, true);
			}),

			// Astra, ERNDL-1551 step 4: Share read the nearest elevation, not the deciding one, and dropped a thing's cap.
			it("names the deciding elevation's Admin and giver where a thing from above caps it", async (t) => {
				const { store, pi, plain, board, person, shareRowOf } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team, "admin");
				const kim = await person("Kim", team, "editor");
				const above = await board(pi, "From Pi");
				await store.elevate({ workspace: team, party: kim.party, until: NO_TIME, by: ann.caller }, context);
				const kims = await shareRowOf(ann.principal, team, kim.party, above);
				assert.partialDeepStrictEqual(
					kims,
					{ role: "participant", set: "admin", by: { kind: "person", name: "Ann" } },
					"Admin by Ann's elevation, limited to Participant on the thing",
				);
			}),
		]);
	}),

	describe("Share's answers from the World, round 2", async () => {
		await it("gives a person Locate finds through a group their own fields: no row of theirs here, their page opening; their own inherited", async (t) => {
			const { w, store, pi, plain, role, person } = await listWorld(t);
			const team = await plain(pi, "Team");
			const ann = await person("Ann", team, "admin");
			const kim = await person("Kim", pi, "viewer");
			const crew = await store.makeWorkspaceGroup({ workspace: team, name: "Crew" }, context);
			await store.addToGroup({ group: crew, person: kim.id, source: BY }, context);
			await role(team, { kind: "group", group: crew }, "editor");
			await store.unsetRole({ workspace: pi, party: kim.party }, context);
			const [row, inherited] = await w.host.root(
				async (ctx) => {
					const ref = await ctx.get(Locate, { ...NOT_ASKED, workspace: team, person: kim.id });
					await ref.located.watch(within("Kim located", ctx));
					const located = ref.located.value;
					const party = await ctx.get(PartyInherited, {
						workspace: team,
						thing: ids.thing(""),
						party: partyKey(kim.party),
					});
					return [
						located.kind === "ready" && located.placement === "people" ? located.row : undefined,
						party.inherited.value,
					] as const;
				},
				context,
				{ principal: ann.principal },
			);
			assert.deepEqual(
				[row?.role, row?.rowHere, row?.opens],
				["editor", false, true],
				"Crew's role, Kim's own fields",
			);
			// Astra, round 3: what Kim would have without a row of her own is hers (Crew's Editor here), not Crew's.
			assert.deepEqual(inherited, { role: "editor", from: team }, "Kim's own inherited: Crew's Editor at Team");
		});
	}),

	describe("confirmation previews and selected roles", async () => {
		await Promise.all([
			it("lists no agents' things outside a session, for a Share holder; denies anyone else", async (t) => {
				const { pi, plain, person, holdingRows } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team, "admin");
				const params = { workspace: team, agentsOn: ids.kind("pi.environments.machine") };
				await holdingRows(
					ann.principal,
					async (ctx) => (await ctx.get(InviteAgents, params)).agents,
					async (rows) => {
						assert.deepEqual(rows(), [], "a place with no own agents");
					},
				);
				const bob = await person("Bob", team, "editor");
				await assert.rejects(
					holdingRows(
						bob.principal,
						async (ctx) => (await ctx.get(InviteAgents, params)).agents,
						async () => {},
					),
					/nothing given here/,
				);
			}),

			it("names the parties Private would stop coming in, live as a row is set above", async (t) => {
				const { pi, plain, role, person, holdingRows } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team, "admin");
				const kim = await person("Kim", pi, "viewer");
				await holdingRows(
					ann.principal,
					async (ctx) => (await ctx.get(PrivatePreview, { workspace: team })).leaving,
					async (rows, list, ctx) => {
						const leaving = () => rows().map((row) => row.name);
						assert.deepEqual(leaving(), ["Kim"], "Kim's Viewer comes from Pi; the owners' Admin rows pass");
						await person("Leo", pi, "participant");
						await until(list, () => leaving().includes("Leo"), within("Leo given a role above", ctx));
						await role(team, kim.party, "viewer");
						await until(list, () => !leaving().includes("Kim"), within("Kim's own row here keeps her", ctx));
					},
				);
			}),

			it("lists one person's roles for an owner, live; denies anyone else", async (t) => {
				const { store, pi, plain, board, role, person, holdingRows } = await listWorld(t);
				const team = await plain(pi, "Team");
				const kim = await person("Kim", team, "viewer");
				const plan = await board(team, "Plan");
				const owner = await store.machineOwner({}, context);
				const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: owner.name };
				await holdingRows(
					asOwner,
					async (ctx) => (await ctx.get(PersonRoles, { person: kim.id })).roles,
					async (rows, list, ctx) => {
						assert.deepEqual(
							rows().map(({ place, thing, role: rung }) => [place, thing?.name ?? null, rung]),
							[["Team", null, "viewer"]],
						);
						await role(team, kim.party, "editor", plan);
						await until(list, () => rows().length === 2, within("Kim's row on Plan", ctx));
						assert.deepEqual(rows().find((row) => row.thing !== null)?.at, plan, "keyed by where it is set");
					},
				);
				await assert.rejects(
					holdingRows(
						kim.principal,
						async (ctx) => (await ctx.get(PersonRoles, { person: kim.id })).roles,
						async () => {},
					),
				);
			}),

			it("follows what a party would have without its own row, live as a row from above changes; denies a non-Share holder", async (t) => {
				const { w, store, pi, plain, board, role, person } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team, "admin");
				const kim = await person("Kim", pi, "viewer");
				await role(team, kim.party, "editor");
				const plan = await board(team, "Plan");
				const params = { workspace: team, thing: ids.thing(""), party: partyKey(kim.party) };
				await w.host.root(
					async (ctx) => {
						const ref = await ctx.get(PartyInherited, params);
						const onPlan = await ctx.get(PartyInherited, { ...params, thing: plan });
						assert.deepEqual(
							ref.inherited.value,
							{ role: "viewer", from: pi },
							"Kim's Viewer at Pi, not her own Editor",
						);
						assert.deepEqual(onPlan.inherited.value, { role: "editor", from: team }, "on Plan: her row at Team");
						(await ref.inherited.watch(ctx)).start(async () => {});
						await role(pi, kim.party, "participant");
						await until(
							ref.inherited,
							(now) => now?.role === "participant",
							within("Kim's row at Pi changed", ctx),
						);
						await store.unsetRole({ workspace: pi, party: kim.party }, context);
						await until(ref.inherited, (now) => now === null, within("nothing from above", ctx));
					},
					context,
					{ principal: ann.principal },
				);
				const bob = await person("Bob", team, "editor");
				await assert.rejects(
					w.host.root(
						async (ctx) => {
							await ctx.get(PartyInherited, params);
						},
						context,
						{ principal: bob.principal },
					),
					/nothing given here/,
				);
			}),

			// Astra, M2 review: a party's inherited role decided on the thing itself (a group's row there) names no workspace.
			it("says a party's inherited role on a thing comes from the thing itself when a group's row on it decides", async (t) => {
				const { w, store, pi, plain, board, role, person } = await listWorld(t);
				const team = await plain(pi, "Team");
				const plan = await board(team, "Plan");
				const ann = await person("Ann", team, "admin");
				const kim = await person("Kim", team, "viewer");
				const crew = await store.makeWorkspaceGroup({ workspace: team, name: "Crew" }, context);
				await store.addToGroup({ group: crew, person: kim.id, source: BY }, context);
				await role(team, { kind: "group", group: crew }, "editor", plan);
				await role(team, kim.party, "participant", plan);
				await w.host.root(
					async (ctx) => {
						const ref = await ctx.get(PartyInherited, {
							workspace: team,
							thing: plan,
							party: partyKey(kim.party),
						});
						assert.deepEqual(ref.inherited.value, { role: "editor", from: null }, "Crew's Editor on Plan itself");
					},
					context,
					{ principal: ann.principal },
				);
			}),

			// Astra, M2 review: a removal cuts its subtree's top line at once; the lines below stay until the sweep.
			it("lists no role of a person's below a removed workspace before the sweep", async (t) => {
				const { store, pi, plain, person, holdingRows } = await listWorld(t);
				const parent = await plain(pi, "Parent");
				const child = await plain(parent, "Child");
				const kim = await person("Kim", child, "editor");
				const owner = await store.machineOwner({}, context);
				const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: owner.name };
				holdSweeps(t);
				await holdingRows(
					asOwner,
					async (ctx) => (await ctx.get(PersonRoles, { person: kim.id })).roles,
					async (rows, list, ctx) => {
						assert.equal(rows().length, 1);
						await store.removeWorkspace({ workspace: parent }, context);
						await until(
							list,
							() => rows().length === 0,
							within("Child is no live place once Parent is removed", ctx),
						);
					},
				);
			}),
		]);
	}),
]);
