/**
 * Blank JSONC comments (`//` and `/* ... *\/`) and trailing commas outside string literals
 * while preserving line and column offsets for `JSON.parse` diagnostics.
 */
export function stripJsonComments(text: string): string {
	const parts: string[] = [];
	let start = 0;
	let previous = "";
	let commaPart = -1;
	for (let i = 0; i < text.length; i++) {
		const character = text[i];
		if (character === " " || character === "\t" || character === "\r" || character === "\n") continue;

		if (character === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
			let end = i + 2;
			if (text[i + 1] === "/") {
				while (end < text.length && text[end] !== "\r" && text[end] !== "\n") end++;
			} else {
				const closing = text.indexOf("*/", end);
				if (closing === -1) throw new SyntaxError("Unterminated block comment");
				end = closing + 2;
			}
			parts.push(text.slice(start, i), text.slice(i, end).replace(/[^\r\n]/g, " "));
			start = end;
			i = end - 1;
			continue;
		}

		if ((character === "]" || character === "}") && commaPart !== -1) parts[commaPart] = " ";
		commaPart = -1;
		// A trailing comma needs a preceding value; don't mask missing values or a second comma.
		if (character === "," && previous !== "" && !"[{,:".includes(previous)) {
			parts.push(text.slice(start, i), ",");
			commaPart = parts.length - 1;
			start = i + 1;
		}
		if (character === '"') {
			while (++i < text.length && text[i] !== '"') {
				if (text[i] === "\\") i++;
			}
		}
		previous = character;
	}
	parts.push(text.slice(start));
	return parts.join("");
}

/** Parse standard JSON fast, falling back to position-preserving JSONC normalization on syntax errors. */
export function parseJsonc(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	return JSON.parse(stripJsonComments(text));
}
