// The built-in `ComposerFooterView`: the session composer's footer row, the model and thinking pickers at its start,
// an always-reserved inline status slot (e.g. read-aloud controls) that prevents height jumps across pane focus changes,
// and where the conversation works and its figures at its end (composer-footer.module.css).

import styles from "./composer-footer.module.css";
import type { ComposerFooterViewProps } from "./contract.web.ts";

/** The row over its parts (see the file's head). */
export function ComposerFooterImpl({ pickers, location, figures, status }: ComposerFooterViewProps) {
	return (
		<>
			<div className={styles.pickers}>{pickers}</div>
			<div className={styles.details}>
				{location}
				{figures}
			</div>
			{status === undefined ? null : (
				<div className={styles.status} data-composer-status="">
					{status}
				</div>
			)}
		</>
	);
}
