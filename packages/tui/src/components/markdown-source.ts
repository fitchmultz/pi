import type { Token, Tokens } from "marked";
import { type SelectionDocument, SelectionSource, SourceText } from "../selection-source.ts";

type ContainerToken =
	| Tokens.Blockquote
	| Tokens.Heading
	| Tokens.Strong
	| Tokens.Em
	| Tokens.Del
	| Tokens.Link
	| Tokens.Image
	| Tokens.Paragraph
	| Tokens.Text;

function isListToken(token: Token): token is Tokens.List {
	return token.type === "list";
}

function isTableToken(token: Token): token is Tokens.Table {
	return token.type === "table";
}

function isCodeToken(token: Token): token is Tokens.Code {
	return token.type === "code";
}

function isContainerToken(token: Token): token is ContainerToken {
	switch (token.type) {
		case "blockquote":
		case "heading":
		case "strong":
		case "em":
		case "del":
		case "link":
		case "image":
		case "paragraph":
		case "text":
			return true;
		default:
			return false;
	}
}

/** Maps Marked's declared token transformations back to one original Markdown block. */
export class MarkdownSource extends SelectionSource {
	private readonly rawSources = new WeakMap<object, SourceText>();
	private readonly contentSources = new WeakMap<object, SourceText>();

	constructor(original: string, source: SourceText, token: Token, document: SelectionDocument, offset: number) {
		super(original, document, offset, token.type === "space" || token.type === "def" ? "trivia" : "content");
		this.indexTokens([token], source);
	}

	raw(token: object): SourceText {
		return this.rawSources.get(token) ?? new SourceText("", []);
	}

	content(token: object): SourceText {
		return this.contentSources.get(token) ?? this.raw(token);
	}

	private indexTokens(tokens: readonly Token[], parent: SourceText): void {
		let cursor = 0;
		for (const token of tokens) {
			const start = parent.text.indexOf(token.raw, cursor);
			if (start < 0) {
				continue;
			}
			const raw = parent.slice(start, start + token.raw.length);
			cursor = start + token.raw.length;
			this.rawSources.set(token, raw);
			this.contentSources.set(token, this.indexToken(token, raw));
		}
	}

	private indexToken(token: Token, raw: SourceText): SourceText {
		if (isListToken(token)) {
			this.indexList(token, raw);
			return raw;
		}
		if (isTableToken(token)) {
			this.indexTable(token, raw);
			return raw;
		}
		if (isCodeToken(token)) {
			return raw.lines(token.text, token.codeBlockStyle === "indented" ? 0 : 1);
		}
		if (isContainerToken(token)) {
			return this.indexContainer(token, raw);
		}
		switch (token.type) {
			case "codespan":
				return this.indexCodespan(raw);
			case "escape": {
				const content = raw.slice(1);
				this.format(raw, content);
				return content;
			}
			case "html":
				return raw.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
			default:
				return raw;
		}
	}

	private indexContainer(token: ContainerToken, raw: SourceText): SourceText {
		switch (token.type) {
			case "blockquote": {
				const content = raw.lines(token.text);
				this.indexTokens(token.tokens, content);
				return content;
			}
			case "heading": {
				const atx = /^ {0,3}#{1,6}(?:[ \t]+|$)/.exec(raw.text);
				const content = atx ? raw.slice(atx[0].length).lines(token.text) : raw.lines(token.text);
				this.indexTokens(token.tokens, content);
				this.format(raw.slice(0, raw.text.trimEnd().length), content);
				return content;
			}
			case "strong":
			case "em":
			case "del": {
				const delimiterLength = (token.raw.length - token.text.length) / 2;
				const content = raw.slice(delimiterLength, raw.text.length - delimiterLength);
				this.indexTokens(token.tokens, content);
				this.format(raw, content);
				return content;
			}
			case "link":
			case "image":
				return this.indexLink(token, raw);
			case "paragraph":
			case "text": {
				const content = raw.slice(0, token.text.length);
				if (token.tokens !== undefined) {
					this.indexTokens(token.tokens, content);
				}
				return content;
			}
		}
	}

	private indexList(token: Tokens.List, raw: SourceText): void {
		let itemOffset = 0;
		for (const item of token.items) {
			const itemStart = raw.text.indexOf(item.raw, itemOffset);
			if (itemStart < 0) {
				continue;
			}
			const itemRaw = raw.slice(itemStart, itemStart + item.raw.length);
			itemOffset = itemStart + item.raw.length;
			const itemText = itemRaw.lines(item.text);
			this.rawSources.set(item, itemRaw);
			this.contentSources.set(item, itemText);
			this.indexTokens(item.tokens, itemText);
		}
	}

	private indexLink(token: Tokens.Link | Tokens.Image, raw: SourceText): SourceText {
		const label = raw.replace(/\\(?=[[\]])/g, "");
		let prefix = 0;
		if (token.raw.startsWith("![")) {
			prefix = 2;
		} else if (/^[<[]/.test(token.raw)) {
			prefix = 1;
		}
		const labelStart = label.text.indexOf(token.text, prefix);
		const content =
			labelStart < 0 ? new SourceText(token.text, []) : label.slice(labelStart, labelStart + token.text.length);
		this.indexTokens(token.tokens, content);
		this.format(raw, content);
		return content;
	}

	private indexCodespan(raw: SourceText): SourceText {
		const delimiterLength = /^`+/.exec(raw.text)?.[0].length ?? 0;
		let content = raw.slice(delimiterLength, raw.text.length - delimiterLength).replace(/\n/g, " ");
		if (content.text.startsWith(" ") && content.text.endsWith(" ") && /[^ ]/.test(content.text)) {
			content = content.slice(1, content.text.length - 1);
		}
		this.format(raw, content);
		return content;
	}

	private indexTable(token: Tokens.Table, raw: SourceText): void {
		const lines = raw.text.split("\n");
		let offset = 0;
		for (let row = 0; row < lines.length; row++) {
			const cells = this.tableRowCells(token, row);
			if (cells !== undefined) {
				this.indexTableRow(cells, raw.slice(offset, offset + lines[row].length));
			}
			offset += lines[row].length + 1;
		}
	}

	private tableRowCells(table: Tokens.Table, row: number): Tokens.TableCell[] | undefined {
		if (row === 0) {
			return table.header;
		}
		if (row >= 2) {
			return table.rows[row - 2];
		}
		return undefined;
	}

	private indexTableRow(cells: readonly Tokens.TableCell[], rawLine: SourceText): void {
		const line = rawLine.replace(/\\(?=\|)/g, "");
		let cursor = /^\s*\|/.exec(line.text)?.[0].length ?? 0;
		for (const cell of cells) {
			const start = line.text.indexOf(cell.text, cursor);
			if (start < 0) {
				continue;
			}
			const content = line.slice(start, start + cell.text.length);
			this.contentSources.set(cell, content);
			this.indexTokens(cell.tokens, content);
			cursor = start + cell.text.length;
			const delimiter = line.text.indexOf("|", cursor);
			if (delimiter >= 0) {
				cursor = delimiter + 1;
			}
		}
	}
}
