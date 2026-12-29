// PWA launch-queue handling for `launch_handler: { client_mode: "focus-existing" }`.
// When an installed PWA window is already open, tapping the bare app icon (`start_url: "/"`) keeps the active screen
// undisturbed, while app shortcuts and deep links route in place through the page's history owner (`navigate`).

import { ownAddress } from "../api/v1/web/links.ts";
import { currentAddress, navigate } from "../api/v1/web/route.ts";

/** Subset of the WICG Web App Launch Handler `LaunchParams` read by the page. */
export type LaunchParams = {
	readonly targetURL?: string;
};

/** Subset of the WICG Web App Launch Handler `LaunchQueue` consumed by the page. */
export type LaunchQueue = {
	readonly setConsumer: (consumer: (params: LaunchParams) => void) => void;
};

/** Environment hooks for `followLaunches`, injectable for unit tests. */
export type LaunchHost = {
	readonly target: object;
	readonly origin: () => string;
	readonly here: () => string;
	readonly go: (address: string) => void;
};

/**
 * The in-app address a PWA launch should navigate to, or `undefined` when the current screen should stay put:
 * bare `start_url` (`"/"`) keeps an already-open session focused, launches targeting the current address are no-ops,
 * and non-app or foreign-origin URLs are ignored.
 */
export function launchTargetAddress(
	targetURL: string | undefined,
	origin: string,
	base: string | null,
	here: string,
): string | undefined {
	if (targetURL === undefined || targetURL === "") {
		return undefined;
	}
	const address = ownAddress(targetURL, origin, base, here);
	if (address === undefined || address === "/" || address === here) {
		return undefined;
	}
	return address;
}

/** Extracts `window.launchQueue` at the browser trust boundary without unsafe casts. */
function launchQueueOf(target: object): LaunchQueue | undefined {
	const queue: unknown = Reflect.get(target, "launchQueue");
	if (typeof queue !== "object" || queue === null) {
		return undefined;
	}
	const setConsumer: unknown = Reflect.get(queue, "setConsumer");
	if (typeof setConsumer !== "function") {
		return undefined;
	}
	return {
		setConsumer: (consumer) => {
			Reflect.apply(setConsumer, queue, [consumer]);
		},
	};
}

/**
 * Registers a `window.launchQueue` consumer when supported by the browser so `focus-existing` PWA launches
 * (shortcuts and deep links) navigate in place without reloading or losing the active session on bare icon taps.
 */
export function followLaunches(base: () => string | null, host?: LaunchHost): () => void {
	let active = true;
	const env: LaunchHost = host ?? {
		target: window,
		origin: () => location.origin,
		here: currentAddress,
		go: navigate,
	};
	const queue = launchQueueOf(env.target);
	if (queue !== undefined) {
		queue.setConsumer((params) => {
			if (!active) {
				return;
			}
			const rawTarget: unknown = Reflect.get(params, "targetURL");
			const targetURL = typeof rawTarget === "string" ? rawTarget : undefined;
			const address = launchTargetAddress(targetURL, env.origin(), base(), env.here());
			if (address !== undefined) {
				env.go(address);
			}
		});
	}
	return () => {
		active = false;
	};
}
