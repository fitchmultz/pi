import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { estimateContext } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { advanceRange, readContext, readContextFrom } from "../src/harness/context.ts";
import { SessionImpl } from "../src/session/session.ts";
import { MemoryStorage } from "../src/storage/memory.ts";
import { chatSetup, openChat } from "./chat-support.ts";
import { context } from "./session-support.ts";

describe("kept context ranges", () => {
	it("is not advanced when an entry was committed while its scan ran off the line", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		class PausedStorage extends MemoryStorage {
			pause = false;
			override async scanEntries(...args: Parameters<MemoryStorage["scanEntries"]>) {
				const page = await super.scanEntries(...args);
				if (this.pause) {
					this.pause = false;
					entered.resolve();
					await release.promise;
				}
				return page;
			}
		}
		const storage = new PausedStorage();
		const session = new SessionImpl(storage);
		const conversation = await session.commit(
			(tx) => tx.createConversation({ ownership: { kind: "ownerless" } }),
			context,
		);
		await session.commit((tx) => tx.appendEntry(conversation.id, { kind: "first" }), context);
		storage.pause = true;
		const read = readContextFrom(session, storage, conversation.id, context, undefined, undefined);
		await entered.promise;
		await session.commit((tx) => tx.appendEntry(conversation.id, { kind: "missed" }), context);
		release.resolve();
		const { range } = await read;
		expect(range?.current).toBe(false);
		const last = await session.commit((tx) => tx.appendEntry(conversation.id, { kind: "last" }), context);
		// Not current: left as it is, so the next read extends it from Storage instead of skipping "missed".
		expect(advanceRange(range!, [last])).toBe(range);
		const again = await readContextFrom(session, storage, conversation.id, context, undefined, range);
		const fresh = await readContext(session, storage, conversation.id, context);
		expect(again.view.entries.map((entry) => entry.kind)).toEqual(["first", "missed", "last"]);
		expect(again.view).toEqual(fresh);
		expect(again.range?.current).toBe(true);
		await session.close(context);
	});

	it("borrows a task's range for public reads without retaining a cold read or crossing heads", async () => {
		class CountingStorage extends MemoryStorage {
			scans = 0;
			override scanEntries(...args: Parameters<MemoryStorage["scanEntries"]>) {
				this.scans++;
				return super.scanEntries(...args);
			}
		}
		const storage = new CountingStorage();
		const setup = chatSetup({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
		setup.faux.setResponses([fauxAssistantMessage("Answered")]);
		const { harness, root } = await openChat(storage, setup);
		try {
			await root.commit(async (tx) => {
				for (let index = 0; index < 280; index++) await tx.appendEntry(root.id, { kind: "app.note" });
			}, context);
			for (let read = 0; read < 2; read++) {
				storage.scans = 0;
				expect((await root.context(context)).entries).toHaveLength(280);
				expect(storage.scans).toBe(2);
			}

			const run = await root.submit({ type: "input", content: "Measure this request. ".repeat(200) }, context);
			expect((await run.wait(context)).status).toBe("done");
			storage.scans = 0;
			const warm = await root.context(context);
			const at = warm.entries.at(-1)!.id;
			await root.configure({ model: { provider: "faux", modelId: "faux-2" } }, context);
			const sameTail = await root.context(context, { at });
			expect(sameTail).toEqual(warm);
			expect(storage.scans).toBe(0);
			const first = setup.models.getModel("faux", "faux-1")!;
			const second = setup.models.getModel("faux", "faux-2")!;
			expect(estimateContext(sameTail, [], first)).not.toBe(estimateContext(sameTail, [], second));

			await root.reset("New context", context);
			storage.scans = 0;
			expect((await root.context(context)).head?.kind).toBe("pi.reset");
			expect(storage.scans).toBe(0);
			expect(await root.context(context, { at })).toEqual(warm);
			expect(storage.scans).toBe(2);
			expect((await root.context(context)).head?.kind).toBe("pi.reset");
			expect(storage.scans).toBe(2);
		} finally {
			await harness.close(context);
		}
	});
});
