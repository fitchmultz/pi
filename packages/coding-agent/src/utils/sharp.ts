import { createRequire } from "node:module";
import type sharp from "sharp";

export type SharpModule = typeof sharp;

const require = createRequire(import.meta.url);

let cachedSharp: SharpModule | null | undefined;

/**
 * Lazily load the optional `sharp` native image processor.
 * Returns null when `sharp` or its platform binary is unavailable (for example on Android/Termux
 * or standalone Bun executables), allowing callers to fall back to Photon.
 */
export function loadSharp(): SharpModule | null {
	if (cachedSharp !== undefined) {
		return cachedSharp;
	}
	try {
		const loaded: unknown = require("sharp");
		if (typeof loaded === "function") {
			cachedSharp = loaded as SharpModule;
		} else if (
			loaded !== null &&
			typeof loaded === "object" &&
			"default" in loaded &&
			typeof loaded.default === "function"
		) {
			cachedSharp = loaded.default as SharpModule;
		} else {
			cachedSharp = null;
		}
	} catch {
		cachedSharp = null;
	}
	return cachedSharp;
}
