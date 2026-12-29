// The shipped locales as split modules of the page base, requested by the translations plugin.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { CatalogLoaders } from "../../plugins/translations/catalog-loaders.ts";
import type { LanguageTexts } from "../../plugins/translations/languages.ts";

const catalogs = new Map<string, () => Promise<LanguageTexts>>([
	["de", () => import("../../plugins/translations/catalogs/de.ts").then(({ german }) => german)],
	["es", () => import("../../plugins/translations/catalogs/es.ts").then(({ spanish }) => spanish)],
	["fr", () => import("../../plugins/translations/catalogs/fr.ts").then(({ french }) => french)],
	["ja", () => import("../../plugins/translations/catalogs/ja.ts").then(({ japanese }) => japanese)],
	["ko", () => import("../../plugins/translations/catalogs/ko.ts").then(({ korean }) => korean)],
	[
		"zh-Hans",
		() => import("../../plugins/translations/catalogs/zh-Hans.ts").then(({ simplifiedChinese }) => simplifiedChinese),
	],
	[
		"zh-Hant",
		() =>
			import("../../plugins/translations/catalogs/zh-Hant.ts").then(({ traditionalChinese }) => traditionalChinese),
	],
]);

export const catalogLoadersFacet = defineFacet((host) => host.serve(CatalogLoaders, { compose: () => catalogs }));
