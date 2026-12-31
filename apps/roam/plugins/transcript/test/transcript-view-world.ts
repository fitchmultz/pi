// Shared page-world fixture for the transcript browser tests (`transcript-view*.test.ts`).

import assert from "node:assert/strict";
import { after, afterEach, before, describe } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type Reference,
	type SessionId,
	type Source,
	sessionOf,
} from "@earendil-works/pi-roam/v1";
import type { InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	DESKTOP,
	ids,
	type PageWorld,
	PHONE,
	pageWorld,
	type Viewport,
} from "@earendil-works/pi-roam/v1/testing";
import { defined } from "../../../test/defined.ts";
import { recordAttribute } from "../../../test/page-tools.ts";
import { TranscriptProbe } from "../../../test/plugins/transcript-probe/contract.ts";
import {
	beforeLoad,
	COUNT_RENDERS,
	EDGE_SHOWN,
	frames,
	rest,
	type Scrolled,
	scrolled,
	VISIBILITY,
	wheel,
} from "../../../test/transcript-page.ts";

const PROBE = fileURLToPath(new URL("../../../test/plugins/transcript-probe/", import.meta.url));

/** Who makes the sessions: the test. */
const BY: Source = { kind: "plugin", plugin: ids.plugin("test.maker") };

/** A viewport and color-scheme pair the transcript browser tests run under. */
export type Look = {
	readonly name: string;
	readonly viewport: Viewport;
	readonly scheme: "light" | "dark";
};

/** The looks every case runs at. */
export const LOOKS: readonly Look[] = [
	{ name: "phone", viewport: PHONE, scheme: "light" },
	{ name: "desktop", viewport: DESKTOP, scheme: "dark" },
];

/** A subagent reporting to the main agent (its report drawn as one, Show more and all). */
export const REPORTER: InputAuthor = {
	kind: "subagent",
	conversation: ids.conversation("19974"),
	name: "review-step4-opus",
	outcome: "answered",
};

/** A subagent's long report: Markdown with headings, lists and code, as a reviewer's. */
export const REPORT: string = Array.from(
	{ length: 6 },
	(_, i) =>
		`## Finding ${i}\n\nThe list moved the reader's row when a row above it changed height.\n\n- First, the trace.\n- Then the fix.\n\n\`\`\`ts\nif (reader && s.owner.kind === "end" && !atEnd) own(PLACE);\n\`\`\`\n`,
).join("\n");

/** A long answer: a few kilobytes of Markdown in paragraphs. */
export const LONG: string = Array.from(
	{ length: 24 },
	(_, i) =>
		`Paragraph ${i}: the build failed because the theme moved, and two scripts still imported it from its old place.`,
).join("\n\n");

/** A page world with sessions in Team, each written by the probe. */
export type SessionWorld = PageWorld & {
	/** Makes a session in Team; its id. */
	readonly session: (name: string) => Promise<SessionId>;
	/** Runs `fn` with the probe of `session`'s worker. */
	readonly writer: <T>(session: SessionId, fn: (probe: Reference<typeof TranscriptProbe>) => Promise<T>) => Promise<T>;
	/** Releases the case's remaining writers, also if it failed before opening the page. */
	readonly releaseWriters: () => void;
	/** Opens the probe's page on `session` (`other`: the session the switch shows). */
	readonly show: (session: SessionId, other?: SessionId) => Promise<void>;
	/** The page's reader as an input's author: their messages are the reader's own. */
	readonly reader: InputAuthor;
};

/** Per-look environment handed to each transcript browser test file. */
export type TranscriptEnv = {
	readonly look: Look;
	readonly world: () => SessionWorld;
	readonly deploy: () => SessionId;
	readonly seeded: (name: string, count?: number) => Promise<SessionId>;
	readonly openSeeded: (
		name: string,
		count?: number,
	) => Promise<{ readonly session: SessionId; readonly at: Scrolled }>;
};

export async function sessionWorld(look: Look): Promise<SessionWorld> {
	const world = await pageWorld({ plugins: [PROBE], viewport: look.viewport, colorScheme: look.scheme });
	const writers = new Map<SessionId, Reference<typeof TranscriptProbe>>();
	await beforeLoad(world.page.browser, VISIBILITY);
	await world.recordFrames();
	await recordAttribute(world.page, "data-transcript-edge");
	return {
		...world,
		session: async (name) =>
			sessionOf(
				await world.store((store, ctx) =>
					store.makeWorkspace(
						{ kind: SessionWorkspace.name, workspace: world.team, name, input: {}, by: BY },
						ctx,
					),
				),
			),
		reader: { kind: "person", person: world.page.as.person, name: world.page.as.name },
		writer: async (session, fn) => {
			let probe = writers.get(session);
			if (probe === undefined) {
				probe = await world.page.server.host.get(TranscriptProbe, { session }, context);
				writers.set(session, probe);
			}
			return fn(probe);
		},
		releaseWriters: () => {
			for (const probe of writers.values()) {
				probe.release();
			}
			writers.clear();
		},
		show: async (session, other) => {
			await world.page.open(`/probe?session=${session}&other=${other ?? ""}`);
			await world.shows("[data-transcript-scroller] [data-row-key]");
			writers.get(session)?.release();
			writers.delete(session);
		},
	};
}

