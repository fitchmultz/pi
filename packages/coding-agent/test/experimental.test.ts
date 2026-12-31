import { describe, expect, it, vi } from "vitest";
import { areExperimentalFeaturesEnabled } from "../src/core/experimental.ts";

describe("areExperimentalFeaturesEnabled", () => {
	it.each([
		{ label: "unset", value: undefined, expected: false },
		{ label: "empty", value: "", expected: false },
		{ label: "1", value: "1", expected: true },
		{ label: "0", value: "0", expected: false },
		{ label: "non-1 string", value: "true", expected: false },
	])("returns $expected when PI_EXPERIMENTAL is $label", ({ value, expected }) => {
		vi.stubEnv("PI_EXPERIMENTAL", value);
		expect(areExperimentalFeaturesEnabled()).toBe(expected);
	});
});
