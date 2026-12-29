// A coding tool's output inside the transcript host's panel, with its linked paths or diff lines.

import { CodeText } from "@earendil-works/pi-roam/v1/web";
import { ToolCardPanel } from "@earendil-works/pi-roam/v1/web/transcript";
import styles from "./code-block.module.css";
import { type DiffForm, DiffLines } from "./diff-lines.tsx";
import { LinkedCode } from "./linked-code.tsx";

type CodeBlockProps = {
	readonly label: string;
	readonly code: string;
	readonly language?: string;
	readonly diff?: DiffForm;
	readonly file?: string;
	readonly error?: boolean;
	readonly keep?: "end";
	readonly prompt?: string;
	readonly copy?: string;
};

export function CodeBlock({ label, code, language, diff, file, error, keep, prompt, copy }: CodeBlockProps) {
	return (
		<ToolCardPanel
			data-tools-code={keep ?? "start"}
			data-tools-code-error={error === true ? "" : undefined}
			label={label}
			code={code}
			{...(language === undefined ? {} : { language })}
			error={error}
			keep={keep}
			copy={copy}
			prompt={
				prompt === undefined ? undefined : (
					<span className={styles.prompt} data-tools-code-prompt="">
						<span className={styles.sign} aria-hidden="true">
							{"$ "}
						</span>
						<CodeText code={prompt} language="bash" />
					</span>
				)
			}
			renderCode={(lines) => (
				<span className={styles.lines} data-tools-code-lines="">
					{diff !== undefined ? (
						<DiffLines lines={lines} form={diff} language={language} file={file} />
					) : language === undefined ? (
						<LinkedCode code={lines.join("\n")} />
					) : (
						<CodeText code={lines.join("\n")} language={language} />
					)}
				</span>
			)}
		/>
	);
}
