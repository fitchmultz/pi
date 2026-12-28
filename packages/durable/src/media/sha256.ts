// Streaming SHA-256 uses the same implementation in Workers, Node, and the browser.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export function sha256Hex(bytes: Uint8Array): string {
	return bytesToHex(sha256(bytes));
}

export function mediaHash(): { update: (bytes: Uint8Array) => void; digest: () => string } {
	const hash = sha256.create();
	return {
		update(bytes: Uint8Array): void {
			hash.update(bytes);
		},
		digest: (): string => bytesToHex(hash.digest()),
	};
}
