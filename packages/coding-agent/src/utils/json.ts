/**
 * Blank JSONC comments (`//` and `/* ... *\/`) and trailing commas outside string literals
 * while preserving line and column offsets for `JSON.parse` diagnostics.
 */
export function stripJsonComments(text: string): string {
	const parts: string[] = [];
	let start = 0;
	let previous = "";
	let commaIdx = -1;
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
			// Only a comment can force us to flush a comma before we know whether it's trailing.
			if (commaIdx !== -1) {
				parts.push(text.slice(start, commaIdx), ",");
				commaPart = parts.length - 1;
				start = commaIdx + 1;
				commaIdx = -1;
			}
			parts.push(text.slice(start, i), text.slice(i, end).replace(/[^\r\n]/g, " "));
			start = end;
			i = end - 1;
			continue;
		}

		if (character === "]" || character === "}") {
			if (commaIdx !== -1) {
				parts.push(text.slice(start, commaIdx), " ");
				start = commaIdx + 1;
			} else if (commaPart !== -1) parts[commaPart] = " ";
		}
		commaIdx = -1;
		commaPart = -1;
		// A trailing comma needs a preceding value; don't mask missing values or a second comma.
		if (character === "," && previous !== "" && !"[{,:".includes(previous)) commaIdx = i;
		if (character === '"') {
			while (true) {
				i = text.indexOf('"', i + 1);
				if (i === -1) return parts.length ? parts.join("") + text.slice(start) : text;
				let j = i;
				while (text[j - 1] === "\\") j--;
				if ((i - j) % 2 === 0) break;
			}
		}
		previous = character;
	}
	if (parts.length === 0) return text;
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
