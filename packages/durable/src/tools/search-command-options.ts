// Command option scanning shared by shell wrappers and filters.
export type CommandArgument = { text: string; literal: boolean };

export function takesWrapperOperand(flag: string, operands: readonly string[]): boolean {
	if (!flag.startsWith("-")) {
		return false;
	}
	if (flag.startsWith("--")) {
		return operands.includes(flag);
	}
	return shortOperandOffset(flag, operands) === flag.length - 1;
}

export function shortOperandOffset(flag: string, operands: readonly string[]): number {
	for (let i = 1; i < flag.length; i++) {
		if (operands.includes(`-${flag.charAt(i)}`)) {
			return i;
		}
	}
	return -1;
}

export function optionKey(flag: string): string {
	return flag.split("=", 1)[0];
}

const uniqOperands = "-f -s -w --skip-fields --skip-chars --check-chars".split(" ");
const uniqLongFlags = new Set(
	"--count --repeated --all-repeated --ignore-case --unique --zero-terminated --group".split(" "),
);

export function isPassiveUniq(args: readonly CommandArgument[]): boolean {
	let options = true;
	let positional = 0;
	for (let i = 0; i < args.length; i++) {
		const { text, literal } = args[i];
		if (!literal) {
			return false;
		}
		if (options && text === "--") {
			options = false;
		} else if (options && /^-./s.test(text)) {
			if (text.startsWith("--")) {
				const key = optionKey(text);
				if (!uniqLongFlags.has(key) && !uniqOperands.includes(key)) {
					return false;
				}
			} else if (!/^-[cdDiuz]*(?:[fsw].*)?$/s.test(text)) {
				return false;
			}
			if (takesWrapperOperand(text, uniqOperands) && literalText(args.at(++i)) === undefined) {
				return false;
			}
		} else {
			if (++positional > 1) {
				return false;
			}
			options = false;
		}
	}
	return true;
}

export function isPassiveSed(args: readonly CommandArgument[]): boolean {
	let positionalScript: CommandArgument | undefined;
	let expression = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		const { text } = arg;
		if (!arg.literal) {
			return false;
		}
		if (text === "--") {
			positionalScript ??= args.at(i + 1);
			break;
		}
		const option = /^(?:--expression(?:=([\s\S]*)|$)|-[nErsuzb]*e([\s\S]+)?$)/.exec(text);
		if (option !== null) {
			const script = option.at(1) ?? option.at(2) ?? literalText(args.at(++i));
			if (!isPassiveSedScript(script)) {
				return false;
			}
			expression = true;
		} else if (text === "-" || !text.startsWith("-")) {
			positionalScript ??= arg;
		} else if (
			!/^(?:-[nErsuzb]+|--(?:quiet|silent|regexp-extended|posix|separate|unbuffered|binary|null-data|sandbox))$/.test(
				text,
			)
		) {
			return false;
		}
	}
	return expression || isPassiveSedScript(literalText(positionalScript));
}

function literalText(arg: CommandArgument | undefined): string | undefined {
	return arg?.literal === true ? arg.text : undefined;
}

function isPassiveSedScript(script: string | undefined): boolean {
	return script !== undefined && !sedRunsCommand(script);
}

function sedRunsCommand(script: string): boolean {
	let pos = 0;
	while (pos < script.length) {
		pos = skipSedMatch(/[ \t;\r\n]*/y, script, pos);
		if (pos === script.length) {
			break;
		}
		pos = skipSedAddress(script, pos);
		if (pos < 0) {
			return true;
		}
		if (script.charAt(pos) === ",") {
			pos = skipSedAddress(script, skipSedMatch(/[ \t]*/y, script, pos + 1));
			if (pos < 0) {
				return true;
			}
		}
		if (script.charAt(pos) === "!") {
			pos = skipSedMatch(/[ \t]*/y, script, pos + 1);
		}
		const command = script.charAt(pos);
		if (command === "{" || command === "}") {
			pos++;
			continue;
		}
		pos = skipSedCommand(script, pos + 1, command);
		if (pos < 0 || (pos < script.length && !";}\r\n#".includes(script.charAt(pos)))) {
			return true;
		}
	}
	return false;
}

