import { createRequire } from "node:module";
import type sharp from "sharp";

export type SharpModule = typeof sharp;

const require = createRequire(import.meta.url);

function isSharp(value: unknown): value is SharpModule {
	return (
		typeof value === "function" &&
		"versions" in value &&
		typeof value.versions === "object" &&
		value.versions !== null &&
		"sharp" in value.versions &&
		typeof value.versions.sharp === "string"
	);
}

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
		if (isSharp(loaded)) {
			cachedSharp = loaded;
		} else if (loaded !== null && typeof loaded === "object" && "default" in loaded && isSharp(loaded.default)) {
			cachedSharp = loaded.default;
		} else {
			cachedSharp = null;
		}
	} catch {
		cachedSharp = null;
	}
	return cachedSharp;
}
