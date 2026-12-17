const HEADER = "Replying to:\n";

/** Quote selected source as editable prompt text, leaving the reply body untouched. */
export function formatReplyBlock(quote: string, reply: string): string {
	const lines = quote.split(/\r\n?|\n/).map((line) => (line ? `> ${line}` : ">"));
	return `${HEADER}${lines.join("\n")}\n\n${reply}`;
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
