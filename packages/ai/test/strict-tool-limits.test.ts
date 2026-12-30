import { afterEach, describe, expect, it } from "vitest";
import { createStrictToolLimitSessionTracker } from "../src/api/strict-tool-limits.ts";
import { haveStrictToolsBeenRejected, markStrictToolsRejected } from "../src/api/strict-tool-rejections.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";

describe("strict tool limit sessions", () => {
	afterEach(() => cleanupSessionResources());

	it("IMP-137: ignores empty IDs without clearing tracked sessions", () => {
		const tracker = createStrictToolLimitSessionTracker();
		tracker.markExceeded("");
		tracker.markExceeded("first");
		tracker.markExceeded("second");
		expect(tracker.hasExceeded("")).toBe(false);
		cleanupSessionResources("");
		expect(tracker.hasExceeded("first")).toBe(true);
		expect(tracker.hasExceeded("second")).toBe(true);
		cleanupSessionResources("first");
		expect(tracker.hasExceeded("first")).toBe(false);
		expect(tracker.hasExceeded("second")).toBe(true);
		cleanupSessionResources();
		expect(tracker.hasExceeded("second")).toBe(false);
	});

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
