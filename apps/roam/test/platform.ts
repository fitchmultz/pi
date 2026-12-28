// The device a component test's page says it runs on (`navigator.platform`, which `mod` follows: Cmd on Apple's devices,
// Ctrl elsewhere), for the tests of the suite it is called in.

import { afterEach, beforeEach } from "node:test";

/** The browser's native paste shortcut for `page.user.keyboard`. */
export function pasteKeys(): string {
	return navigator.platform.startsWith("Mac") ? "{Meta>}v{/Meta}" : "{Control>}v{/Control}";
}

/** Each test of the suite this is called in runs on `platform` ("Win32", "MacIntel"); the environment's own after it. */
export function onPlatform(platform: string): void {
	// Opening a page installs a new window. Put the property back on the navigator this hook actually changed.
	let device: Navigator;
	let own: PropertyDescriptor | undefined;
	beforeEach(() => {
		device = navigator;
		own = Object.getOwnPropertyDescriptor(device, "platform");
		Object.defineProperty(device, "platform", { value: platform, configurable: true });
	});
	afterEach(() => {
		if (own === undefined) Reflect.deleteProperty(device, "platform");
		else Object.defineProperty(device, "platform", own);
	});
}
