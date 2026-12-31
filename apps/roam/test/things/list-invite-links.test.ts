// Invite-link rows and the people a revoke can take back, read and updated through a real things store.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	arr,
	BACKGROUND_CONTEXT as context,
	type InviteId,
	LinkRow,
	type Party,
	type PiRoamPrincipal,
	type Source,
	sessionOf,
	str,
	until,
} from "@earendil-works/pi-roam/v1";
import { within } from "@earendil-works/pi-roam/v1/testing";
import { InviteLink, LinkPerson } from "../../src/things/lists.ts";
import { defined } from "../defined.ts";
import { listWorld, QUIET, readListValue } from "./list-fixture.ts";

const Links = arr(LinkRow);
const People = arr(LinkPerson);
const InviteKey = str<InviteId>();

await Promise.all([
	describe("invite links and members follow changes", async () => {
		// Astra, step 2's recheck: a links list is asked again whole, but nothing asked it when its maker's label changed.
		await Promise.all([
			it("names an agent who made a link as its reader comes to be present in that session", async (t) => {
				const { engine, store, pi, plain, role, person } = await listWorld(t);
				const team = await plain(pi, "Team");
				const lab = await plain(pi, "Lab");
				const ann = await person("Ann", team, "admin");
				const agents: Party = { kind: "agent", session: sessionOf(lab) };
				await role(team, agents, "admin");
				await store.createInvite({ workspace: team, role: "viewer", by: agents }, context);
				let seen: readonly LinkRow[] = [];
				const held = defined(
					await engine.attachList(
						{ list: "links", workspace: team, asker: ann.caller },
						{
							advance: (change: { readonly kind: string; readonly value?: unknown }) => {
								if (change.kind === "value") {
									seen = readListValue(Links, change.value);
								}
							},
							end: () => {},
						},
					),
				);
				seen = readListValue(Links, held.value);
				const maker = () => {
					const by = defined(seen[0]).by;
					return by.kind === "agent" ? by.name : undefined;
				};
				try {
					assert.equal(maker(), "");
					await role(lab, ann.party, "viewer");
					assert.equal(maker(), "Lab");
					await store.unsetRole({ workspace: lab, party: ann.party }, context);
					assert.equal(maker(), "");
				} finally {
					held.detach();
				}
			}),

			// Astra, step 2's final recheck: the list named only the persons whose role rows the link wrote.
			it("names among a link's people one who only joined its group, as a revoke with removePeople takes it", async (t) => {
				const { w, engine, store, pi, plain, person } = await listWorld(t);
				const team = await plain(pi, "Team");
				const ann = await person("Ann", team, "admin");
				const bob = await person("Bob", team, "editor");
				const crew = await store.makeWorkspaceGroup({ workspace: team, name: "Crew" }, context);
				const link = await store.createInvite(
					{ workspace: team, role: "viewer", group: crew, uses: "unlimited", by: ann.party },
					context,
				);
				let seen: readonly LinkPerson[] = [];
				const source = {
					list: "linkPeople",
					workspace: team,
					asker: ann.caller,
					invite: readListValue(InviteKey, link.invite),
				} as const;
				const held = defined(
					await engine.attachList(source, {
						advance: (change: { readonly kind: string; readonly value?: unknown }) => {
							if (change.kind === "value") {
								seen = readListValue(People, change.value);
							}
						},
						end: () => {},
					}),
				);
				seen = readListValue(People, held.value);
				const people = () => seen.map(({ name }) => name);
				const memberships = () =>
					w.rows("group-members").filter((m) => m.person === bob.id && m.group === crew).length;
				try {
					assert.deepEqual(people(), []);
					// Bob keeps his Editor row (the link's Viewer is lower) and joins Crew through the link.
					assert.equal((await store.redeemInvite({ link: link.link, person: bob.id }, context)).kind, "joined");
					assert.deepEqual(people(), ["Bob"], "the membership it added names him");
					// The membership the link added (its source is the link) taken back by hand: nothing left to take.
					const through: Source = { kind: "invite", invite: source.invite };
					await store.removeFromGroup({ group: crew, person: bob.id, source: through }, context);
					assert.deepEqual(people(), [], "his membership alone gone");
					await store.redeemInvite({ link: link.link, person: bob.id }, context);
					assert.deepEqual(people(), ["Bob"]);
					await store.revokeInvite({ workspace: team, invite: link.invite, removePeople: true }, context);
					assert.equal(memberships(), 0, "what the list named is what the revoke took");
				} finally {
					held.detach();
				}
			}),
		]);
	}),

	describe("a workspace's links to a thing", async () => {
		// Astra, step 2 round 1, must 5: a link whose thing moved and whose new place was archived crashed the list.
		await it("leaves out a link whose thing is no longer available there, and lists it again once it is back", async (t) => {
			const { engine, store, pi, plain, board } = await listWorld(t);
			const home = await plain(pi, "Home");
			const away = await plain(pi, "Away");
			const plan = await board(home, "Plan");
			const owner = await store.machineOwner({}, context);
			const by = { kind: "person", person: owner.person } as const;
			await store.createInvite({ workspace: home, target: plan, role: "viewer", by }, context);
			const listed = async () => {
				const held = defined(await engine.attachList({ list: "links", workspace: home, asker: by }, QUIET));
				const rows = readListValue(Links, held.value);
				held.detach();
				return rows.map(({ target }) => target?.name);
			};
			assert.deepEqual(await listed(), ["Plan"]);
			await store.move({ workspace: away, from: home, thing: plan }, context);
			assert.deepEqual(await listed(), [], "moved away");
			await store.setArchived({ parent: pi, workspace: away, archived: true }, context);
			assert.deepEqual(await listed(), [], "its place archived");
			await store.setArchived({ parent: pi, workspace: away, archived: false }, context);
			await store.move({ workspace: home, from: away, thing: plan }, context);
			assert.deepEqual(await listed(), ["Plan"], "back");
		});
	}),

	// ERNDL-1607: a link's people are those it wrote rows for and those it made, each saying whether a revoke with
	// removePeople removes them from the Pi; a role given elsewhere asks the list again.
	describe("a link's people", async () => {
		await it("lists the people it brought and made, whether a revoke removes them, live as roles elsewhere change", async (t) => {
			const { store, pi, plain, role, person, holdingRows } = await listWorld(t);
			const family = await plain(pi, "Family");
			const other = await plain(pi, "Other");
			const owner = await store.machineOwner({}, context);
			const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: owner.name };
			const by = { kind: "person", person: owner.person } as const;
			const { link, invite } = await store.createInvite(
				{ workspace: family, role: "viewer", uses: "unlimited", by },
				context,
			);
			const newcomer = async (name: string) => {
				const redeemed = await store.redeemInvite({ link, name }, context);
				assert.ok(redeemed.kind === "made");
				return redeemed.person;
			};
			const mia = await newcomer("Mia");
			const bo = await newcomer("Bo");
			const ann = await person("Ann", other);
			assert.equal((await store.redeemInvite({ link, person: ann.id }, context)).kind, "joined");
			// Mario's case: the row the link wrote for Bo is gone (removed in Share): he is still the link's.
			await store.unsetRole({ workspace: family, party: { kind: "person", person: bo } }, context);
			await holdingRows(
				asOwner,
				async (ctx) =>
					(await ctx.get(InviteLink, { workspace: family, invite: readListValue(InviteKey, invite) })).people,
				async (rows, list, ctx) => {
					const people = () => Object.fromEntries(rows().map(({ name, goes }) => [name, goes]));
					assert.deepEqual(
						people(),
						{ Mia: true, Bo: true, Ann: false },
						"its rows' people and those it made, each with goes",
					);
					await role(other, { kind: "person", person: mia }, "viewer");
					await until(list, () => !people().Mia, within("Mia kept by a role elsewhere", ctx));
				},
			);
		});
	}),

	describe("a selected link's people", async () => {
		await Promise.all([
			it("lists one link's people alone, live as a role elsewhere decides whether a revoke removes them", async (t) => {
				const { store, pi, plain, role, holdingRows } = await listWorld(t);
				const family = await plain(pi, "Family");
				const other = await plain(pi, "Other");
				const owner = await store.machineOwner({}, context);
				const asOwner: PiRoamPrincipal = { kind: "person", person: owner.person, name: owner.name };
				const by = { kind: "person", person: owner.person } as const;
				const { link, invite } = await store.createInvite(
					{ workspace: family, role: "viewer", uses: "unlimited", by },
					context,
				);
				const second = await store.createInvite({ workspace: family, role: "viewer", by }, context);
				const redeemed = await store.redeemInvite({ link, name: "Mia" }, context);
				assert.ok(redeemed.kind === "made");
				assert.equal((await store.redeemInvite({ link: second.link, name: "Bo" }, context)).kind, "made");
				await holdingRows(
					asOwner,
					async (ctx) =>
						(await ctx.get(InviteLink, { workspace: family, invite: readListValue(InviteKey, invite) })).people,
					async (rows, list, ctx) => {
						assert.deepEqual(
							rows().map(({ name, goes }) => [name, goes]),
							[["Mia", true]],
							"this link's people only",
						);
						await role(other, { kind: "person", person: redeemed.person }, "viewer");
						await until(
							list,
							() => !rows()[0]?.goes,
							within("the link's sheet: Mia kept by a role elsewhere", ctx),
						);
					},
				);
				// A link made elsewhere is no link of this place.
				await holdingRows(
					asOwner,
					async (ctx) =>
						(await ctx.get(InviteLink, { workspace: other, invite: readListValue(InviteKey, invite) })).people,
					async (rows) => {
						assert.deepEqual(rows(), []);
					},
				);
				// The second link was used up, but its people still show for a revoke.
				await holdingRows(
					asOwner,
					async (ctx) =>
						(await ctx.get(InviteLink, { workspace: family, invite: readListValue(InviteKey, second.invite) }))
							.people,
					async (rows) => {
						assert.deepEqual(
							rows().map(({ name }) => name),
							["Bo"],
						);
					},
				);
			}),

			// Astra, M2 review: a role leaving with its archived place changes whether a revoke removes the person.
			it("says who a revoke removes as the revoke does, also when a role elsewhere leaves with its archived place", async (t) => {
				const { w, store, pi, plain, role, holdingRows } = await listWorld(t);
				const family = await plain(pi, "Family");
				const other = await plain(pi, "Other");
				const owner = await store.machineOwner({}, context);
				const by = { kind: "person", person: owner.person } as const;
				const { link, invite } = await store.createInvite(
					{ workspace: family, role: "viewer", uses: "unlimited", by },
					context,
				);
				const added = await store.redeemInvite({ link, name: "Mia" }, context);
				assert.ok(added.kind === "made");
				await role(other, { kind: "person", person: added.person }, "viewer");
				const asOwner: PiRoamPrincipal = { ...by, name: owner.name };
				await holdingRows(
					asOwner,
					async (ctx) =>
						(await ctx.get(InviteLink, { workspace: family, invite: readListValue(InviteKey, invite) })).people,
					async (rows, list, ctx) => {
						assert.equal(rows()[0]?.goes, false, "Mia's role in Other keeps her");
						await store.setArchived({ parent: pi, workspace: other, archived: true }, context);
						await until(
							list,
							() => rows()[0]?.goes,
							within("Other archived: Mia's role there keeps no one", ctx),
						);
						const promised = rows()[0]?.goes;
						await store.revokeInvite({ workspace: family, invite, removePeople: true }, ctx);
						const gone = !w.rows("persons").some((row) => row.person === added.person);
						assert.equal(gone, promised, "the revoke does what the link's people said");
					},
				);
			}),

			// Astra, M2 review: a group's row on the path decides whether a person's page opens here.
			it("says a link's person's page opens here once a group they joined through it gets a role here", async (t) => {
				const { store, pi, plain, board, role, holdingRows } = await listWorld(t);
				const family = await plain(pi, "Family");
				const plan = await board(family, "Plan");
				const crew = await store.makeWorkspaceGroup({ workspace: family, name: "Crew" }, context);
				const owner = await store.machineOwner({}, context);
				const by = { kind: "person", person: owner.person } as const;
				const { link, invite } = await store.createInvite(
					{ workspace: family, target: plan, group: crew, role: "viewer", uses: "unlimited", by },
					context,
				);
				assert.equal((await store.redeemInvite({ link, name: "Mia" }, context)).kind, "made");
				const asOwner: PiRoamPrincipal = { ...by, name: owner.name };
				await holdingRows(
					asOwner,
					async (ctx) =>
						(await ctx.get(InviteLink, { workspace: family, invite: readListValue(InviteKey, invite) })).people,
					async (rows, list, ctx) => {
						assert.equal(rows()[0]?.opens, false, "Mia has a row on Plan only");
						await role(family, { kind: "group", group: crew }, "viewer");
						await until(list, () => rows()[0]?.opens, within("Crew's row here opens Mia's page", ctx));
					},
				);
			}),
		]);
	}),
]);
