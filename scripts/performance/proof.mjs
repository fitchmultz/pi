import { createHash } from "node:crypto";

/** @param {unknown} value */
export function sha256(value) {
	if (ArrayBuffer.isView(value)) {
		return createHash("sha256")
			.update(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
			.digest("hex");
	}
	// JSON.stringify can return undefined for non-serializable top-level values.
	/** @type {unknown} */
	const data = typeof value === "string" ? value : JSON.stringify(value);
	return createHash("sha256")
		.update(typeof data === "string" ? data : "undefined")
		.digest("hex");
}

// Called outside measured regions. Compare witnesses, never diagnostic counters or timestamps.
/** @param {string} name @param {unknown} input @param {unknown} output */
export function witness(name, input, output) {
	console.log(JSON.stringify({ verification: { name, inputSha256: sha256(input), outputSha256: sha256(output) } }));
}
