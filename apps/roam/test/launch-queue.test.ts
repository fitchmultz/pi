// Unit tests for `src/web/launch-queue.ts`: `launch_handler: { client_mode: "focus-existing" }` routing.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { followLaunches, type LaunchHost, type LaunchParams, launchAction } from "../src/web/launch-queue.ts";

const ORIGIN = "https://roam.example";

await describe("PWA launches", async () => {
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

	await it("routes app launches via go, service routes via assign, and stops after disposal", () => {
		let consumer: ((params: LaunchParams) => void) | undefined;
		const navigated: string[] = [];
		const assigned: string[] = [];
		let here = "/w/pi/sess1?app=pi.coding.app";
		const host: LaunchHost = {
			queue: {
				setConsumer: (fn) => {
					consumer = fn;
				},
			},
			origin: () => ORIGIN,
			here: () => here,
			go: (address) => {
				navigated.push(address);
				here = address;
			},
			assign: (url) => {
				assigned.push(url);
			},
		};
		assert.doesNotThrow(() => followLaunches(() => null, { ...host, queue: undefined }));
		const stop = followLaunches(() => null, host);
		assert.ok(consumer !== undefined, "consumer was registered on launchQueue");
		consumer({ targetURL: `${ORIGIN}/` });
		assert.deepEqual(navigated, [], "bare start_url keeps current session");
		assert.deepEqual(assigned, []);

		const shortcut = "/?app=pi.coding.app";
		const inbox = "/-/~inbox?app=pi.coding.app";
		consumer({ targetURL: `${ORIGIN}${shortcut}` });
		consumer({ targetURL: `${ORIGIN}${inbox}` });
		assert.deepEqual(navigated, [shortcut, inbox]);
		consumer({ targetURL: `${ORIGIN}${inbox}` });
		assert.deepEqual(navigated, [shortcut, inbox], "already at target address");

		const signIn = "/_pi-roam/sign-in/owner/?code=123";
		consumer({ targetURL: `${ORIGIN}${signIn}` });
		assert.deepEqual(assigned, [`${ORIGIN}${signIn}`]);
		here = signIn;
		consumer({ targetURL: `${ORIGIN}${signIn}` });
		assert.deepEqual(assigned, [`${ORIGIN}${signIn}`], "already at the service route");

		stop();
		consumer({ targetURL: `${ORIGIN}/?app=pi.home.app` });
		consumer({ targetURL: `${ORIGIN}/_pi-roam/sign-in/owner/?code=456` });
		assert.deepEqual(navigated, [shortcut, inbox], "disposed consumer ignores later launches");
		assert.deepEqual(assigned, [`${ORIGIN}${signIn}`]);
	});
});
