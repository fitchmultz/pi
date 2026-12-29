// The trace (`trace.ts`): runs start at inputs, model calls span their request, tool calls end at their result, a
// script's calls lie inside their tool call one after another, and the chart marks the first request after a
// compaction.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { catalog as deDebug } from "../../translations/catalogs/de/debug.ts";
import { catalog as esDebug } from "../../translations/catalogs/es/debug.ts";
import { catalog as frDebug } from "../../translations/catalogs/fr/debug.ts";
import { catalog as jaDebug } from "../../translations/catalogs/ja/debug.ts";
import { catalog as koDebug } from "../../translations/catalogs/ko/debug.ts";
import { catalog as zhHansDebug } from "../../translations/catalogs/zh-Hans/debug.ts";
import { catalog as zhHantDebug } from "../../translations/catalogs/zh-Hant/debug.ts";
import { messages as debugMessages } from "../messages.ts";
import { stepOf } from "../steps.ts";
import { traceOf } from "../trace.ts";
import { CONVERSATION, entry, response } from "./entries.ts";

const trace = traceOf(CONVERSATION.map(stepOf));

describe("the trace", () => {
	it("starts a run at each input, a run before the first input holding what came before, its sender by name", () => {
		assert.deepEqual(
			trace.runs.map((run) => [run.entry, run.input]),
			[
				[null, null],
				[2, "Look at this"],
				[8, "Ann & Bo: Again"],
			],
		);
	});

	it("places model calls from their request's start and tool calls back from their result", () => {
		const run = trace.runs[1]!;
		const placed = run.spans.flatMap((span) => (span.kind === "marker" ? [] : [[span.kind, span.start, span.end]]));
		assert.deepEqual(placed, [
			["model", 1100, 1500],
			["tool", 1500, 1800],
			["nested", 1500, 1600],
			["nested", 1600, 1650],
			["model", 1900, 2500],
		]);
		assert.equal(run.start, 1000);
		assert.equal(run.end, 2600);
	});

	it("marks a failed nested call and counts errors, calls and cost per run", () => {
		const run = trace.runs[1]!;
		assert.deepEqual(
			run.spans.filter((span) => span.kind !== "marker" && span.error).map((span) => span.kind),
			["nested"],
		);
		assert.equal(run.totals.modelCalls, 2);
		assert.equal(run.totals.toolCalls, 1);
		assert.equal(run.totals.cost, 0.03);
		assert.equal(trace.totals.modelCalls, 3);
	});

	it("shows the prompt's changes and compactions as markers", () => {
		const markers = trace.runs
			.flatMap((run) => run.spans.filter((span) => span.kind === "marker"))
			.map((span) => (span.kind === "marker" ? span.marker.kind : undefined));
		assert.deepEqual(markers, ["prompt", "prompt", "compaction"]);
	});

	it("charts each request's input, the first after a compaction marked", () => {
		assert.deepEqual(
			trace.requests.map((request) => [request.entry, request.input + request.cacheRead, request.after]),
			[
				[3, 1000, null],
				[6, 1210, null],
				[9, 305, "compaction"],
			],
		);
	});

	it("shows a call without a result as waiting from its response's end, answered calls not", () => {
		const running = traceOf(
			[
				...CONVERSATION,
				entry(10, "pi.harness.input", [{ role: "user", content: "Slow", timestamp: 4000 }]),
				entry(11, "pi.assistant", [response(4100, 200, "", [{ id: "c9", name: "bash", arguments: {} }])]),
			].map(stepOf),
		);
		const waiting = running.runs.flatMap((run) => run.spans.filter((span) => span.kind === "waiting"));
		assert.deepEqual(
			waiting.map((span) => [span.entry, span.call.name, span.start]),
			[[11, "bash", 4300]],
		);
	});

	it("never formats rounded durations as 60 seconds across English and all 7 translation catalogs", () => {
		const en = debugMessages.in(undefined);
		const formatters = [
			["en", (ms: number) => en("duration", ms)],
			["de", deDebug.messages.duration],
			["es", esDebug.messages.duration],
			["fr", frDebug.messages.duration],
			["ja", jaDebug.messages.duration],
			["ko", koDebug.messages.duration],
			["zh-Hans", zhHansDebug.messages.duration],
			["zh-Hant", zhHantDebug.messages.duration],
		] as const;
		for (const [locale, format] of formatters) {
			assert.doesNotMatch(format(299_600), /\b60\b/, `${locale}: 299.6s carries to 5 min 0 s`);
			assert.match(format(299_600), /5.*0/, `${locale}: 299.6s -> 5m 0s`);
			assert.doesNotMatch(format(59_960), /\b60\b/, `${locale}: 59.96s carries to 1 min 0 s`);
			assert.match(format(59_960), /1.*0/, `${locale}: 59.96s -> 1m 0s`);
			assert.doesNotMatch(format(999.6), /1[,.]?000/, `${locale}: 999.6ms carries to 1 s`);
		}
	});
});