/** Runs `defineCases` across phone/light and desktop/dark looks with shared lifecycle and error checks. */
export async function describeTranscriptLooks(
	title: string,
	defineCases: (env: TranscriptEnv) => Promise<void>,
	options: { readonly seedDeploy?: boolean } = {},
): Promise<void> {
	await describe(title, { skip: BROWSER_SKIP }, async () => {
		for (const look of LOOKS) {
			await describe(`${look.name}, ${look.scheme}`, async () => {
				let currentWorld: SessionWorld | undefined;
				let deploySession: SessionId | undefined;

				const world = (): SessionWorld => defined(currentWorld, "session world");
				const deploy = (): SessionId => defined(deploySession, "seeded Deploy fix session");

				async function seeded(name: string, count = 120): Promise<SessionId> {
					const w = world();
					const session = await w.session(name);
					await w.writer(session, (probe) => probe.seed({ from: w.reader, count }, context));
					return session;
				}

				async function openSeeded(
					name: string,
					count = 60,
				): Promise<{ readonly session: SessionId; readonly at: Scrolled }> {
					const w = world();
					const session = await seeded(name, count);
					await w.show(session);
					await w.shows("[data-composer]");
					const at = await rested(w);
					return { session, at };
				}

				before(async () => {
					currentWorld = await sessionWorld(look);
					if (options.seedDeploy === true) {
						deploySession = await seeded("Deploy fix");
					}
				});

				afterEach(() => {
					currentWorld?.releaseWriters();
				});

				after(async () => {
					if (currentWorld === undefined) {
						return;
					}
					try {
						currentWorld.releaseWriters();
						assert.deepEqual(currentWorld.page.browser.errors, []);
						assert.deepEqual(currentWorld.page.server.errors, []);
					} finally {
						await currentWorld.close();
					}
				});

				await defineCases({ look, world, deploy, seeded, openSeeded });
			});
		}
	});
}

/** Counts renders only on pages that check them: walking every fiber at each commit costs most on long lists. */
export async function showCounting(w: SessionWorld, session: SessionId): Promise<void> {
	const identifier = await beforeLoad(w.page.browser, COUNT_RENDERS);
	try {
		await w.show(session);
	} finally {
		await w.page.browser.call("Page.removeScriptToEvaluateOnNewDocument", { identifier });
	}
}

/** The scroller's state once it rests (a wheel turn scrolls smoothly over several frames). */
export async function rested(w: SessionWorld): Promise<Scrolled> {
	await rest(w.page.browser);
	return scrolled(w.page.browser);
}

/** Waits until the top edge is no longer loading an earlier page. */
export async function waitEdgeIdle(w: SessionWorld): Promise<void> {
	await w.page.browser.wait(`document.querySelector("[data-transcript-edge]")?.dataset.transcriptEdge !== "loading"`);
}

/** Waits until the rows container has cleared its held transform offset. */
export async function waitNoTransform(w: SessionWorld): Promise<void> {
	await w.page.browser.wait(
		`document.querySelector("[data-transcript-scroller] [data-selectable]").style.transform === ""`,
	);
}

/** Wheels up in steps until an earlier page request enters `loading`. */
export async function wheelToEdgeLoading(w: SessionWorld): Promise<void> {
	for (let i = 0; i < 40; i++) {
		const edge = await w.page.browser.evaluate<string>(
			`document.querySelector("[data-transcript-edge]")?.dataset.transcriptEdge ?? "none"`,
		);
		if (edge === "loading") {
			return;
		}
		await wheel(w.page.browser, -400);
		await frames(w.page.browser);
	}
}

/** Asserts that `expected` stays drawn at the same viewport top (within 1 px). */
export function assertRowKept(
	state: Scrolled,
	expected: { readonly key: string; readonly top: number },
	label: string,
): void {
	const matched = state.rows.find((row) => row.key === expected.key);
	assert.ok(
		matched !== undefined && Math.abs(matched.top - expected.top) <= 1,
		`${label} (${expected.top} px, then ${matched === undefined ? "not drawn" : String(matched.top)})`,
	);
}

/** Wheels the list up to the loaded start until the top edge shows and asks for an earlier page, then rests. */
export async function toTheLoadedStart(w: SessionWorld): Promise<Scrolled> {
	const loading = `document.querySelector("[data-transcript-edge]")?.dataset.transcriptEdge === "loading"`;
	for (let tries = 0; tries < 40; tries++) {
		await wheel(w.page.browser, -100_000);
		await rested(w);
		for (let frame = 0; frame < 30; frame++) {
			if (await w.page.browser.evaluate<boolean>(`${loading} && ${EDGE_SHOWN}`)) {
				return rested(w);
			}
			await frames(w.page.browser, 2);
		}
	}
	return assert.fail("the list never reached the loaded start");
}