function skipSedCommand(script: string, start: number, command: string): number {
	if (command === "") {
		return -1;
	}
	if (command === "s" || command === "y") {
		const delimiter = script.charAt(start);
		const first = skipSedDelimited(script, start + 1, delimiter, command === "s" ? "regexp" : "text");
		const second = first < 0 ? first : skipSedDelimited(script, first, delimiter, "text");
		// Stop at `e`, `w`, or any flag we do not recognize as passive.
		const flags = command === "s" ? /[ \t0-9gpiImM]*/y : /[ \t]*/y;
		return second < 0 ? second : skipSedMatch(flags, script, second);
	}
	if ("#rR".includes(command)) {
		return skipSedMatch(/[^\n]*/y, script, start);
	}
	if ("aic".includes(command)) {
		return skipSedMatch(/(?:\\[\s\S]|[^\\\n])*/y, script, start);
	}
	if ("btT:".includes(command)) {
		return skipSedMatch(/[^;}\n#]*/y, script, start);
	}
	if ("qQlL".includes(command)) {
		return skipSedMatch(/[ \t]*[0-9]*[ \t]*/y, script, start);
	}
	if ("dDgGhHnNpPxFz=".includes(command)) {
		return skipSedMatch(/[ \t]*/y, script, start);
	}
	// This includes the effectful `e`, `w`, and `W` commands.
	return -1;
}

function skipSedMatch(pattern: RegExp, script: string, start: number): number {
	pattern.lastIndex = start;
	return pattern.test(script) ? pattern.lastIndex : start;
}

function skipSedAddress(script: string, start: number): number {
	const char = script.charAt(start);
	if (char === "/" || char === "\\") {
		const delimiter = char === "/" ? start : start + 1;
		const end = skipSedDelimited(script, delimiter + 1, script.charAt(delimiter), "regexp");
		return end < 0 ? end : skipSedMatch(/[ \tIM]*/y, script, end);
	}
	return skipSedMatch(/(?:[0-9]+(?:~[0-9]+)?|[$]|[+~][0-9]+)?[ \t]*/y, script, start);
}

function skipSedDelimited(script: string, start: number, delimiter: string, syntax: "regexp" | "text"): number {
	if (delimiter === "" || delimiter === "\\" || delimiter === "\n" || delimiter.charCodeAt(0) > 0x7f) {
		return -1;
	}
	for (let i = start; i < script.length; i++) {
		const char = script.charAt(i);
		if (char === delimiter) {
			return i + 1;
		}
		if (char === "\n") {
			break;
		}
		if (char === "\\") {
			i++;
		} else if (syntax === "regexp" && char === "[") {
			i = skipSedBracket(script, i + 1);
			if (i < 0) {
				break;
			}
		}
	}
	return -1;
}

function skipSedBracket(script: string, start: number): number {
	let i = start;
	if (script.charAt(i) === "^") {
		i++;
	}
	if (script.charAt(i) === "]") {
		i++;
	}
	for (; i < script.length; i++) {
		const char = script.charAt(i);
		if (char === "]") {
			return i;
		}
		if (char === "\n" || char === "\\") {
			return -1;
		}
		const marker = script.charAt(i + 1);
		if (char === "[" && (marker === ":" || marker === "." || marker === "=")) {
			i = skipSedMatch(/[^\n\]]*/y, script, i + 2);
			if (script.charAt(i) !== "]" || script.charAt(i - 1) !== marker) {
				return -1;
			}
		}
	}
	return -1;
}

export type Shell = "bash" | "powershell";
export type Word = CommandArgument & { kind: "word"; bare: boolean; assignment: boolean };
export type Token = Word | { kind: "operator"; text: string };

