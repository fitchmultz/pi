// Unit tests for `skill-exposure.ts`: exact-before-wildcard precedence, wildcard ordering, frontmatter overrides, and
// permissive sanitization of empty keys.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyExposurePatch,
	isSkillModelVisible,
	resolveSkillExposure,
	sanitizeExposureMap,
} from "../skill-exposure.ts";

await test("skill exposure", async (t) => {
	await t.test("resolveSkillExposure prefers exact skill names over matching wildcards", () => {
		const exposure = {
			"*": "manual",
			"deploy-*": "manual",
			"deploy-staging": "direct",
		} as const;
		assert.equal(resolveSkillExposure(exposure, "deploy-staging"), "direct");
		assert.equal(resolveSkillExposure(exposure, "deploy-prod"), "manual");
		assert.equal(resolveSkillExposure(exposure, "review"), "manual");
	});

	await t.test("resolveSkillExposure uses the first matching wildcard pattern in entry order", () => {
		const exposure = {
			"deploy-*": "direct",
			"*": "manual",
		} as const;
		assert.equal(resolveSkillExposure(exposure, "deploy-prod"), "direct");
		assert.equal(resolveSkillExposure(exposure, "review"), "manual");
	});

	await t.test("resolveSkillExposure escapes regex metacharacters and ignores empty keys", () => {
		const exposure = {
			"  ": "manual",
			"v1.0+beta(*)": "manual",
		} as const;
		assert.equal(resolveSkillExposure(exposure, "v1.0+beta(foo)"), "manual");
		assert.equal(resolveSkillExposure(exposure, "v1X0+beta(foo)"), undefined);
		assert.equal(resolveSkillExposure(exposure, "   "), undefined);
	});

	await t.test("isSkillModelVisible respects frontmatter defaults and overrides in both directions", () => {
		const normal = { name: "review", disableModelInvocation: false };
		const hidden = { name: "deploy", disableModelInvocation: true };
		assert.equal(isSkillModelVisible(normal, {}), true);
		assert.equal(isSkillModelVisible(hidden, {}), false);
		assert.equal(isSkillModelVisible(normal, { review: "manual" }), false);
		assert.equal(isSkillModelVisible(hidden, { deploy: "direct" }), true);
		assert.equal(isSkillModelVisible(hidden, { "dep*": "direct" }), true);
	});

	await t.test("applyExposurePatch and sanitizeExposureMap apply patches, delete nulls, and skip empty keys", () => {
		const next = applyExposurePatch(
			{ review: "manual", deploy: "direct" },
			{ "": "manual", "   ": "direct", deploy: null, lint: "manual" },
		);
		assert.deepEqual(next, { review: "manual", lint: "manual" });
		assert.deepEqual(sanitizeExposureMap({ "": "direct", "  ": "manual", review: "manual" }), { review: "manual" });
	});
});