/**
 * Records per-frame painted gap below the viewport (`window.paintedGaps`), scroller height (`window.paintedHeights`),
 * and scrollTop (`window.paintedTops`) in a ResizeObserver callback right before paint.
 */
export const PAINTED_GAPS = `(() => {
	window.paintedGaps = [];
	window.paintedHeights = [];
	window.paintedTops = [];
	let probe;
	const frame = () => {
		requestAnimationFrame(frame);
		const s = document.querySelector("[data-transcript-scroller]");
		if (s === null || document.querySelector("[data-composer]") === null || s.querySelector("[data-row-key]") === null) return;
		if (probe === undefined) {
			probe = document.createElement("div");
			probe.style.cssText = "position: fixed; left: 0; top: 0; height: 1px; width: 1px; pointer-events: none;";
			document.body.append(probe);
			new ResizeObserver(() => {
				const now = document.querySelector("[data-transcript-scroller]");
				if (now === null) return;
				window.paintedGaps.push(Math.round(now.scrollHeight - now.clientHeight - now.scrollTop));
				window.paintedHeights.push(now.scrollHeight);
				window.paintedTops.push(now.scrollTop);
			}).observe(probe);
		}
		probe.style.width = probe.style.width === "1px" ? "2px" : "1px";
	};
	requestAnimationFrame(frame);
})()`;

/**
 * Records per-frame row movement (`window.paintedMoves`) and blank frames (`window.paintedBlank`) from the first
 * wheel turn, sampled right before paint via a ResizeObserver probe.
 */
export const PAINTED_MOVES = `(() => {
	window.paintedMoves = [];
	window.paintedBlank = 0;
	const s = document.querySelector("[data-transcript-scroller]");
	window.wheelTop = undefined;
	s.addEventListener("wheel", () => { window.wheelTop = s.scrollTop; }, { once: true, passive: true });
	const probe = document.createElement("div");
	probe.style.cssText = "position: fixed; left: 0; top: 0; height: 1px; width: 1px; pointer-events: none;";
	document.body.append(probe);
	let last;
	new ResizeObserver(() => {
		const box = s.getBoundingClientRect();
		const now = new Map();
		for (const row of s.querySelectorAll("[data-row-key]")) {
			const r = row.getBoundingClientRect();
			if (r.bottom > box.top && r.top < box.bottom) now.set(row.dataset.rowKey, r.top - box.top);
		}
		if (window.wheelTop !== undefined && now.size === 0) window.paintedBlank += 1;
		if (window.wheelTop !== undefined && last !== undefined) {
			const key = [...now.keys()].find((key) => last.has(key));
			if (key !== undefined) window.paintedMoves.push(Math.round(now.get(key) - last.get(key)));
		}
		last = now;
	}).observe(probe);
	const frame = () => {
		requestAnimationFrame(frame);
		probe.style.width = probe.style.width === "1px" ? "2px" : "1px";
	};
	requestAnimationFrame(frame);
})()`;

/** Waits until the opened list settles: answer shown, edge idle, at rest, and stable row heights over 3 frames. */
export async function settled(w: SessionWorld): Promise<void> {
	await w.shows("[data-transcript-answer]");
	for (let tries = 0; tries < 100; tries++) {
		await waitEdgeIdle(w);
		await rest(w.page.browser);
		const drawn = (await scrolled(w.page.browser)).rows.map((row) => `${row.key}:${row.height}`).join();
		await frames(w.page.browser, 3);
		if ((await scrolled(w.page.browser)).rows.map((row) => `${row.key}:${row.height}`).join() === drawn) {
			return;
		}
	}
	assert.fail("the list never settled");
}

/** The painted frames recorded since the last reset that were more than 4 px short of the end. */
export function shortFrames(w: SessionWorld): Promise<number[]> {
	return w.page.browser.evaluate<number[]>("window.paintedGaps.filter((gap) => gap > 4)");
}

/** A page script resolving once an IntersectionObserver made now sees the committed answer row containing `text`. */
export function observed(text: string, onScreen: boolean): string {
	return `new Promise((resolve) => {
	const row = [...document.querySelectorAll('[data-transcript-answer="final"]')]
		.find((answer) => answer.textContent.includes(${JSON.stringify(text)}));
	if (row === undefined) return resolve(true);
	const seen = new IntersectionObserver((entries) => {
		if (${onScreen ? "entries.some((entry) => entry.isIntersecting)" : "true"}) { seen.disconnect(); resolve(true); }
	}, { root: document.querySelector("[data-transcript-scroller]") });
	seen.observe(row);
})`;
}
