// The built-in `AnswerFoot` shows the time flush-left with the prose, followed by Copy, Quote, and Fork when available.

import type { AnswerFootProps } from "../contract.web.ts";
import styles from "./rows.module.css";

/** Shows the time flush-left and the actions beside it after the last letter appears. */
export function AnswerFootImpl({ arrived, copy, quoteButton, forkButton, timeNode }: AnswerFootProps) {
	return (
		<div className={styles.answerFoot} data-arrived={arrived ? "" : undefined} data-transcript-answer-foot="">
			{timeNode}
			<div className={styles.answerActions}>
				{copy}
				{quoteButton}
				{forkButton}
			</div>
		</div>
	);
}
