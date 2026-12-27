// JSON Pointer (RFC 6901): segment escaping and unescaping, parsing pointers into segments, and formatting paths.

/** Escapes one JSON Pointer segment (`~` to `~0`, then `/` to `~1`). */
export function escapePointerSegment(segment: string): string {
	return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

/** Unescapes one JSON Pointer segment (`~1` to `/`, then `~0` to `~`). */
export function unescapePointerSegment(segment: string): string {
	return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

/** Unescaped segments of `pointer`, or `[]` for `""` and strings not starting with `"/"`. */
export function parseJsonPointer(pointer: string): string[] {
	if (pointer === "" || !pointer.startsWith("/")) {
		return [];
	}
	return pointer.slice(1).split("/").map(unescapePointerSegment);
}

/** Formats `segments` as a JSON Pointer (`""` when empty). */
export function formatJsonPointer(segments: readonly string[]): string {
	if (segments.length === 0) {
		return "";
	}
	return `/${segments.map(escapePointerSegment).join("/")}`;
}

/** `pointer` extended with one escaped `segment`. */
export function appendPointer(pointer: string, segment: string | number): string {
	return `${pointer}/${escapePointerSegment(String(segment))}`;
}
