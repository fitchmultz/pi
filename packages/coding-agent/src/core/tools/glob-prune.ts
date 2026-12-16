/**
 * Negative-only glob exclusions that prune sibling directories outside a glob's leading literal path prefix.
 *
 * Positive `--glob` patterns in ripgrep override `.gitignore`, and passing a subdirectory directly as a
 * search operand bypasses parent ignore rules and follows symlinked roots. Negative-only exclusions keep
 * the search rooted at `.` with native ignore semantics intact while pruning every unrelated branch before
 * `readdir`. Both ripgrep (`--glob '!...'`) and fd (`--exclude '...'`) share the same globset syntax.
 */

const SAFE_LITERAL_SEGMENT = /^[A-Za-z0-9._@+-]+$/;
const MAX_PRUNED_SEGMENTS = 8;
const MAX_SEGMENT_LENGTH = 64;

export interface PrefixPrunePlan {
	/** Leading literal directory segments anchored at the search root (e.g. `["packages", "coding-agent", "src"]`). */
	readonly literalDirs: readonly string[];
	/** Remainder of the pattern after the pruned directory prefix (e.g. `**` + `/*.ts`, `*.ts`, `**`). */
	readonly remainder: string;
	/**
	 * Negative-only rooted globset patterns WITHOUT a leading `!` (e.g. `"/{[!p]*,p,p[!a]*,...}"`).
	 * Pass to ripgrep as `--glob !${pattern}` or to fd as `--exclude ${pattern}`.
	 */
	readonly exclusions: readonly string[];
	/** Rooted path prefix matching `literalDirs` (with case-insensitive character classes when `ignoreCase` is true). */
	readonly dirPrefix: string;
}

function formatLiteralChar(ch: string, ignoreCase: boolean): string {
	if (!ignoreCase) return ch;
	const lo = ch.toLowerCase();
	const hi = ch.toUpperCase();
	return lo === hi ? ch : `[${lo}${hi}]`;
}

function formatNegatedCharClass(ch: string, ignoreCase: boolean): string {
	if (!ignoreCase) return `[!${ch}]`;
	const lo = ch.toLowerCase();
	const hi = ch.toUpperCase();
	return lo === hi ? `[!${ch}]` : `[!${lo}${hi}]`;
}

/**
 * Build the exact rooted globset complement of one literal directory segment `segment` at `prefix`.
 * Matches every non-empty sibling name except `segment` (respecting `ignoreCase`).
 */
function buildSegmentComplement(
	prefix: string,
	segment: string,
	ignoreCase: boolean,
): {
	exclusion: string;
	nextPrefix: string;
} {
	const branches: string[] = [];
	let matched = "";
	for (let i = 0; i < segment.length; i++) {
		if (i > 0) branches.push(matched);
		const ch = segment[i];
		branches.push(`${matched}${formatNegatedCharClass(ch, ignoreCase)}*`);
		matched += formatLiteralChar(ch, ignoreCase);
	}
	branches.push(`${matched}?*`);
	return {
		exclusion: `/${prefix}{${branches.join(",")}}`,
		nextPrefix: `${prefix}${matched}/`,
	};
}

/**
 * Extract leading literal directory segments from a normalized relative path glob and build
 * negative-only exclusions to prune all sibling branches.
 *
 * Returns `undefined` when the pattern has no prunable leading literal directory prefix.
 */
export function buildPrefixExclusions(
	rawPattern: string,
	options: { ignoreCase?: boolean } = {},
): PrefixPrunePlan | undefined {
	const ignoreCase = options.ignoreCase === true;
	const pattern = rawPattern.startsWith("/") ? rawPattern.slice(1) : rawPattern;
	if (pattern.endsWith("/")) return undefined;
	const firstSlash = pattern.indexOf("/");
	if (firstSlash <= 0) return undefined;

	const segments = pattern.split("/");
	if (segments.length < 2) return undefined;

	const literalDirs: string[] = [];
	const exclusions: string[] = [];
	let prefix = "";
	let consumed = 0;

	// Only directory segments (strictly before the last segment) can be pruned as directory prefixes.
	const maxDirs = Math.min(segments.length - 1, MAX_PRUNED_SEGMENTS);
	for (let i = 0; i < maxDirs; i++) {
		const seg = segments[i];
		if (
			seg.length === 0 ||
			seg.length > MAX_SEGMENT_LENGTH ||
			seg === "." ||
			seg === ".." ||
			!SAFE_LITERAL_SEGMENT.test(seg)
		) {
			break;
		}
		literalDirs.push(seg);
		const { exclusion, nextPrefix } = buildSegmentComplement(prefix, seg, ignoreCase);
		exclusions.push(exclusion);
		prefix = nextPrefix;
		consumed = i + 1;
	}

	if (literalDirs.length === 0) return undefined;
	return {
		literalDirs,
		remainder: segments.slice(consumed).join("/"),
		exclusions,
		dirPrefix: prefix,
	};
}
