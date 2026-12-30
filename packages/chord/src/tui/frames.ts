// Frames for the terminal (slice 11 §4; fix round 1, Fable L9): the launcher drops a frame over 64 KiB whole (an escape
// it could hide is never written in parts), so the sandbox splits a large write into frames, each cut only between
// escape sequences and never inside a surrogate pair: a first paint of a large true-colour screen arrives whole.

import { scanEscape } from "./escapes.ts";

/** The most UTF-16 units of one frame: at most 3 UTF-8 bytes each, so under the launcher's 64 KiB. */
export const FRAME_UNITS = 16 * 1024;

/** `data` as frames of at most `FRAME_UNITS` units, cut outside escape sequences (one longer is its own frame). */
export function splitFrames(data: string): string[] {
	if (data.length <= FRAME_UNITS) return [data];
	const frames: string[] = [];
	let start = 0;
	// The last place a frame may end: after a character or a whole sequence, never inside one.
	let safe = 0;
	let index = 0;
	while (index < data.length) {
		const end = scanEscape(data, index)?.end ?? unitEnd(data, index);
		if (end - start > FRAME_UNITS && safe > start) {
			frames.push(data.slice(start, safe));
			start = safe;
		}
		index = end;
		safe = end;
	}
	frames.push(data.slice(start));
	return frames;
}

/** The index after the character at `index`, a surrogate pair kept together. */
function unitEnd(data: string, index: number): number {
	const code = data.charCodeAt(index);
	const low = data.charCodeAt(index + 1);
	return code >= 0xd800 && code <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? index + 2 : index + 1;
}
