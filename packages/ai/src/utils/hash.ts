const BASE36_NINE_CHAR_SPACE = 36n ** 9n;

function cyrb64(str: string): [number, number] {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < str.length; i++) {
		const ch = str.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return [h2 >>> 0, h1 >>> 0];
}

/** Fast deterministic hash to shorten long strings */
export function shortHash(str: string): string {
	const [high, low] = cyrb64(str);
	return high.toString(36) + low.toString(36);
}

/** Deterministic 9-character lowercase alphanumeric hash (`[0-9a-z]{9}`). */
export function shortAlphanumericId9(str: string): string {
	const [high, low] = cyrb64(str);
	const combined = (BigInt(high) << 32n) | BigInt(low);
	return (combined % BASE36_NINE_CHAR_SPACE).toString(36).padStart(9, "0");
}
