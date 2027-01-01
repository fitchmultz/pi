// A text written in while the reader watches (`Reveals`, Max's Text reveal spec), on Elanor's `TextReveal.Root`.
// Elanor's reveal paints over what React rendered and never renders: a streamed token still renders only the
// component that shows its text.

import { TextReveal } from "@earendil-works/elanor-react";
import { type ReactNode, useLayoutEffect, useState } from "react";
import type { Reveal } from "./reveals.ts";
import { useTranscript } from "./transcript-context.ts";

/** The color scheme currently applied to the page: explicit `data-color-scheme`, else the OS media query. */
function effectiveColorScheme(): "light" | "dark" {
	const explicit = document.documentElement.dataset.colorScheme;
	if (explicit === "light" || explicit === "dark") return explicit;
	return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/**
 * `children`, text `id`, written in as `reveal` says while it arrives; `complete` once all of it did. Tells the
 * transcript's `Reveals` while it is being written on screen.
 */
export function WrittenIn(props: {
	readonly id: string;
	readonly reveal: Reveal;
	readonly complete: boolean;
	readonly children: ReactNode;
}) {
	const { reveals } = useTranscript();
	const { id, reveal } = props;
	const revealing = TextReveal.useRevealing(reveal.handle);
	const [themeMount, setThemeMount] = useState(0);
	useLayoutEffect(() => {
		reveals.writing(id, revealing);
		return () => reveals.writing(id, false);
	}, [reveals, id, revealing]);
	// Elanor's `TextReveal` caches each tinted element's computed color in an inline `--text-reveal-color` custom
	// property and keeps its fade highlight until detach. Remounting `TextReveal.Root` with the same `handle` when the
	// effective color scheme changes while revealing detaches stale highlights and resumes cleanly at the saved offset.
	useLayoutEffect(() => {
		if (!revealing) return undefined;
		let scheme = effectiveColorScheme();
		const onThemeChange = () => {
			const next = effectiveColorScheme();
			if (next === scheme) return;
			scheme = next;
			setThemeMount((count) => count + 1);
		};
		const media = matchMedia("(prefers-color-scheme: dark)");
		const root = new MutationObserver(onThemeChange);
		root.observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme"] });
		media.addEventListener("change", onThemeChange);
		return () => {
			root.disconnect();
			media.removeEventListener("change", onThemeChange);
		};
	}, [revealing]);
	return (
		<TextReveal.Root key={themeMount} handle={reveal.handle} from={reveal.from} complete={props.complete}>
			{props.children}
		</TextReveal.Root>
	);
}
