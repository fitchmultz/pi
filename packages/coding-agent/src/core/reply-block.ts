const HEADER = "Replying to:\n";

interface Passage {
	start: number;
	end: number;
	quote: string;
}

interface ReplyPart {
	quote: string | null;
	reply: string;
}

type Cursor = { line: number; col: number };

function quoteLines(quote: string): string {
	return quote
		.split(/\r\n?|\n/)
		.map((line) => (line ? `> ${line}` : ">"))
		.join("\n");
}

/** Quote selected source as editable prompt text, leaving the reply body untouched. */
export function formatReplyBlock(quote: string, reply: string): string {
	return `${HEADER}${quoteLines(quote)}\n\n${reply}`;
}

/** Only a complete quoted paragraph at the start of a paragraph introduces a reply. */
function passages(text: string): Passage[] {
	const result: Passage[] = [];
	for (let start = text.indexOf(HEADER); start !== -1; start = text.indexOf(HEADER, start + HEADER.length)) {
		if (start !== 0 && !text.endsWith("\n\n", start)) continue;
		const from = start + HEADER.length;
		const separator = text.indexOf("\n\n", from);
		// Submission trims the separator if no response was typed.
		const end = separator === -1 ? text.length : separator;
		const lines = text.slice(from, end).split("\n");
		if (!lines.every((line) => line === ">" || (line.startsWith("> ") && line.length > 2))) continue;
		const quote = lines.map((line) => line.slice(2)).join("\n");
		if (quote.trim()) result.push({ start, end, quote });
	}
	return result;
}

/** Insert a new block on an open line, or add one passage to the current response. */
export function replyInsertion(
	draft: string,
	quote: string,
	cursor?: Cursor,
): { offset: number; text: string; cursor?: Cursor } {
	const lines = draft.split("\n");
	const line = cursor?.line ?? lines.length - 1;
	const start = lines.slice(0, line).reduce((offset, value) => offset + value.length + 1, 0);
	const blocks = passages(draft);
	const index = blocks.findLastIndex((block) => block.start <= start);
	const current = blocks[index];
	const next = blocks[index + 1];
	const before = draft.slice(0, start);
	// The empty answer line supplied by Reply is not a new paragraph opened by the user.
	if (!lines[line]?.trim() && before.trim() && (!current || start > current.end + 2)) {
		const text = (before.endsWith("\n\n") ? "" : "\n") + formatReplyBlock(quote, "");
		// Typing the answer consumes this blank line. Keep a separator before a later reply.
		const separator = next?.start === start + lines[line]!.length + 1 ? "\n" : "";
		return { offset: start, text: text + separator, cursor: { line: line + text.split("\n").length - 1, col: 0 } };
	}
	if (!current) return { offset: 0, text: formatReplyBlock(quote, "") };
	const offset = current.end;
	const text = `\n>\n${quoteLines(quote)}`;
	if (offset === draft.length) return { offset, text: `${text}\n\n` };
	const addedLines = text.split("\n").length - 1;
	// Adjacent unanswered quotes can share a separator. Give the answer its own line before typing.
	const answerStart = offset + 2;
	const answerEnd = next ? next.start - 2 : draft.length;
	const missing = Math.max(0, answerStart - answerEnd);
	if (cursor && start >= answerStart && !missing) {
		return { offset, text, cursor: { line: line + addedLines, col: cursor.col } };
	}
	// From the heading, quote or separator, resume this answer, not a later one.
	if (!next) return { offset, text };
	const answer = draft.slice(0, Math.max(answerStart, answerEnd)).split("\n");
	return {
		offset,
		text: text + "\n".repeat(missing),
		cursor: { line: answer.length - 1 + addedLines, col: answer.at(-1)!.length },
	};
}

/** Separate quoted passages from owner text, retaining each association in multi-part drafts. */
export function parseReplyBlock(text: string): { quote: string; reply: string; parts?: ReplyPart[] } | null {
	const blocks = passages(text);
	const first = blocks[0];
	if (!first) return null;
	if (!first.start && blocks.length === 1) return { quote: first.quote, reply: text.slice(first.end + 2) };
	const parts: ReplyPart[] = [];
	if (first.start) parts.push({ quote: null, reply: text.slice(0, first.start - 2) });
	for (const [index, block] of blocks.entries()) {
		const next = blocks[index + 1];
		parts.push({ quote: block.quote, reply: text.slice(block.end + 2, next ? next.start - 2 : undefined) });
	}
	return {
		quote: blocks.map((block) => block.quote).join("\n\n"),
		reply: parts
			.map((part) => part.reply)
			.filter(Boolean)
			.join("\n\n"),
		parts,
	};
}
