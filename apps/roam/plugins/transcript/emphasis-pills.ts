// First-class status emphasis pills (`[[Done]]`, `[[Needs you]]`, `[[Failed]]`, `[[In progress]]`, etc.) for Pi Roam
// transcript Markdown, matching Fitch Pi's canonical emphasis vocabulary and semantic tones.

/** Semantic tone for an emphasis pill, mapped to WCAG-verified `--roam-signal-*` CSS tokens. */
export type EmphasisTone = "error" | "warning" | "success" | "danger" | "mode" | "owner" | "neutral";

/** One parsed piece of a prose text run: either plain words or a structured `[[...]]` emphasis pill. */
export type EmphasisPart =
	| { readonly kind: "text"; readonly text: string }
	| {
			readonly kind: "pill";
			readonly raw: string;
			/** Normalized semantic key for tone/classification (synonyms resolved, e.g. `completed` -> `done`). */
			readonly key: string;
			/** Exact leading whitespace preserved from inside `[[...]]` for verbatim plain-text copy. */
			readonly lead: string;
			/** Exact original status word/phrase as authored (never rewritten), preserving verbatim copy. */
			readonly word: string;
			/** Exact original separator whitespace between `word` and `detail`. */
			readonly sep: string;
			/** Exact original trailing detail as authored. */
			readonly detail: string;
			/** Exact trailing whitespace preserved from inside `[[...]]` for verbatim plain-text copy. */
			readonly trail: string;
			readonly tone: EmphasisTone;
	  };

const TONE_ENTRIES: readonly (readonly [EmphasisTone, readonly string[]])[] = [
	["error", ["Failed", "Broken", "Unsafe", "Blocked", "fail", "failing", "error", "rejected", "down"]],
	[
		"warning",
		[
			"Needs you",
			"Decision",
			"Unverified",
			"Partial",
			"Skipped",
			"In progress",
			"Pending",
			"At risk",
			"needs review",
			"waiting",
			"review",
			"todo",
			"stale",
			"draft",
		],
	],
	[
		"success",
		[
			"Done",
			"Passed",
			"Observed",
			"Fixed",
			"Live",
			"Recommended",
			"Keep",
			"pass",
			"ready",
			"merged",
			"safe",
			"verified",
			"shipped",
			"ok",
			"approved",
			"complete",
			"completed",
			"finished",
			"healthy",
		],
	],
	["danger", ["Costs money", "Destructive", "Irreversible"]],
	["mode", ["Brainstorm", "Investigate", "Preview", "Implement", "Verify", "qualify"]],
	["owner", ["Owned", "Shared", "Foreign"]],
	["neutral", ["Inferred", "New", "Changed", "Optional"]],
];

const SYNONYMS: ReadonlyMap<string, string> = new Map([
	["complete", "Done"],
	["completed", "Done"],
	["ok", "Done"],
	["finished", "Done"],
	["pass", "Passed"],
	["fail", "Failed"],
	["failing", "Failed"],
	["error", "Failed"],
	["waiting", "Pending"],
	["needs review", "Review"],
]);

const WORD_TONES: ReadonlyMap<string, EmphasisTone> = (() => {
	const map = new Map<string, EmphasisTone>();
	for (const [tone, words] of TONE_ENTRIES) {
		for (const word of words) {
			map.set(word.toLowerCase(), tone);
		}
	}
	return map;
})();

/** Multi-word phrases checked before single-word splits, longest first. */
const PHRASES: readonly string[] = [...WORD_TONES.keys()]
	.filter((word) => word.includes(" "))
	.sort((a, b) => b.length - a.length);

/** Matches closed `[[...]]` tokens without nested brackets or newlines. */
const PILL_RE = /\[\[([^[\]\n]+)\]\]/g;

/** Requires a human label starting with a Unicode letter (excludes numeric indices like `[[0]]`). */
const LABEL_START_RE = /^\p{L}/u;

/** Punctuation or whitespace boundary allowed immediately after a known multi-word status phrase. */
const PHRASE_BOUNDARY_RE = /^[\s\p{P}]/u;

/** Leading separator characters kept verbatim between a status word/phrase and its trailing detail. */
const DETAIL_SEP_RE = /^[\s:·\-—–/]+/;

