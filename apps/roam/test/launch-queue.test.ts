// Unit tests for `src/web/launch-queue.ts`: `launch_handler: { client_mode: "focus-existing" }` routing.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { followLaunches, type LaunchParams, launchTargetAddress } from "../src/web/launch-queue.ts";

const ORIGIN = "https://roam.example";

await describe("launchTargetAddress", async () => {
	await it("keeps the active screen when launched with bare start_url '/'", () => {
		assert.equal(launchTargetAddress(`${ORIGIN}/`, ORIGIN, null, "/w/pi/sess1?app=pi.coding.app"), undefined);
	});

	await it("returns the in-app address for PWA shortcuts and deep links", () => {
		assert.equal(
			launchTargetAddress(`${ORIGIN}/?app=pi.coding.app`, ORIGIN, null, "/w/pi/sess1?app=pi.coding.app"),
			"/?app=pi.coding.app",
		);
		assert.equal(
			launchTargetAddress(`${ORIGIN}/-/~inbox?app=pi.coding.app`, ORIGIN, null, "/?app=pi.coding.app"),
			"/-/~inbox?app=pi.coding.app",
		);
		assert.equal(
			launchTargetAddress(`${ORIGIN}/w/pi/sess2?app=pi.coding.app`, ORIGIN, null, "/w/pi/sess1?app=pi.coding.app"),
			"/w/pi/sess2?app=pi.coding.app",
		);
	});

	await it("ignores cold launches already at the target address", () => {
		assert.equal(
			launchTargetAddress(`${ORIGIN}/-/~inbox?app=pi.coding.app`, ORIGIN, null, "/-/~inbox?app=pi.coding.app"),
			undefined,
		);
	});

	await it("ignores foreign origins, non-app paths, and empty values", () => {
		assert.equal(launchTargetAddress(undefined, ORIGIN, null, "/"), undefined);
		assert.equal(launchTargetAddress("", ORIGIN, null, "/"), undefined);
		assert.equal(launchTargetAddress("https://other.example/?app=pi.coding.app", ORIGIN, null, "/"), undefined);
		assert.equal(launchTargetAddress(`${ORIGIN}/_pi-roam/sign-in/owner/`, ORIGIN, null, "/"), undefined);
	});

	await it("resolves URLs under a framing host link base", () => {
		assert.equal(
			launchTargetAddress(
				"https://host.example/roam/-/~inbox?app=pi.coding.app",
				ORIGIN,
				"https://host.example/roam",
				"/",
			),
			"/-/~inbox?app=pi.coding.app",
		);
	});
});

await describe("followLaunches", async () => {
	await it("registers a consumer that routes launches and stops after disposal", () => {
		let consumer: ((params: LaunchParams) => void) | undefined;
		const target = {
			launchQueue: {
				setConsumer: (fn: (params: LaunchParams) => void) => {
					consumer = fn;
				},
			},
		};
		const navigated: string[] = [];
		let here = "/w/pi/sess1?app=pi.coding.app";
		const stop = followLaunches(() => null, {
			target,
			origin: () => ORIGIN,
			here: () => here,
			go: (address) => {
				navigated.push(address);
				here = address;
			},
		});
		assert.ok(consumer !== undefined, "consumer was registered on launchQueue");
		consumer({ targetURL: `${ORIGIN}/` });
		assert.deepEqual(navigated, [], "bare start_url keeps current session");
		consumer({ targetURL: `${ORIGIN}/-/~inbox?app=pi.coding.app` });
		assert.deepEqual(navigated, ["/-/~inbox?app=pi.coding.app"]);
		consumer({ targetURL: `${ORIGIN}/-/~inbox?app=pi.coding.app` });
		assert.deepEqual(navigated, ["/-/~inbox?app=pi.coding.app"], "already at target address");
		stop();
		consumer({ targetURL: `${ORIGIN}/?app=pi.home.app` });
		assert.deepEqual(navigated, ["/-/~inbox?app=pi.coding.app"], "disposed consumer ignores later launches");
	});

	await it("is a no-op when the browser does not expose launchQueue", () => {
		const navigated: string[] = [];
		const stop = followLaunches(() => null, {
			target: {},
			origin: () => ORIGIN,
			here: () => "/",
			go: (address) => {
				navigated.push(address);
			},
		});
		stop();
		assert.deepEqual(navigated, []);
	});
});
