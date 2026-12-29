// The rail's foot (target §20, "The rail"; on a phone the drawer's foot): what it shows, gathered into a plain model
// (`RailFootModel`), drawn by the `RailFootView` token (the built-in `rail-foot-view.tsx`, or a plugin's replacement).
// The gear opens Pi's Settings face, whose You group leads to the person's settings, and closes Global settings while
// they show. Custom footers may also use the rail's display switch.

import { PI_WORKSPACE } from "@earendil-works/pi-roam/v1";
import { useLinks, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { useMemo } from "react";
import { RailFootView } from "./contract.web.ts";
import type { RailThings } from "./rail-model.ts";

/**
 * Where the foot is drawn: the desktop's sidebar, `collapsed` or not (a foot of its own collapses it with Elanor's
 * `Sidebar.Trigger`, as the built-in does); or the phone's drawer, which `close`s.
 */
export type RailFootFrame =
	| { readonly kind: "sidebar"; readonly collapsed: boolean }
	| { readonly kind: "drawer"; readonly close: () => void };

/** What the rail's foot shows: the model `RailFootView` draws, its actions included. */
export type RailFootModel = {
	readonly frame: RailFootFrame;
	/**
	 * Pi's Settings, `pressed` while Global settings show: `toggle` opens them, or closes them while pressed (closing the
	 * drawer first); `undefined` for a reader not present at Pi.
	 */
	readonly settings: { readonly pressed: boolean; readonly toggle: () => void } | undefined;
	/** The rail's things switch: which things it shows (`RailThings`), and `show` to change it. */
	readonly things: { readonly shown: RailThings; readonly show: (things: RailThings) => void };
};

/** What the frame gives the foot: where it is drawn, the Global settings' Close and the rail model's things switch. */
export type RailFootProps = {
	readonly frame: RailFootFrame;
	/** Close of Global settings, only while they show. */
	readonly closeGlobal: (() => void) | undefined;
	readonly shown: RailThings;
	readonly show: (things: RailThings) => void;
};

/** The foot: its model gathered, drawn by `RailFootView` (see the file's head). */
export function RailFoot({ frame, closeGlobal, shown, show }: RailFootProps) {
	const links = useLinks();
	// Pi: the page's one hold (the chrome holds it for the page's life).
	const pi = useWorkspace(PI_WORKSPACE, INFO);
	const info = pi.kind === "ready" ? pi.held.data.info : undefined;
	const model = useMemo((): RailFootModel => {
		const settings =
			info?.present === true
				? {
						pressed: closeGlobal !== undefined,
						toggle: () => {
							if (closeGlobal === undefined)
								return links.open({ kind: "workspace", workspace: info.workspace }, SETTINGS_FACE);
							// Opening takes the drawer's history entry. Close replaces the page under it instead.
							if (frame.kind === "drawer") frame.close();
							closeGlobal();
						},
					}
				: undefined;
		return { frame, settings, things: { shown, show } };
	}, [frame, info, closeGlobal, links, shown, show]);
	return <RailFootView model={model} />;
}

/** What the foot reads of Pi. */
const INFO = ["info"] as const;

const SETTINGS_FACE = { kind: "settings" } as const;
