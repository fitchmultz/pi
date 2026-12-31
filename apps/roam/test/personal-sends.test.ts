// Personal sends from built-in plugins steer at the active run's next step, while an explicit Queue waits for its end.
// A real server and worker exercise the same signed-in contracts as the review, document, board, widget, and composer.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	AssistantEntry,
	BACKGROUND_CONTEXT as context,
	sessionOf,
	ToolResultEntry,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { BoardKind, CanvasSend } from "@earendil-works/pi-roam/v1/canvas";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import { WidgetKind, WidgetSend } from "@earendil-works/pi-roam/v1/html-widgets";
import { DocumentComments, DocumentKind } from "@earendil-works/pi-roam/v1/markdown-documents";
import { makeThing, makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { ReviewComments, Vcs } from "@earendil-works/pi-roam/v1/vcs";
import { atEnd, caseFolder } from "./case-end.ts";
import { WalkGate } from "./plugins/walk/contract.ts";
import { harnessBuiltIns } from "./support.ts";

const WALK = fileURLToPath(new URL("./plugins/walk/", import.meta.url));
const PERSONAL_SENDS = new Set([ReviewComments.kind, DocumentComments.kind, CanvasSend.kind, WidgetSend.kind]);

/** The tool, personal inputs, explicit Queue, and the active run's answer in transcript order. */
function placement(view: unknown): string[] {
	if (view === null) {
		return [];
	}
	assert.ok(typeof view === "object" && "entries" in view && Array.isArray(view.entries));
	const entries: readonly unknown[] = view.entries;
	const kinds = entries.map((entry) => {
		assert.ok(typeof entry === "object" && entry !== null && "kind" in entry && typeof entry.kind === "string");
		return entry.kind;
	});
	const tool = kinds.indexOf(ToolResultEntry.kind);
	const answer = tool < 0 ? -1 : kinds.indexOf(AssistantEntry.kind, tool + 1);
	return kinds.filter((kind, at) => PERSONAL_SENDS.has(kind) || kind === INPUT_ENTRY || at === tool || at === answer);
}

await it("steers review, document, board, and widget sends before the active run answers, but waits on explicit Queue", async (t) => {
	const folder = await caseFolder(t, "pi-review-");
	execFileSync("git", ["init", "--quiet"], { cwd: folder });
	await writeFile(join(folder, "plan.txt"), "Ship the plan.\n");
	const server = await testServer(
		{
			plugins: [TEST_MODEL_PROVIDER, WALK],
			leaveOut: harnessBuiltIns("canvas", "git", "html-widgets", "markdown-documents", "runner", "vcs"),
		},
		context,
	);
	atEnd(t, () => server.close(context));
	const anna = await owner(server, context);
	const by = { kind: "person", person: anna.person } as const;
	await server.host.root(async (root) => {
		const things = await root.get(Things, {});
		const pi = await things.pi({}, root);
		const provider = await testModelProvider(
			server,
			{
				workspace: pi,
				by: anna,
				script: [callAnswer("codemode", { code: "await tools.walk__wait({});" }), "First answer.", "Next answer."],
			},
			root,
		);
		const device = await root.get(OneThing, { kind: ThisDevice.name });
		const machine = ids.thing(
			await until(device.thing, (thing) => thing !== "", within("This device", root)),
			Machine,
		);
		const location = { machine, folder };
		const { workspace } = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: pi,
				name: "Planning",
				by,
				input: {
					model: { provider, model: ids.model("faux-1"), thinking: "off" },
					location: { kind: "folder", location },
				},
			},
			root,
		);
		const session = sessionOf(workspace);
		const document = await makeThing(things, DocumentKind, { workspace, name: "Notes", input: {}, by }, root);
		const board = await makeThing(things, BoardKind, { workspace, name: "Plan", input: {}, by }, root);
		const widget = await makeThing(
			things,
			WidgetKind,
			{ workspace, name: "Poll", input: { html: "<b>Poll</b>" }, by },
			root,
		);
		const gate = await root.get(WalkGate, {});
		const client = await server.client(anna, root);
		await client.root(async (ctx) => {
			const vcs = await ctx.get(Vcs, { session });
			await vcs.comment(
				{
					at: location,
					anchor: {
						path: "plan.txt",
						side: "new",
						line: 1,
						endLine: 1,
						range: { from: "working", to: "working" },
					},
					body: "Check the plan.",
				},
				ctx,
			);
			const notes = withTicks(await ctx.get(DocumentKind.contract, { workspace, thing: document.thing }), "read");
			const canvas = withTicks(await ctx.get(BoardKind.contract, { workspace, thing: board.thing }), "read");
			const frame = withTicks(await ctx.get(WidgetKind.contract, { workspace, thing: widget.thing }), "read");
			const feed = withTicks(
				await ctx.get(AgentConversation, { session, conversation: ROOT_CONVERSATION }),
				"read",
				"send",
			);
			assert.ok(notes && canvas && frame && feed, "the signed-in owner can read and send");
			await feed.submit({ parts: ["Start planning."], whenBusy: "steer", requestId: uuidv7() }, ctx);
			try {
				await until(gate.entered, (entered) => entered, within("the active run's tool at the gate", root));
				assert.deepEqual(await vcs.send({ requestId: uuidv7() }, ctx), { sent: 1 });
				await notes.send({ comments: [{ text: "Check the notes." }], requestId: uuidv7() }, ctx);
				await canvas.send(
					{ region: { x: 1, y: 2, w: 3, h: 4 }, note: "Check the board.", requestId: uuidv7() },
					ctx,
				);
				await frame.send({ version: 1, json: '{"picked":"plan"}', requestId: uuidv7() }, ctx);
				await feed.submit({ parts: ["This can wait."], whenBusy: "followUp", requestId: uuidv7() }, ctx);
			} finally {
				await gate.open(root);
			}
			const expected = [INPUT_ENTRY, ToolResultEntry.kind, ...PERSONAL_SENDS, AssistantEntry.kind, INPUT_ENTRY];
			const complete = await until(
				feed.view,
				(view) => placement(view).length >= expected.length,
				within("the tool, four plugin inputs, first answer, and explicit Queue to be placed", ctx),
			);
			assert.deepEqual(placement(complete), expected);
		}, context);
	}, context);
	assert.deepEqual(server.errors, []);
});
