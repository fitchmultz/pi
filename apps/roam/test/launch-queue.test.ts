// Unit tests for `src/web/launch-queue.ts`: `launch_handler: { client_mode: "focus-existing" }` routing.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { followLaunches, type LaunchParams, launchAction } from "../src/web/launch-queue.ts";

const ORIGIN = "https://roam.example";

await describe("launchAction", async () => {
	await it("keeps the active screen when launched with bare start_url '/'", () => {
		assert.deepEqual(launchAction(`${ORIGIN}/`, ORIGIN, null, "/w/pi/sess1?app=pi.coding.app"), { kind: "none" });
	});

	await it("returns navigate for PWA shortcuts and deep links", () => {
		assert.deepEqual(launchAction(`${ORIGIN}/?app=pi.coding.app`, ORIGIN, null, "/w/pi/sess1?app=pi.coding.app"), {
			kind: "navigate",
			address: "/?app=pi.coding.app",
		});
		assert.deepEqual(launchAction(`${ORIGIN}/-/~inbox?app=pi.coding.app`, ORIGIN, null, "/?app=pi.coding.app"), {
			kind: "navigate",
			address: "/-/~inbox?app=pi.coding.app",
		});
		assert.deepEqual(
			launchAction(`${ORIGIN}/w/pi/sess2?app=pi.coding.app`, ORIGIN, null, "/w/pi/sess1?app=pi.coding.app"),
			{
				kind: "navigate",
				address: "/w/pi/sess2?app=pi.coding.app",
			},
		);
	});

	await it("returns assign for same-origin service routes such as sign-in and invite links", () => {
		assert.deepEqual(launchAction(`${ORIGIN}/_pi-roam/sign-in/owner/?token=abc`, ORIGIN, null, "/"), {
			kind: "assign",
			url: `${ORIGIN}/_pi-roam/sign-in/owner/?token=abc`,
		});
		assert.deepEqual(launchAction(`${ORIGIN}/x/acme.polls/export`, ORIGIN, null, "/?app=pi.coding.app"), {
			kind: "assign",
			url: `${ORIGIN}/x/acme.polls/export`,
		});
	});

	await it("ignores cold launches already at the target address", () => {
		assert.deepEqual(
			launchAction(`${ORIGIN}/-/~inbox?app=pi.coding.app`, ORIGIN, null, "/-/~inbox?app=pi.coding.app"),
			{
				kind: "none",
			},
		);
		assert.deepEqual(launchAction(`${ORIGIN}/_pi-roam/sign-in/owner/`, ORIGIN, null, "/_pi-roam/sign-in/owner/"), {
			kind: "none",
		});
	});

	await it("ignores foreign origins, non-http protocols, malformed URLs, and empty values", () => {
		assert.deepEqual(launchAction(undefined, ORIGIN, null, "/"), { kind: "none" });
		assert.deepEqual(launchAction("", ORIGIN, null, "/"), { kind: "none" });
		assert.deepEqual(launchAction("not a url", ORIGIN, null, "/"), { kind: "none" });
		assert.deepEqual(launchAction("javascript:alert(1)", ORIGIN, null, "/"), { kind: "none" });
		assert.deepEqual(launchAction("https://other.example/?app=pi.coding.app", ORIGIN, null, "/"), { kind: "none" });
		assert.deepEqual(launchAction("https://other.example/_pi-roam/sign-in/owner/", ORIGIN, null, "/"), {
			kind: "none",
		});
	});

	await it("resolves URLs under a framing host link base", () => {
		assert.deepEqual(
			launchAction("https://host.example/roam/-/~inbox?app=pi.coding.app", ORIGIN, "https://host.example/roam", "/"),
			{
				kind: "navigate",
				address: "/-/~inbox?app=pi.coding.app",
			},
		);
	});
});

await describe("followLaunches", async () => {
	await it("routes app launches via go, service routes via assign, and stops after disposal", () => {
		let consumer: ((params: LaunchParams) => void) | undefined;
		const queue = {
			setConsumer: (fn: (params: LaunchParams) => void) => {
				consumer = fn;
			},
		};
		const navigated: string[] = [];
		const assigned: string[] = [];
		let here = "/w/pi/sess1?app=pi.coding.app";
		const stop = followLaunches(() => null, {
			queue,
			origin: () => ORIGIN,
			here: () => here,
			go: (address) => {
				navigated.push(address);
				here = address;
			},
			assign: (url) => {
				assigned.push(url);
			},
		});
		assert.ok(consumer !== undefined, "consumer was registered on launchQueue");
		consumer({ targetURL: `${ORIGIN}/` });
		assert.deepEqual(navigated, [], "bare start_url keeps current session");
		assert.deepEqual(assigned, []);
		consumer({ targetURL: `${ORIGIN}/-/~inbox?app=pi.coding.app` });
		assert.deepEqual(navigated, ["/-/~inbox?app=pi.coding.app"]);
		consumer({ targetURL: `${ORIGIN}/-/~inbox?app=pi.coding.app` });
		assert.deepEqual(navigated, ["/-/~inbox?app=pi.coding.app"], "already at target address");
		consumer({ targetURL: `${ORIGIN}/_pi-roam/sign-in/owner/?code=123` });
		assert.deepEqual(assigned, [`${ORIGIN}/_pi-roam/sign-in/owner/?code=123`]);
		stop();
		consumer({ targetURL: `${ORIGIN}/?app=pi.home.app` });
		consumer({ targetURL: `${ORIGIN}/_pi-roam/sign-in/owner/?code=456` });
		assert.deepEqual(navigated, ["/-/~inbox?app=pi.coding.app"], "disposed consumer ignores later launches");
		assert.deepEqual(assigned, [`${ORIGIN}/_pi-roam/sign-in/owner/?code=123`]);
	});

	await it("is a no-op when the browser does not expose launchQueue", () => {
		const navigated: string[] = [];
		const assigned: string[] = [];
		const stop = followLaunches(() => null, {
			queue: undefined,
			origin: () => ORIGIN,
			here: () => "/",
			go: (address) => {
				navigated.push(address);
			},
			assign: (url) => {
				assigned.push(url);
			},
		});
		stop();
		assert.deepEqual(navigated, []);
		assert.deepEqual(assigned, []);
	});
});
