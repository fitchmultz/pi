// The translations plugin receives its chunks from the page base, which can split ES modules.

import { plugin } from "@earendil-works/pi-roam/v1";
import type { LanguageTexts } from "./languages.ts";

/** The built-in translations plugin. */
export const translationsPlugin = plugin("pi.translations");

type Loaders = ReadonlyMap<string, () => Promise<LanguageTexts>>;

/** The page base's locale loaders; creating the map fetches no catalog. */
export const CatalogLoaders = translationsPlugin.registry<never, Loaders>("catalog-loaders", { version: 1 });

type CatalogFollower = {
	readonly select: (locale: string) => void;
	readonly reconnected: () => void;
	readonly stop: () => void;
};

/** Loads just the selected locale, retrying transient failures until the bound or the next reconnect. */
export function followCatalog(
	loaders: Loaders,
	online: () => boolean,
	changed: (catalog: LanguageTexts | undefined) => void,
	failed: (locale: string, error: unknown) => void,
): CatalogFollower {
	let selected: string | undefined;
	let requested: symbol | undefined;
	let retries = 0;
	let retry: ReturnType<typeof setTimeout> | undefined;

	function loadSelected(): void {
		clearTimeout(retry);
		retry = undefined;
		const locale = selected;
		if (locale === undefined || requested !== undefined) {
			return;
		}
		const load = loaders.get(locale);
		if (load === undefined) {
			return;
		}
		const attempt = Symbol();
		requested = attempt;
		void load().then(
			(catalog) => {
				if (requested === attempt) {
					changed(catalog);
				}
			},
			(error: unknown) => {
				if (requested !== attempt) {
					return;
				}
				requested = undefined;
				if (!online()) {
					return;
				}
				if (retries === 3) {
					failed(locale, error);
				} else {
					retry = setTimeout(loadSelected, 1_000 * 2 ** retries++);
				}
			},
		);
	}

	return {
		select(locale: string): void {
			if (locale === selected) {
				return;
			}
			selected = locale;
			requested = undefined;
			retries = 0;
			changed(undefined);
			loadSelected();
		},
		reconnected(): void {
			retries = 0;
			loadSelected();
		},
		stop(): void {
			clearTimeout(retry);
			selected = undefined;
			requested = undefined;
		},
	};
}
