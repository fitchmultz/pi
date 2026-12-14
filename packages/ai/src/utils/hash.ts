const BASE36_NINE_CHAR_SPACE = 36n ** 9n;

/** Incremental 64-bit non-cryptographic hasher (`cyrb64`). */
export class Cyrb64Hasher {
	private h1: number;
	private h2: number;

	constructor(h1 = 0xdeadbeef, h2 = 0x41c6ce57) {
		this.h1 = h1;
		this.h2 = h2;
	}

	/** Copy the current rolling state in O(1) without finalizing. */
	clone(): Cyrb64Hasher {
		return new Cyrb64Hasher(this.h1, this.h2);
	}

	/** Mix a single 32-bit integer value (e.g. length or delimiter) into the state. */
	updateCode(value: number): this {
		this.h1 = Math.imul(this.h1 ^ value, 2654435761);
		this.h2 = Math.imul(this.h2 ^ value, 1597334677);
		return this;
	}

	/** Mix every UTF-16 code unit of `str` into the state. */
	update(str: string): this {
		for (let i = 0; i < str.length; i++) {
			this.updateCode(str.charCodeAt(i));
		}
		return this;
	}

	/** Mix a length- and delimiter-framed string so adjacent pieces never collide across boundaries. */
	updateFramed(str: string): this {
		return this.updateCode(str.length).update(str).updateCode(0x1f);
	}

	/** Compute the finalized `[high, low]` 32-bit unsigned digest without mutating the rolling state. */
	digest(): [number, number] {
		const h1 = Math.imul(this.h1 ^ (this.h1 >>> 16), 2246822507) ^ Math.imul(this.h2 ^ (this.h2 >>> 13), 3266489909);
		const h2 = Math.imul(this.h2 ^ (this.h2 >>> 16), 2246822507) ^ Math.imul(this.h1 ^ (this.h1 >>> 13), 3266489909);
		return [h2 >>> 0, h1 >>> 0];
	}

	/** Snapshot the current rolling state as a compact base36 string. */
	shortHash(): string {
		const [high, low] = this.digest();
		return high.toString(36) + low.toString(36);
	}
}

/** Fast deterministic hash to shorten long strings */
export function shortHash(str: string): string {
	return new Cyrb64Hasher().update(str).shortHash();
}

/** Deterministic 9-character lowercase alphanumeric hash (`[0-9a-z]{9}`). */
export function shortAlphanumericId9(str: string): string {
	const [high, low] = new Cyrb64Hasher().update(str).digest();
	const combined = (BigInt(high) << 32n) | BigInt(low);
	return (combined % BASE36_NINE_CHAR_SPACE).toString(36).padStart(9, "0");
}
