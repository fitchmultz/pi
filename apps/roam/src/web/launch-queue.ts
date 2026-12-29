// PWA launch-queue handling for `launch_handler: { client_mode: "focus-existing" }`.
// When an installed PWA window is already open, tapping the bare app icon (`start_url: "/"`) keeps the active screen
// undisturbed, app shortcuts and deep links route in place through the page's history owner (`navigate`), and
// same-origin service routes (such as sign-in or invite links) open via `location.assign`.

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

/** Browser window extended with the optional WICG `launchQueue` API. */
export type LaunchWindow = Window & {
	readonly launchQueue?: LaunchQueue;
};

/** How a PWA launch's `targetURL` should be handled. */
export type LaunchAction =
	| { readonly kind: "none" }
	| { readonly kind: "navigate"; readonly address: string }
	| { readonly kind: "assign"; readonly url: string };

/** Environment hooks for `followLaunches`, injectable for unit tests. */
export type LaunchHost = {
	readonly queue?: LaunchQueue | undefined;
	readonly origin: () => string;
	readonly here: () => string;
	readonly go: (address: string) => void;
	readonly assign: (url: string) => void;
};

/**
 * Decides how a PWA launch's `targetURL` should be handled:
 * - bare `start_url` (`"/"`) keeps an already-open screen focused (`none`);
 * - launches already at `here` are no-ops (`none`);
 * - in-app addresses (shortcuts, deep links, framing-host addresses under `base`) route via `navigate`;
 * - same-origin non-app service routes (such as sign-in or invite links) open via `assign`;
 * - foreign origins and invalid URLs are ignored (`none`).
 */
export function launchAction(
	targetURL: string | undefined,
	origin: string,
	base: string | null,
	here: string,
): LaunchAction {
	if (targetURL === undefined || targetURL === "") {
		return { kind: "none" };
	}
	const address = ownAddress(targetURL, origin, base, here);
	if (address !== undefined) {
		if (address === "/" || address === here) {
			return { kind: "none" };
		}
		return { kind: "navigate", address };
	}
	let parsed: URL;
	try {
		parsed = new URL(targetURL);
	} catch {
		return { kind: "none" };
	}
	if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== origin) {
		return { kind: "none" };
	}
	if (parsed.pathname + parsed.search === here) {
		return { kind: "none" };
	}
	return { kind: "assign", url: parsed.href };
}

function browserLaunchHost(): LaunchHost {
	const launchWindow: LaunchWindow = window;
	return {
		queue: launchWindow.launchQueue,
		origin: () => location.origin,
		here: currentAddress,
		go: navigate,
		assign: (url) => {
			location.assign(url);
		},
	};
}

/**
 * Registers a `window.launchQueue` consumer when supported by the browser so `focus-existing` PWA launches
 * route shortcuts and deep links in place, open same-origin service routes directly, and leave the active screen
 * undisturbed on bare icon taps.
 */
export function followLaunches(base: () => string | null, host?: LaunchHost): () => void {
	let active = true;
	const env = host ?? browserLaunchHost();
	env.queue?.setConsumer(({ targetURL }) => {
		if (!active) {
			return;
		}
		const action = launchAction(targetURL, env.origin(), base(), env.here());
		switch (action.kind) {
			case "navigate":
				env.go(action.address);
				break;
			case "assign":
				env.assign(action.url);
				break;
			case "none":
				break;
		}
	});
	return () => {
		active = false;
	};
}
