// The sandbox and the launcher must agree where an escape ends: the sandbox splits only between them, and the
// launcher decides which complete sequences may reach the terminal.

type Escape =
	| { readonly kind: "escape"; readonly end: number }
	| { readonly kind: "esc-csi"; readonly end: number; readonly bodyStart: number };

/** Scans an ESC or C1 sequence, or returns undefined for text. A complete ESC CSI's final is at `end - 1`. */
export function scanEscape(data: string, start: number): Escape | undefined {
	const code = data.charCodeAt(start);
	const escaped = code === 27;
	if (!escaped && !(code >= 0x80 && code <= 0x9f)) {
		return undefined;
	}
	const at = escaped ? start + 1 : start;
	// A two-byte ESC introducer and its C1 equivalent differ by 0x40.
	const introducer = escaped ? data.charCodeAt(at) + 0x40 : code;
	if (introducer === 0x9b) {
		const bodyStart = at + 1;
		const final = prefixEnd(data, bodyStart, 0x3f);
		if (escaped && final < data.length) {
			return { kind: "esc-csi", end: final + 1, bodyStart };
		}
		return { kind: "escape", end: Math.min(final + 1, data.length) };
	}
	if ([0x90, 0x98, 0x9d, 0x9e, 0x9f].includes(introducer)) {
		return { kind: "escape", end: controlStringEnd(data, at + 1) };
	}
	return { kind: "escape", end: Math.min(prefixEnd(data, at, 0x2f) + 1, data.length) };
}

/** The final byte offset after the sequence's intermediates (and parameters for CSI). */
function prefixEnd(data: string, start: number, high: number): number {
	let at = start;
	for (; at < data.length; at++) {
		const unit = data.charCodeAt(at);
		if (unit < 0x20 || unit > high) {
			break;
		}
	}
	return at;
}

/** A control string ends with BEL, either encoding of ST, or the end of the input. */
function controlStringEnd(data: string, start: number): number {
	for (let at = start; at < data.length; at++) {
		const unit = data.charCodeAt(at);
		if (unit === 7 || unit === 0x9c) {
			return at + 1;
		}
		if (unit === 27 && data[at + 1] === "\\") {
			return at + 2;
		}
	}
	return data.length;
}
