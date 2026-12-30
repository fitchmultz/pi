// Setup and warmup are excluded. Numeric-point reads are compared with the current-point fast path.
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { MemoryStorage } from "#pi-performance-source/packages/durable/src/storage/memory.ts";
import {
	type DocumentId,
	ROOT_CONVERSATION_ID,
	type Seq,
	type StorageWrite,
} from "#pi-performance-source/packages/durable/src/types.ts";
import { witness } from "../proof.mjs";

const populations = (process.argv[2] ?? "32").split(",").map(Number);
const reads = Number(process.argv[3] ?? "10");
assert(populations.every((n) => Number.isSafeInteger(n) && n >= 8));
assert(Number.isSafeInteger(reads) && reads > 0);
async function measure(revisions: number): Promise<void> {
	const storage = new MemoryStorage();
	try {
		const commit = async (write: StorageWrite): Promise<Seq> => {
			let stored: Seq | undefined;
			const receive = (_index: number, seq: Seq) => {
				stored = seq;
			};
			assert.deepEqual(await storage.commit([[write]], receive, context), { kind: "stored", stored: 1 });
			assert(stored !== undefined);
			return stored;
		};
		await commit({ type: "conversation", value: { id: ROOT_CONVERSATION_ID } });
		const id = await storage.mintId<DocumentId>();
		await commit({
			type: "document.create",
			record: {
				id,
				kind: "probe.history",
				scope: { kind: "conversation", conversationId: ROOT_CONVERSATION_ID },
				history: "rewindable",
				fork: "asOf",
			},
			content: { kind: "base", version: 1, value: { count: 0 } },
		});
		let ancientAt: Seq | undefined;
		let recentAt: Seq | undefined;
		for (let count = 1; count <= revisions; count++) {
			recentAt = await commit({
				type: "document.change",
				id,
				content:
					count % 32 === 0
						? { kind: "base", version: 1, value: { count } }
						: { kind: "delta", version: 1, ops: [["s", ["count"], count]] },
			});
			if (count === 5) {
				ancientAt = recentAt;
			}
		}
		assert(ancientAt !== undefined && recentAt !== undefined);
		async function measureReads(label: string, at: Seq | "current", expected: number): Promise<void> {
			if (process.argv.includes("--current-only") && label !== "current") {
				return;
			}
			assert.equal((await storage.document(id, at, context))?.value["count"], expected);
			witness(label, { revisions }, (await storage.document(id, at, context))?.value);
			const start = performance.now();
			for (let i = 0; i < reads; i++) {
				assert.equal((await storage.document(id, at, context))?.value["count"], expected);
			}
			const ms = performance.now() - start;
			console.log(JSON.stringify({ revisions, reads, label, ms, usPerRead: (ms * 1000) / reads }));
		}
		for (const [label, at, expected] of [
			["ancient", ancientAt, 5],
			["recent", recentAt, revisions],
			["current", "current", revisions],
		] as const) {
			await measureReads(label, at, expected);
		}
	} finally {
		await storage.close(context);
	}
}
for (const revisions of populations) {
	await measure(revisions);
}
