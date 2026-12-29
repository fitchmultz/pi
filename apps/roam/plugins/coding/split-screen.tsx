// The overview stays mounted while a detail opens on the right. A phone detail can render in a portal.

import { useNarrowViewport, useViewportSegmentsPosture } from "@earendil-works/pi-roam/v1/web";
import { type ComponentProps, type ReactNode, useLayoutEffect, useRef } from "react";
import styles from "./coding.module.css";

/** Settings and Inbox share the same two scroll areas and fallback when the rail leaves too little room. */
export function SplitScreen({ children, detail, ...props }: ComponentProps<"div"> & { readonly detail?: ReactNode }) {
	const narrow = useNarrowViewport();
	const posture = useViewportSegmentsPosture();
	const root = useRef<HTMLDivElement>(null);
	const split = detail !== undefined && detail !== null && detail !== false && !narrow;
	// Publish the split grid's actual viewport inline-start offset while dual horizontal viewport segments are active
	// so `.inset` padding and any docked sidebar offset are subtracted from `env(viewport-segment-width 0 0)`.
	useLayoutEffect(() => {
		const element = root.current;
		if (!split || posture !== "dual-horizontal" || element === null) return;
		const update = () => {
			const left = Math.max(0, Math.round(element.getBoundingClientRect().left));
			const value = `${left}px`;
			if (element.style.getPropertyValue("--fold-split-inline-start") !== value) {
				element.style.setProperty("--fold-split-inline-start", value);
			}
		};
		const observer = new ResizeObserver(update);
		observer.observe(element);
		update();
		return () => {
			observer.disconnect();
			element.style.removeProperty("--fold-split-inline-start");
		};
	}, [split, posture]);
	return (
		<div
			{...props}
			className={`${styles.screen} ${styles.splitScreen}`}
			data-coding-split={split ? "" : undefined}
			ref={root}
		>
			{children}
			{detail}
		</div>
	);
}