/** Single-word separator boundary (whitespace, colon, middle dot, or en/em dash). */
const WORD_SPLIT_RE = /[\s:·—–]/;

/** Splits `inner` into exact original slices (`lead + word + sep + detail + trail === inner`). */
function splitLabelExact(inner: string): {
	readonly lead: string;
	readonly word: string;
	readonly sep: string;
	readonly detail: string;
	readonly trail: string;
} {
	const leadLen = inner.length - inner.trimStart().length;
	const lead = inner.slice(0, leadLen);
	const trimmedEnd = inner.slice(leadLen).trimEnd();
	const trail = inner.slice(leadLen + trimmedEnd.length);
	const lower = trimmedEnd.toLowerCase();
	for (const phrase of PHRASES) {
		if (lower === phrase) {
			return { lead, word: trimmedEnd, sep: "", detail: "", trail };
		}
		if (lower.startsWith(phrase) && PHRASE_BOUNDARY_RE.test(trimmedEnd.slice(phrase.length))) {
			const word = trimmedEnd.slice(0, phrase.length);
			const after = trimmedEnd.slice(phrase.length);
			const sepLen = DETAIL_SEP_RE.exec(after)?.[0].length ?? 0;
			return { lead, word, sep: after.slice(0, sepLen), detail: after.slice(sepLen), trail };
		}
	}
	const splitAt = trimmedEnd.search(WORD_SPLIT_RE);
	if (splitAt === -1) {
		return { lead, word: trimmedEnd, sep: "", detail: "", trail };
	}
	const word = trimmedEnd.slice(0, splitAt);
	const after = trimmedEnd.slice(splitAt);
	const sepLen = DETAIL_SEP_RE.exec(after)?.[0].length ?? 0;
	return { lead, word, sep: after.slice(0, sepLen), detail: after.slice(sepLen), trail };
}

/** Normalizes synonyms to a canonical lowercase key for classification and styling hooks. */
function canonicalKey(word: string): string {
	const lower = word.toLowerCase();
	const synonym = SYNONYMS.get(lower);
	return synonym !== undefined ? synonym.toLowerCase() : lower;
}

/** Resolves a closed `[[label]]` into a typed pill part, or `undefined` if it is not a valid status label. */
export function parseEmphasisPill(raw: string, inner: string): Extract<EmphasisPart, { kind: "pill" }> | undefined {
	const trimmed = inner.trim();
	if (trimmed.length === 0 || !LABEL_START_RE.test(trimmed)) {
		return undefined;
	}
	const { lead, word, sep, detail, trail } = splitLabelExact(inner);
	const lower = word.toLowerCase();
	const tone = WORD_TONES.get(lower) ?? "neutral";
	return {
		kind: "pill",
		raw,
		key: canonicalKey(word),
		lead,
		word,
		sep,
		detail,
		trail,
		tone,
	};
}

/** Splits `text` into plain text and closed `[[...]]` emphasis pills. Fast-paths strings without `[[`. */
export function parseEmphasisPills(text: string): readonly EmphasisPart[] {
	if (!text.includes("[[")) {
		return [{ kind: "text", text }];
	}
	const parts: EmphasisPart[] = [];
	let at = 0;
	for (const match of text.matchAll(PILL_RE)) {
		const index = match.index;
		const inner = match[1];
		const pill = parseEmphasisPill(match[0], inner);
		if (pill === undefined) {
			continue;
		}
		if (index > at) {
			parts.push({ kind: "text", text: text.slice(at, index) });
		}
		parts.push(pill);
		at = index + match[0].length;
	}
	if (parts.length === 0) {
		return [{ kind: "text", text }];
	}
	if (at < text.length) {
		parts.push({ kind: "text", text: text.slice(at) });
	}
	return parts;
}

/** Whether plain prose `text` begins with a `[[Needs you]]` pill (derived from the exact same pill parser). */
export function startsWithNeedsYouText(text: string): boolean {
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("[[")) {
		return false;
	}
	const [first] = parseEmphasisPills(trimmed);
	return first.kind === "pill" && first.key === "needs you";
}