const operators = /<<<|<<-|<<|&>>|&>|>>|<>|<&|>&|>\||\|&|&&|\|\||[<>|;&()\n]|[{}](?=$|[\s;|&()<>])/y;
const redirection = /[<>]/;
const assignmentName = /^[A-Za-z_][A-Za-z_0-9]*\+?$/;
const ansiEscapes: Readonly<Record<string, string>> = {
	a: "\x07",
	b: "\b",
	e: "\x1b",
	E: "\x1b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
	"\\": "\\",
	"'": "'",
	'"': '"',
};
const ansiNumeric = /x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})/y;

type Quote = "'" | '"' | "ansi";
type Heredoc = { delimiter: string; stripTabs: boolean; quoted: boolean };

function skipHeredoc(script: string, start: number, { delimiter, stripTabs, quoted }: Heredoc): number {
	let logicalLine = "";
	for (let pos = start; pos <= script.length; ) {
		const end = script.indexOf("\n", pos);
		const line = script.slice(pos, end < 0 ? undefined : end);
		logicalLine += stripTabs ? line.replace(/^\t+/, "") : line;
		if (!quoted && end >= 0 && /(?:^|[^\\])(?:\\\\)*\\$/.test(logicalLine)) {
			logicalLine = logicalLine.slice(0, -1);
		} else {
			if (logicalLine === delimiter) {
				return end < 0 ? script.length : end;
			}
			if (!quoted && /(?:^|[^\\])(?:\\\\)*(?:\$\(|\x60)/.test(logicalLine)) {
				return -1;
			}
			logicalLine = "";
		}
		pos = end < 0 ? script.length + 1 : end + 1;
	}
	return -1;
}

export class ShellLexer {
	private pos = 0;
	private readonly tokens: Token[] = [];
	private quote: Quote | undefined;
	private word: Word | undefined;
	private heredoc: string | undefined;
	private readonly heredocs: Heredoc[] = [];
	private readonly powershell: boolean;
	private readonly script: string;

	constructor(script: string, shell: Shell) {
		this.script = script;
		this.powershell = shell === "powershell";
	}

	tokenize(): Token[] | undefined {
		for (; this.pos < this.script.length; this.pos++) {
			const char = this.script.charAt(this.pos);
			const next = this.script.charAt(this.pos + 1);
			const ok = this.quote === undefined ? this.unquoted(char, next) : this.quoted(this.quote, char, next);
			if (!ok) {
				return undefined;
			}
		}
		this.finishWord();
		if (this.quote !== undefined || this.heredoc !== undefined || this.heredocs.length > 0) {
			return undefined;
		}
		return this.tokens;
	}

	private currentWord(): Word {
		this.word ??= { kind: "word", text: "", bare: true, literal: true, assignment: false };
		return this.word;
	}

	private finishWord(): void {
		if (this.word === undefined) {
			return;
		}
		this.tokens.push(this.word);
		if (this.heredoc !== undefined) {
			this.heredocs.push({ delimiter: this.word.text, stripTabs: this.heredoc === "<<-", quoted: !this.word.bare });
			this.heredoc = undefined;
		}
		this.word = undefined;
	}

	private quoteAt(char: string, next: string): Quote | undefined {
		if (char === "'" || char === '"') {
			return char;
		}
		if (!this.powershell && char === "$" && next === "'") {
			return "ansi";
		}
		return undefined;
	}

	private unquoted(char: string, next: string): boolean {
		const quote = this.quoteAt(char, next);
		if (quote !== undefined) {
			this.quote = quote;
			this.currentWord().bare = false;
			if (quote === "ansi") {
				this.pos++;
			}
			return true;
		}
		if (char === (this.powershell ? "`" : "\\") && next !== "") {
			this.escape(next);
			return true;
		}
		return this.unquotedWord(char, next);
	}

	private unquotedWord(char: string, next: string): boolean {
		if (this.word === undefined && char === "#") {
			const end = this.script.indexOf("\n", this.pos);
			this.pos = end < 0 ? this.script.length : end - 1;
			return true;
		}
		if (char === " " || char === "\t" || (this.powershell && char === "\r")) {
			this.finishWord();
			return true;
		}
		return this.readOperatorOrWord(char, next);
	}

	private readOperatorOrWord(char: string, next: string): boolean {
		if (this.isSubstitution(char, next) || (!this.powershell && redirection.test(char) && next === "(")) {
			return false;
		}
		operators.lastIndex = this.pos;
		const operator = operators.exec(this.script)?.[0];
		if (operator !== undefined && (this.word === undefined || (char !== "{" && char !== "}"))) {
			return this.operator(operator);
		}
		this.appendUnquoted(char);
		return true;
	}

	private isSubstitution(char: string, next: string): boolean {
		return (!this.powershell && char === "`") || (char === "$" && next === "(");
	}

	private appendUnquoted(char: string): void {
		const word = this.currentWord();
		if (char === "=" && word.bare && assignmentName.test(word.text)) {
			word.assignment = true;
		}
		if (this.heredoc === undefined && (char === "$" || (!this.powershell && "*?[~{}".includes(char)))) {
			word.literal = false;
		}
		word.text += char;
	}

	private operator(op: string): boolean {
		if (this.heredoc !== undefined && this.word === undefined) {
			return false;
		}
		if (this.word?.bare === true && redirection.test(op) && /^\d+$/.test(this.word.text)) {
			this.word = undefined;
		}
		this.finishWord();
		this.tokens.push({ kind: "operator", text: op });
		this.pos += op.length - 1;
		if (!this.powershell && (op === "<<" || op === "<<-")) {
			this.heredoc = op;
		}
		if (op === "\n") {
			return this.skipHeredocs();
		}
		return true;
	}

	private skipHeredocs(): boolean {
		for (const heredoc of this.heredocs) {
			this.pos = skipHeredoc(this.script, this.pos + 1, heredoc);
			if (this.pos < 0) {
				return false;
			}
		}
		this.heredocs.length = 0;
		return true;
	}

	private escape(next: string): void {
		if (next !== "\n") {
			const word = this.currentWord();
			word.bare = false;
			word.text += next;
		}
		this.pos++;
	}

	private quoted(quote: Quote, char: string, next: string): boolean {
		const word = this.currentWord();
		if (char === (quote === "ansi" ? "'" : quote)) {
			if (this.powershell && next === char) {
				this.escape(char);
			} else {
				this.quote = undefined;
			}
		} else if (quote === "ansi" && char === "\\" && next !== "") {
			return this.ansiEscape(word, next);
		} else if (quote === '"') {
			return this.doubleQuoted(word, char, next);
		} else {
			word.text += char;
		}
		return true;
	}

	private doubleQuoted(word: Word, char: string, next: string): boolean {
		if (this.powershell ? char === "`" : char === "\\" && /["$\x60\\\n]/.test(next)) {
			this.escape(next);
			return true;
		}
		if (this.heredoc === undefined) {
			if (this.isSubstitution(char, next)) {
				return false;
			}
			if (char === "$") {
				word.literal = false;
			}
		}
		word.text += char;
		return true;
	}

	private ansiEscape(word: Word, next: string): boolean {
		ansiNumeric.lastIndex = this.pos + 1;
		const numeric = ansiNumeric.exec(this.script);
		if (numeric === null) {
			word.text += ansiEscapes[next] ?? `\\${next}`;
			this.pos++;
			return true;
		}
		const octal = numeric.at(4);
		const code = octal === undefined ? Number.parseInt(numeric[0].slice(1), 16) : Number.parseInt(octal, 8);
		if (code === 0 || code > 0x10ffff) {
			return false;
		}
		word.text += String.fromCodePoint(code);
		this.pos += numeric[0].length;
		return true;
	}
}
