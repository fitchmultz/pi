// The sign of a working agent (`WorkingMark` of contract.web.ts): pi's vector six-dot braille comet, running while
// its agent works, still and quiet at rest. Its look and reduced-motion rules: working-mark.module.css.

import type { CSSProperties } from "react";
import type { WorkingMarkProps } from "../contract.web.ts";
import styles from "./working-mark.module.css";

/** The six braille dots in clockwise comet order: top-left, top-right, mid-right, bottom-right, bottom-left, mid-left. */
const DOTS: readonly (readonly [number, number])[] = [
	[5.2, 3.6],
	[10.8, 3.6],
	[10.8, 8],
	[10.8, 12.4],
	[5.2, 12.4],
	[5.2, 8],
];

/** The comet: see the file's head (the component behind `WorkingMark`'s token). */
export function WorkingMarkView({ working, className }: WorkingMarkProps) {
	return (
		<span
			aria-hidden
			className={className === undefined ? styles.mark : `${styles.mark} ${className}`}
			data-working={working ? "" : undefined}
		>
			<svg aria-hidden="true" className={styles.svg} viewBox="0 0 16 16" fill="currentColor" focusable="false">
				{DOTS.map(([cx, cy], index) => (
					<circle
						key={`${cx}-${cy}`}
						className={styles.dot}
						cx={cx}
						cy={cy}
						r={1.4}
						style={{ "--dot-index": index } as CSSProperties}
					/>
				))}
			</svg>
		</span>
	);
}
