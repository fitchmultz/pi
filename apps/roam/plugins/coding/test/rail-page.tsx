// What the rail's component tests share (`rail-view.component.test.tsx`, `rail-rename.test.tsx`, `rail-pinned.test.tsx`): the
// phone's drawer opened, a level's own items in order, and the path in the coding app at one of its pieces.

import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { CodingApp } from "@earendil-works/pi-roam/v1/coding";
import type { Viewport } from "@earendil-works/pi-roam/v1/testing";
import type { ComponentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { present } from "../../../test/world-page.tsx";
import type { RailThings } from "../rail-model.ts";

export const RAIL_OPTIONS = "[data-coding-rail-options]";

export async function showFiles(page: ComponentPage, state: RailThings): Promise<void> {
	await page.user.click(await present(RAIL_OPTIONS));
	await page.user.click(await present(`[data-coding-show-files='${state}']`));
}

/** Open the phone drawer unless the rail already fills the screen. */
export async function openRail(page: ComponentPage, viewport: Viewport): Promise<void> {
	if (!viewport.phone) return;
	const entry = await present("[data-coding-rail-home], [data-coding-rail-open]");
	if (entry.hasAttribute("data-coding-rail-home")) return;
	await page.user.click(entry);
	await present("[data-coding-drawer] [data-coding-rail]");
}

/** The ids of level `level`'s own items in the rail, in order (not those of a level below one of them). */
export const itemsAt = (level: WorkspaceId) =>
	[...document.querySelectorAll<HTMLElement>(`[data-coding-level='${level}'] [data-coding-item]`)]
		.filter((e) => e.parentElement?.closest<HTMLElement>("[data-coding-level]")?.dataset.codingLevel === level)
		.map((e) => e.dataset.codingItem);

/** The address of `piece` over the workspace at the end of `path`, in the coding app or in `app`. */
export const pieceAt = (path: readonly WorkspaceId[], piece: string, app: string = CodingApp) =>
	`/w/${path.join("/")}${piece}?app=${app}`;
