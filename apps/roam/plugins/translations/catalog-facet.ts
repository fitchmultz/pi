// The shipped locales as split modules of Roam's browser bundle. The page entry installs this provider; the
// translations facet itself is built as a plugin script and does not import these modules.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { CatalogLoaders } from "./catalog-loaders.ts";
import type { LanguageTexts } from "./languages.ts";

const catalogs = new Map<string, () => Promise<LanguageTexts>>([
	["de", () => import("./catalogs/de.ts").then(({ german }) => german)],
	["es", () => import("./catalogs/es.ts").then(({ spanish }) => spanish)],
	["fr", () => import("./catalogs/fr.ts").then(({ french }) => french)],
	["ja", () => import("./catalogs/ja.ts").then(({ japanese }) => japanese)],
	["ko", () => import("./catalogs/ko.ts").then(({ korean }) => korean)],
	["zh-Hans", () => import("./catalogs/zh-Hans.ts").then(({ simplifiedChinese }) => simplifiedChinese)],
	["zh-Hant", () => import("./catalogs/zh-Hant.ts").then(({ traditionalChinese }) => traditionalChinese)],
]);

export const catalogLoadersFacet = {
	name: "pi.catalog-loaders",
	facet: defineFacet((host) => host.serve(CatalogLoaders, { compose: () => catalogs })),
};
