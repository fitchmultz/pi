// Emphasis pills (`emphasis-pills.ts`) and swarm error/status summarization (`swarm-summary.ts`).

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEmphasisPills, startsWithNeedsYouText } from "../emphasis-pills.ts";
import { normalizeSwarmError, type SwarmTile, summarizeSwarm } from "../swarm-summary.ts";

await Promise.all([
	test("emphasis pills: classifies all canonical tones and synonyms while preserving exact authored source text verbatim", () => {
		const cases = [
			["[[Done]]", "done", "success", "Done", ""],
			["[[completed]]", "done", "success", "completed", ""],
			["[[ok  shipped]]", "done", "success", "ok", "shipped"],
			["[[Failed]]", "failed", "error", "Failed", ""],
			["[[error timeout]]", "failed", "error", "error", "timeout"],
			["[[Needs you]]", "needs you", "warning", "Needs you", ""],
			["[[In progress 3/5]]", "in progress", "warning", "In progress", "3/5"],
			["[[Destructive]]", "destructive", "danger", "Destructive", ""],
			["[[Costs money]]", "costs money", "danger", "Costs money", ""],
			["[[Implement]]", "implement", "mode", "Implement", ""],
			["[[Owned]]", "owned", "owner", "Owned", ""],
			["[[Optional]]", "optional", "neutral", "Optional", ""],
		] as const;
		for (const [input, key, tone, word, detail] of cases) {
			const parts = parseEmphasisPills(input);
			assert.equal(parts.length, 1, input);
			const [part] = parts;
			assert.ok(part.kind === "pill", input);
			assert.equal(part.key, key, input);
			assert.equal(part.tone, tone, input);
			assert.equal(part.word, word, input);
			assert.equal(part.detail, detail, input);
			assert.equal(
				`[[${part.lead}${part.word}${part.sep}${part.detail}${part.trail}]]`,
				input,
				"verbatim round-trip",
			);
		}
	}),

	test("emphasis pills: handles Object.prototype keys like [[constructor]], [[toString]], [[valueOf]], and [[__proto__]] without crashing", () => {
		for (const raw of ["[[constructor]]", "[[toString]]", "[[valueOf]]"]) {
			const [part] = parseEmphasisPills(raw);
			assert.ok(part.kind === "pill", raw);
			assert.equal(part.tone, "neutral", raw);
			assert.equal(`[[${part.lead}${part.word}${part.sep}${part.detail}${part.trail}]]`, raw);
		}
		assert.deepEqual(parseEmphasisPills("[[__proto__]]"), [{ kind: "text", text: "[[__proto__]]" }]);
	}),

	test("emphasis pills: supports long status pills over 32 characters and aligns startsWithNeedsYouText with the pill parser", () => {
		const longPill = "[[Needs you — approve production deploy of payments-v2 across all six devices]]";
		const [part] = parseEmphasisPills(longPill);
		assert.ok(part.kind === "pill");
		assert.equal(part.key, "needs you");
		assert.equal(part.tone, "warning");
		assert.equal(`[[${part.lead}${part.word}${part.sep}${part.detail}${part.trail}]]`, longPill);
		assert.equal(startsWithNeedsYouText(`  ${longPill} right away`), true);
		assert.equal(startsWithNeedsYouText("[[Done]] all set"), false);
		assert.equal(startsWithNeedsYouText("[[Needs you"), false);
	}),

	test("emphasis pills: supports punctuation boundaries after phrases and single words verbatim", () => {
		const cases = [
			["[[Needs you: @Mia Rose]]", "needs you", "warning", "Needs you", ": ", "@Mia Rose"],
			["[[In progress: deploying]]", "in progress", "warning", "In progress", ": ", "deploying"],
			["[[Done: shipped]]", "done", "success", "Done", ": ", "shipped"],
			["[[Done:]]", "done", "success", "Done", ":", ""],
		] as const;
		for (const [input, key, tone, word, sep, detail] of cases) {
			const parts = parseEmphasisPills(input);
			assert.equal(parts.length, 1, input);
			const part = parts[0];
			assert.equal(part.kind, "pill", input);
			assert.equal(part.key, key, input);
			assert.equal(part.tone, tone, input);
			assert.equal(part.word, word, input);
			assert.equal(part.sep, sep, input);
			assert.equal(part.detail, detail, input);
			assert.equal(
				`[[${part.lead}${part.word}${part.sep}${part.detail}${part.trail}]]`,
				input,
				"verbatim round-trip",
			);
		}
		assert.equal(startsWithNeedsYouText("[[Needs you: @Mia Rose]] Please approve"), true);
	}),

	test("emphasis pills: ignores non-label brackets such as numeric indices and unclosed tokens", () => {
		assert.deepEqual(parseEmphasisPills("arr[[0]] and [[unclosed"), [
			{ kind: "text", text: "arr[[0]] and [[unclosed" },
		]);
	}),

	test("swarm summarization: counts statuses and deduplicates shared root errors across failed children", () => {
		assert.equal(normalizeSwarmError("Failed: no_model. No model available\nstack..."), "No model available");
		const tiles: SwarmTile[] = [
			...Array.from({ length: 16 }, (_, i) => ({
				key: `f${i}`,
				name: `worker-${i}`,
				status: "failed" as const,
				error: i % 2 === 0 ? "Failed: no_model. No model available" : "No model available",
			})),
			{ key: "r1", name: "runner-1", status: "running" },
			{ key: "d1", name: "done-1", status: "done" },
			{ key: "s1", name: "stop-1", status: "stopped" },
		];
		const summary = summarizeSwarm(tiles);
		assert.deepEqual(summary.counts, { running: 1, done: 1, failed: 16, stopped: 1 });
		assert.deepEqual(summary.sharedError, { count: 16, reason: "No model available" });
	}),
]);
