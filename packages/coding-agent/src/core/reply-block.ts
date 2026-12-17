const HEADER = "Replying to:\n";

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

/** Insert only the new passage: earlier quoted lines can contain edits and live paste markers. */
export function replyInsertion(draft: string, quote: string): { offset: number; text: string } {
	if (!parseReplyBlock(draft)) return { offset: 0, text: formatReplyBlock(quote, "") };
	const end = draft.indexOf("\n\n", HEADER.length);
	const text = `\n>\n${quoteLines(quote)}`;
	return end === -1 ? { offset: draft.length, text: `${text}\n\n` } : { offset: end, text };
}

/** Split a leading Pi reply block into quoted source and the user's own words. */
export function parseReplyBlock(text: string): { quote: string; reply: string } | null {
	if (!text.startsWith(HEADER)) return null;
	const end = text.indexOf("\n\n", HEADER.length);
	// Submitting a draft with no reply text trims the trailing separator.
	const lines = text.slice(HEADER.length, end === -1 ? undefined : end).split("\n");
	const source: string[] = [];
	for (const line of lines) {
		if (line === ">") source.push("");
		else if (line.startsWith("> ") && line.length > 2) source.push(line.slice(2));
		else return null;
	}
	const quote = source.join("\n");
	if (!quote.trim()) return null;
	return { quote, reply: end === -1 ? "" : text.slice(end + 2) };
}
