import { afterEach, describe, expect, it } from "vitest";
import { createStrictToolLimitSessionTracker } from "../src/api/strict-tool-limits.ts";
import { haveStrictToolsBeenRejected, markStrictToolsRejected } from "../src/api/strict-tool-rejections.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";

describe("strict tool limit sessions", () => {
	afterEach(() => cleanupSessionResources());

	it("keeps provider-scoped session trackers isolated while sharing session cleanup", () => {
		const googleTracker = createStrictToolLimitSessionTracker();
		googleTracker.markExceeded("shared-session");
		expect(googleTracker.hasExceeded("shared-session")).toBe(true);
		expect(haveStrictToolsBeenRejected("shared-session")).toBe(false);

		markStrictToolsRejected("shared-session");
		cleanupSessionResources("shared-session");
		expect(googleTracker.hasExceeded("shared-session")).toBe(false);
		expect(haveStrictToolsBeenRejected("shared-session")).toBe(false);
	});
});
