export const DEFAULT_SEARCH_TIMEOUT_SECONDS = 30;
export const MAX_SEARCH_TIMEOUT_SECONDS = 60;

type Shell = "bash" | "powershell";
type CommandKind = "search" | "benign" | "passive" | "general";
type PipelineInput = { stage: number; search: boolean };
type Word = { kind: "word"; text: string; literal: boolean; bare: boolean; assignment: boolean };
type Token = Word | { kind: "operator"; text: string };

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

class ShellLexer {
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
		if (this.heredoc === undefined && (char === "$" || (!this.powershell && "*?[~".includes(char)))) {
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

const benignCommands = new Set(
	"cd pushd popd pwd export unset set shopt umask local typeset declare true false : echo printf".split(" "),
);
const searchCommands = new Set(
	"find fd fdfind rg ripgrep ag ack ugrep ug mdfind locate mlocate plocate tree".split(" "),
);
const shellRunners = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const grepCommands = new Set(["grep", "egrep", "fgrep", "ggrep"]);
function commandName(word: Word | undefined, shell: Shell): string | undefined {
	if (word?.literal !== true) {
		return undefined;
	}
	const name = word.text.split(shell === "powershell" ? /[\\/]/ : "/").at(-1);
	return shell === "powershell" ? name?.toLowerCase().replace(/\.exe$/, "") : name;
}

/** Wrapper options that consume the following argument. */
const wrapperOptions: ReadonlyMap<string, readonly string[]> = new Map([
	["env", "-u -C -a --unset --chdir --argv0".split(" ")],
	["command", []],
	["builtin", []],
	["exec", "-a".split(" ")],
	["nohup", []],
	["nice", "-n --adjustment".split(" ")],
	[
		"sudo",
		"-u -g -h -p -C -D -R -T -r -t -U --user --group --host --prompt --close-from --chdir --chroot --command-timeout --role --type --other-user".split(
			" ",
		),
	],
	["timeout", "-s -k --signal --kill-after".split(" ")],
	["time", "-f -o --format --output".split(" ")],
	["stdbuf", "-i -o -e --input --output --error".split(" ")],
	["ionice", "-c -n -p -P -u --class --classdata --pid --pgid --uid".split(" ")],
	["chrt", "-T -P -D --sched-runtime --sched-period --sched-deadline".split(" ")],
	[
		"xargs",
		"-a -d -E -I -L -n -P -s --arg-file --delimiter --max-lines --max-args --max-procs --max-chars".split(" "),
	],
	["git", "-C -c --git-dir --work-tree --namespace --config-env --super-prefix --attr-source".split(" ")],
]);

function scanOptions(
	words: readonly Word[],
	start: number,
	name: string,
	operands: readonly string[],
): number | undefined {
	let i = start;
	for (; i < words.length; i++) {
		const flag = words[i]?.text ?? "";
		if (flag === "--") {
			return i + 1;
		}
		if (flag === "-" || !flag.startsWith("-")) {
			break;
		}
		if (wrapperIsQuery(name, flag, operands) || (name === "git" && gitPagerOption(flag, words.at(i + 1)?.text))) {
			return undefined;
		}
		if (takesWrapperOperand(flag, operands)) {
			i++;
		}
	}
	return i;
}

function takesWrapperOperand(flag: string, operands: readonly string[]): boolean {
	if (!flag.startsWith("-")) {
		return false;
	}
	if (flag.startsWith("--")) {
		return operands.includes(flag);
	}
	return shortOperandOffset(flag, operands) === flag.length - 1;
}

function shortOperandOffset(flag: string, operands: readonly string[]): number {
	for (let i = 1; i < flag.length; i++) {
		if (operands.includes(`-${flag.charAt(i)}`)) {
			return i;
		}
	}
	return -1;
}

function hasShortOption(flag: string, wanted: RegExp, operands: readonly string[]): boolean {
	if (!flag.startsWith("-") || flag.startsWith("--")) {
		return false;
	}
	const end = shortOperandOffset(flag, operands);
	return wanted.test(flag.slice(1, end === -1 ? undefined : end + 1));
}

const grepLongArgs = new Set(
	"--directories --regexp --file --exclude --exclude-from --exclude-dir --include --label --max-count --before-context --after-context --context --binary-files --devices".split(
		" ",
	),
);
const lsLongArgs = new Set(
	"--ignore --hide --block-size --format --quoting-style --sort --time --time-style --width --tabsize".split(" "),
);
const introspection = new Set(["--help", "--version", "--type-list", "--generate", "-h", "-V"]);

function lsSearch(words: readonly Word[]): boolean {
	for (let i = 0; i < words.length; i++) {
		const flag = words[i].text;
		if (flag === "--") {
			break;
		}
		if (flag === "--recursive" || /^-[^-ITw]*R/.test(flag)) {
			return true;
		}
		if (lsLongArgs.has(flag) || /^-[^-ITw]*[ITw]$/.test(flag)) {
			i++;
		}
	}
	return false;
}

class GrepArguments {
	recursive = false;
	explicitPattern = false;
	readonly positional: string[] = [];

	readLong(flag: string, next: string | undefined): number {
		const parts = flag.split(/=(.*)/s, 2);
		const option = parts[0];
		const attached = parts.at(1);
		if (option === "--directories") {
			this.recursive = (attached ?? next) === "recurse";
		} else if (option === "--recursive" || option === "--dereference-recursive") {
			this.recursive = true;
		} else if (option === "--regexp" || option === "--file") {
			this.explicitPattern = true;
		}
		return attached === undefined && grepLongArgs.has(option) ? 1 : 0;
	}

	readShort(flag: string, next: string | undefined): number {
		for (let i = 1; i < flag.length; i++) {
			const option = flag.charAt(i);
			if (option === "r" || option === "R") {
				this.recursive = true;
			}
			if (!"ABCDefmd".includes(option)) {
				continue;
			}
			const attached = flag.slice(i + 1);
			if (option === "e" || option === "f") {
				this.explicitPattern = true;
			}
			if (option === "d") {
				this.recursive = (attached === "" ? next : attached) === "recurse";
			}
			return attached === "" ? 1 : 0;
		}
		return 0;
	}
}

function grepArguments(words: readonly Word[]): GrepArguments {
	const args = new GrepArguments();
	let options = true;
	for (let i = 0; i < words.length; i++) {
		const flag = words[i].text;
		if (options && flag === "--") {
			options = false;
		} else if (options && flag.startsWith("--")) {
			i += args.readLong(flag, words.at(i + 1)?.text);
		} else if (options && flag !== "-" && flag.startsWith("-")) {
			i += args.readShort(flag, words.at(i + 1)?.text);
		} else {
			args.positional.push(flag);
		}
	}
	return args;
}

function classifyFind(words: readonly Word[], shell: Shell): CommandKind {
	for (let i = 0; i < words.length; i++) {
		const arg = words[i].text;
		if (findOperands.has(arg)) {
			i++;
			continue;
		}
		if (introspection.has(optionKey(arg)) || findEffects.has(arg)) {
			return "general";
		}
		if (arg !== "-exec" && arg !== "-execdir") {
			continue;
		}
		const start = i + 1;
		i = findExecEnd(words, start);
		if (
			i === words.length ||
			classifyCommand(words.slice(start, i), shell, { stage: 0, search: false }) !== "search"
		) {
			return "general";
		}
	}
	return "search";
}

function findExecEnd(words: readonly Word[], start: number): number {
	for (let i = start; i < words.length; i++) {
		const arg = words[i].text;
		if (arg === ";" || (arg === "+" && i > start && words[i - 1].text === "{}")) {
			return i;
		}
	}
	return words.length;
}

const findEffects = new Set("-help -version -delete -fprint -fprint0 -fprintf -fls -ok -okdir".split(" "));
const findOperands = new Set(
	"-name -iname -path -ipath -wholename -iwholename -lname -ilname -regex -iregex -samefile -newer -type -user -group -maxdepth -mindepth -size -perm -mtime -mmin -atime -amin -ctime -cmin -printf".split(
		" ",
	),
);

function classifyShellRunner(words: readonly Word[], input: PipelineInput): CommandKind {
	let command = false;
	let i = 0;
	for (; i < words.length; i++) {
		const flag = words[i].text;
		if (flag === "--") {
			i++;
			break;
		}
		if (!/^[-+]./.test(flag)) {
			break;
		}
		if (["--rcfile", "--init-file", "--help", "--version"].includes(optionKey(flag))) {
			return "general";
		}
		command ||= /^-[^-]*c/.test(flag);
		if (/^[-+][^-]*[oO]/.test(flag)) {
			i++;
		}
	}
	const script = words.at(i);
	return command && script?.literal === true ? classifyScript(script.text, "bash", input) : "general";
}

const powerShellFilters = new Set(
	"select-object where-object measure-object sort-object format-table out-string select-string sls".split(" "),
);

function classifyPowerShell(name: string, args: readonly Word[], stage: number): CommandKind | undefined {
	if (["get-childitem", "gci", "dir", "ls"].includes(name)) {
		return args.some(({ bare, text }) => bare && /^-(?:recurse|r)(?::\$true)?$/i.test(text)) ? "search" : "general";
	}
	if (name === "select-string" || name === "sls") {
		return stage === 0 ? "search" : "passive";
	}
	return undefined;
}

function classifyProgram(
	name: string,
	args: readonly Word[],
	shell: Shell,
	input: PipelineInput,
	implicitTarget: boolean,
): CommandKind {
	if (shellRunners.has(name)) {
		return classifyShellRunner(args, input);
	}
	if (name === "find") {
		return input.search && !implicitTarget ? "general" : classifyFind(args, shell);
	}
	if (searchHasOtherPurpose(name, args)) {
		return "general";
	}
	if (input.search && !implicitTarget) {
		return classifyDownstream(name, args);
	}
	return classifyIndependent(name, args, shell, input.stage, implicitTarget);
}

function classifyIndependent(
	name: string,
	args: readonly Word[],
	shell: Shell,
	stage: number,
	implicitTarget: boolean,
): CommandKind {
	if (shell === "powershell") {
		const kind = classifyPowerShell(name, args, stage);
		if (kind !== undefined) {
			return kind;
		}
	}
	if (benignCommands.has(name)) {
		return implicitTarget ? "general" : "benign";
	}
	if (searchCommands.has(name)) {
		return "search";
	}
	if (grepCommands.has(name)) {
		return classifyGrep(args, stage, implicitTarget);
	}
	if (name === "ls" || name === "gls") {
		return lsSearch(args) ? "search" : "general";
	}
	return isPassiveFilter(name, args) ? "passive" : "general";
}

function grepHasFile(options: GrepArguments): boolean {
	return options.positional.slice(options.explicitPattern ? 0 : 1).some((file) => file !== "-");
}

function classifyGrep(args: readonly Word[], stage: number, implicitTarget: boolean): CommandKind {
	const options = grepArguments(args);
	const hasPattern = options.explicitPattern || options.positional.length > 0;
	return options.recursive || (stage === 0 && grepHasFile(options)) || (implicitTarget && hasPattern)
		? "search"
		: "passive";
}

function classifyDownstream(name: string, args: readonly Word[]): CommandKind {
	if (grepCommands.has(name)) {
		const options = grepArguments(args);
		return !options.recursive && !grepHasFile(options) ? "passive" : "general";
	}
	if (name === "rg" || name === "ripgrep") {
		return ripgrepReadsInput(args) ? "passive" : "general";
	}
	return isPassiveFilter(name, args) ? "passive" : "general";
}

const fdOperands = "-e -E -d -t -j -o -S --extension --exclude --type --max-depth".split(" ");
const rgOperands =
	"-e -f -g -t -T -r -m -M -j -A -B -C --regexp --file --glob --iglob --type --type-not --replace --encoding --color --colors --after-context --before-context --context --max-count --max-columns".split(
		" ",
	);
const patternOperands = "-e -f -g --regexp --file --glob --iglob --extension --exclude".split(" ");
const gitGrepOperands = "-e -f -A -B -C --max-depth --max-count".split(" ");

function ripgrepReadsInput(args: readonly Word[]): boolean {
	let pattern = false;
	let options = true;
	for (let i = 0; i < args.length; i++) {
		const { text } = args[i];
		if (options && text === "--") {
			options = false;
		} else if (options && text !== "-" && text.startsWith("-")) {
			if (text === "--files") {
				return false;
			}
			pattern ||= /^--(?:regexp|file)(?:=|$)/.test(text) || hasShortOption(text, /[ef]/, rgOperands);
			if (takesWrapperOperand(text, rgOperands)) {
				i++;
			}
		} else if (pattern && text !== "-") {
			return false;
		} else {
			pattern = true;
		}
	}
	return true;
}

const simpleFilters = new Set(
	"head tail uniq wc cut tr cat jq column nl rev paste fold fmt less more basename dirname realpath stat file".split(
		" ",
	),
);
const awkFilters = new Set(["awk", "gawk", "mawk", "nawk"]);
const sedOperands = "-e -f --expression --file".split(" ");
const awkOperands = "-F -v -f -i -l --field-separator --assign --file --include --load --source".split(" ");
const sortOperands = "-o -k -S -T -t --output --key --buffer-size --temporary-directory --field-separator".split(" ");

function isPassiveFilter(name: string, args: readonly Word[]): boolean {
	if (simpleFilters.has(name)) {
		return true;
	}
	if (name === "sort") {
		return !hasEffectOption(args, sortOperands, ["--output", "--compress-program"], /o/);
	}
	if (name === "sed" || name === "gsed") {
		return (
			!hasEffectOption(args, sedOperands, ["--in-place", "--file"], /[if]/) &&
			!args.some(({ text }) => sedRunsCommand(text))
		);
	}
	if (awkFilters.has(name)) {
		return (
			!hasEffectOption(args, awkOperands, ["--file", "--include", "--load"], /[fil]/) &&
			!args.some(({ text }) => awkRunsCommand(text))
		);
	}
	return false;
}

function sedRunsCommand(script: string): boolean {
	return /(?:^|[;{}\n])\s*(?:(?:[\d,$!]+|\/(?:\\.|[^/\n])*\/)\s*(?:,\s*(?:[\d,$!]+|\/(?:\\.|[^/\n])*\/)\s*)?!?\s*)?[ewW](?:\s|$)|s(.)(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[0-9gpiImM]*[ew]/.test(
		script,
	);
}

function awkRunsCommand(script: string): boolean {
	const code = script.replace(/"(?:\\.|[^"\\])*"/g, "");
	return /@(?:include|load)\b|\bsystem\s*\(|\b(?:print|printf)\b[^;}\n]*[>|]|\|\s*getline\b/.test(code);
}

function hasEffectOption(
	args: readonly Word[],
	operands: readonly string[],
	long: readonly string[],
	short: RegExp,
): boolean {
	return hasProgramOption(
		args,
		operands,
		(flag) => long.includes(optionKey(flag)) || hasShortOption(flag, short, operands),
	);
}

function searchHasOtherPurpose(name: string, args: readonly Word[]): boolean {
	if (name === "fd" || name === "fdfind") {
		return (
			hasEffectOption(args, fdOperands, ["--exec", "--exec-batch"], /[xX]/) || hasIntrospection(args, fdOperands)
		);
	}
	if (name === "rg" || name === "ripgrep") {
		return (
			hasProgramOption(args, rgOperands, (text) => ["--pre", "--pre-glob"].includes(optionKey(text))) ||
			hasIntrospection(args, rgOperands)
		);
	}
	if (name === "ugrep" || name === "ug") {
		return (
			hasProgramOption(args, patternOperands, (text) =>
				["--filter", "--pager", "--view"].includes(optionKey(text)),
			) || hasIntrospection(args, patternOperands)
		);
	}
	if (name === "ag" || name === "ack") {
		return (
			hasProgramOption(args, patternOperands, (text) => ["--pager", "--man"].includes(optionKey(text))) ||
			hasIntrospection(args, patternOperands)
		);
	}
	return hasIntrospection(args, patternOperands, grepCommands.has(name));
}

function optionKey(flag: string): string {
	return flag.split("=", 1)[0];
}

function hasIntrospection(args: readonly Word[], operands: readonly string[], grep = false): boolean {
	const shortIntrospection = grep ? /V/ : /[hV]/;
	return hasProgramOption(
		args,
		operands,
		(flag) =>
			(introspection.has(optionKey(flag)) && (!grep || flag !== "-h")) ||
			hasShortOption(flag, shortIntrospection, operands),
	);
}

function hasProgramOption(
	args: readonly Word[],
	operands: readonly string[],
	matches: (text: string) => boolean,
): boolean {
	for (let i = 0; i < args.length; i++) {
		const flag = args[i].text;
		if (flag === "--") {
			break;
		}
		if (matches(flag)) {
			return true;
		}
		if (takesWrapperOperand(flag, operands)) {
			i++;
		}
	}
	return false;
}

function skipAssignments(words: readonly Word[], start: number): number {
	let i = start;
	while (i < words.length && words[i].assignment) {
		i++;
	}
	return i;
}

function wrapperIsQuery(name: string, flag: string, operands: readonly string[]): boolean {
	const option = optionKey(flag);
	if (option === "--help" || option === "--version") {
		return true;
	}
	switch (name) {
		case "command":
			return hasShortOption(flag, /[vV]/, operands);
		case "env":
			return option === "--split-string" || hasShortOption(flag, /S/, operands);
		case "git":
			return flag === "-v" || flag === "-h" || flag === "--paginate" || flag === "-p";
		case "sudo":
			return ["--list", "--validate", "--edit"].includes(option) || hasShortOption(flag, /[lVvkKe]/, operands);
		default:
			return false;
	}
}

function gitPagerOption(flag: string, next: string | undefined): boolean {
	const operands = wrapperOptions.get("git") ?? [];
	const offset = shortOperandOffset(flag, operands);
	if (offset < 0 || flag.charAt(offset) !== "c") {
		return false;
	}
	const assigned = flag.slice(offset + 1);
	return /^(?:core\.pager|pager\.grep)=/i.test(assigned === "" ? (next ?? "") : assigned);
}

function classifyCommand(words: readonly Word[], shell: Shell, input: PipelineInput): CommandKind {
	if (shell === "powershell" && input.search) {
		return classifyPowerShellFilter(words);
	}
	let i = skipAssignments(words, 0);
	let xargs = false;
	if (i === words.length) {
		return "benign";
	}
	if (shell === "powershell" && words[i].text === "&") {
		i++;
	}
	for (;;) {
		const name = commandName(words[i++], shell);
		if (name === undefined) {
			return "general";
		}
		const operands = wrapperOptions.get(name);
		if (operands === undefined) {
			return classifyProgram(name, words.slice(i), shell, input, xargs);
		}
		const end = scanOptions(words, i, name, operands);
		if (end === undefined) {
			return "general";
		}
		if (name === "git") {
			return input.search && !xargs ? "general" : classifyGit(words, end, shell);
		}
		xargs ||= name === "xargs";
		i = afterWrapperOperands(name, words, end);
	}
}

function classifyPowerShellFilter(words: readonly Word[]): CommandKind {
	const name = commandName(words.at(words.at(0)?.text === "&" ? 1 : 0), "powershell");
	return powerShellFilters.has(name ?? "") ? "passive" : "general";
}

function afterWrapperOperands(name: string, words: readonly Word[], end: number): number {
	switch (name) {
		case "env":
		case "sudo":
			return skipAssignments(words, end);
		case "timeout":
		case "chrt":
			return end + 1;
		default:
			return end;
	}
}

function classifyGit(words: readonly Word[], subcommand: number, shell: Shell): CommandKind {
	if (commandName(words.at(subcommand), shell) !== "grep") {
		return "general";
	}
	const args = words.slice(subcommand + 1);
	return hasIntrospection(args, gitGrepOperands) ||
		hasEffectOption(args, gitGrepOperands, ["--open-files-in-pager"], /O/)
		? "general"
		: "search";
}

class CommandList {
	result: CommandKind = "benign";
	words: Word[] = [];
	group: CommandKind | undefined;
	private readonly inherited: PipelineInput;
	private searchPipeline: boolean;
	private stageIndex: number;
	private readonly shell: Shell;

	constructor(shell: Shell, input: PipelineInput) {
		this.shell = shell;
		this.inherited = input;
		this.stageIndex = input.stage;
		this.searchPipeline = input.search;
	}

	nextStage(): void {
		this.finishStage();
		this.stageIndex++;
	}

	endPipeline(): void {
		this.finishStage();
		this.stageIndex = this.inherited.stage;
		this.searchPipeline = this.inherited.search;
	}

	get input(): PipelineInput {
		return { stage: this.stageIndex, search: this.searchPipeline };
	}

	get emptyStage(): boolean {
		return this.words.length === 0 && this.group === undefined;
	}

	finishStage(): void {
		if (this.emptyStage) {
			return;
		}
		const kind = this.group ?? classifyCommand(this.words, this.shell, this.input);
		if (kind === "general" || (kind === "passive" && !this.searchPipeline)) {
			this.result = "general";
		} else if (kind === "search") {
			if (this.result !== "general") {
				this.result = "search";
			}
			this.searchPipeline = true;
		} else if (kind === "passive" && this.result === "benign") {
			this.result = "passive";
		}
		this.words = [];
		this.group = undefined;
	}
}

type Group = { list: CommandList; closing: ")" | "}" | undefined };

function beginGroup(list: CommandList, shell: Shell, op: "(" | "{", groups: Group[]): CommandList | undefined {
	const invoked = shell === "powershell" && list.words.length === 1 && list.words[0].text === "&";
	if (!list.emptyStage && !invoked) {
		return undefined;
	}
	list.words.length = 0;
	const nested = new CommandList(shell, list.input);
	groups.push({ list: nested, closing: op === "(" ? ")" : "}" });
	return nested;
}

function classifyTokens(tokens: readonly Token[], shell: Shell, input: PipelineInput): CommandKind {
	let list = new CommandList(shell, input);
	const groups: Group[] = [{ list, closing: undefined }];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token.kind === "word") {
			list.words.push(token);
			continue;
		}
		const op = token.text;
		if (op === "(" || op === "{") {
			const nested = beginGroup(list, shell, op, groups);
			if (nested === undefined) {
				return "general";
			}
			list = nested;
		} else if (op === ")" || op === "}") {
			const group = groups.pop();
			const parent = groups.at(-1);
			if (group?.closing !== op || parent === undefined) {
				return "general";
			}
			list.finishStage();
			parent.list.group = list.result;
			list = parent.list;
		} else if (redirection.test(op)) {
			const target = tokens.at(++i);
			if (!isValidRedirection(list, op, target)) {
				return "general";
			}
		} else {
			classifySeparator(list, shell, op);
		}
	}
	list.finishStage();
	return groups.length === 1 ? list.result : "general";
}

function classifySeparator(list: CommandList, shell: Shell, op: string): void {
	if (op === "|" || op === "|&") {
		list.nextStage();
	} else if (shell === "powershell" && op === "&" && list.emptyStage) {
		list.words.push({ kind: "word", text: op, literal: true, bare: true, assignment: false });
	} else if (op !== "\n" || !list.emptyStage || list.input.stage === 0) {
		list.endPipeline();
	}
}

function isValidRedirection(list: CommandList, op: string, target: Token | undefined): boolean {
	if (target?.kind !== "word") {
		return false;
	}
	return (
		!list.input.search ||
		!op.includes(">") ||
		target.text === "/dev/null" ||
		(op === ">&" && /^(?:\d+|-)$/.test(target.text))
	);
}

function classifyScript(script: string, shell: Shell, input: PipelineInput): CommandKind {
	const tokens = new ShellLexer(script, shell).tokenize();
	if (tokens === undefined) {
		return "general";
	}
	return classifyTokens(shell === "bash" ? skipSubagentRegistration(tokens) : tokens, shell, input);
}

/** pi-subagents checks registration before the supplied script. Quoted newlines belong to its registrar argument. */
function skipSubagentRegistration(tokens: readonly Token[]): readonly Token[] {
	if (tokens.at(0)?.text !== "if" || tokens.at(1)?.text !== "!") {
		return tokens;
	}
	const end = tokens.findIndex(({ kind }) => kind === "operator");
	const pid = tokens.at(end - 1);
	if (end < 5 || pid?.kind !== "word" || pid.text !== "$$" || pid.bare || pid.literal) {
		return tokens;
	}
	if (!isSubagentRegistrar(tokens, end)) {
		return tokens;
	}
	const tail = [";", "then", "exit", "125", ";", "fi", "\n"];
	return tail.every((text, offset) => tokens.at(end + offset)?.text === text)
		? tokens.slice(end + tail.length)
		: tokens;
}

function isSubagentRegistrar(tokens: readonly Token[], end: number): boolean {
	const binary = tokens.at(2)?.text;
	const arg = tokens.at(3)?.text ?? "";
	if (binary === "/bin/sh" && arg === "-c") {
		const registrar = tokens.at(4)?.text ?? "";
		return tokens.at(5)?.text === "register" && registrar.includes("-o lstart=") && registrar.includes("/shells/");
	}
	return end === 7 && /(?:^|\/)(?:node|nodejs)$/.test(binary ?? "") && /(?:^|\/)shell(?:\.[cm]?[jt]s)?$/.test(arg);
}
/** Classify standalone searches and pipelines led by a search, without counting quoted text or here-documents. */
export function classifyShellSearchCommand(command: string, shell: Shell = "bash"): "search" | "general" {
	return classifyScript(command, shell, { stage: 0, search: false }) === "search" ? "search" : "general";
}

export interface ShellTimeout {
	kind: "search" | "general";
	effectiveTimeoutSeconds: number;
	isDefaultTimeout: boolean;
	clampedFromSeconds?: number;
}

/** Callers validate the requested timeout against their overall maximum before applying the search-specific cap. */
export function resolveShellTimeout(options: {
	command: string;
	shell?: Shell;
	requestedTimeout: number | undefined;
	defaultTimeoutSeconds: number;
}): ShellTimeout {
	const { command, shell, requestedTimeout, defaultTimeoutSeconds } = options;
	const kind = classifyShellSearchCommand(command, shell);
	const isDefaultTimeout = requestedTimeout === undefined;
	if (kind === "general") {
		return { kind, effectiveTimeoutSeconds: requestedTimeout ?? defaultTimeoutSeconds, isDefaultTimeout };
	}
	if (
		requestedTimeout !== undefined &&
		Number.isFinite(requestedTimeout) &&
		requestedTimeout > MAX_SEARCH_TIMEOUT_SECONDS
	) {
		return {
			kind,
			effectiveTimeoutSeconds: MAX_SEARCH_TIMEOUT_SECONDS,
			isDefaultTimeout,
			clampedFromSeconds: requestedTimeout,
		};
	}
	return { kind, effectiveTimeoutSeconds: requestedTimeout ?? DEFAULT_SEARCH_TIMEOUT_SECONDS, isDefaultTimeout };
}

function secondsText(seconds: number): string {
	return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}

export function formatShellSearchTimeoutMessage(options: {
	timeoutSeconds: number;
	isDefaultTimeout: boolean;
	clampedFromSeconds?: number;
	shellExit?: { exitCode: number; afterSeconds: number };
}): string {
	const { timeoutSeconds, isDefaultTimeout, clampedFromSeconds, shellExit } = options;
	let limit = "";
	if (isDefaultTimeout) {
		limit = " (search command limit)";
	} else if (clampedFromSeconds !== undefined) {
		limit = ` (maximum search command limit; requested ${clampedFromSeconds}s was capped)`;
	}
	const exited =
		shellExit === undefined
			? ""
			: ` The shell exited with code ${shellExit.exitCode} after ${secondsText(shellExit.afterSeconds)}, but background processes it started kept writing output until the timeout.`;
	return `Command timed out after ${secondsText(timeoutSeconds)}${limit}.${exited} The search process group was terminated.\n\nThis command appears to be a filesystem or content search. Do not retry a broad search with a larger timeout or in the background. Instead:\n- Prefer ignore-aware grep or find tools when available (or rg / fd).\n- Narrow the root path to a specific subdirectory (avoid scanning ~, /, or large multi-repo roots).\n- Add path, glob, type, or depth filters (for example find <dir> -maxdepth 3, rg -g '*.ts', or grep --exclude-dir=node_modules) and use a tighter pattern.`;
}

export function formatSearchToolTimeoutMessage(options: {
	tool: "grep" | "find";
	timeoutSeconds: number;
	displayPath: string;
	count: number;
}): string {
	const { tool, timeoutSeconds, displayPath, count } = options;
	if (tool === "grep") {
		return `Search timed out after ${secondsText(timeoutSeconds)} while scanning ${displayPath} (${count} ${count === 1 ? "match" : "matches"} found before timeout). The search process group was terminated.\n\nNarrow the search before retrying: set path to a specific subdirectory or file (avoid broad roots like ~ or /), add a glob filter (for example glob: "*.ts" or "src/**/*.ts"), or use a more specific pattern.`;
	}
	return `File search timed out after ${secondsText(timeoutSeconds)} while scanning ${displayPath} (${count} ${count === 1 ? "result" : "results"} found before timeout). The search process group was terminated.\n\nNarrow the search before retrying: set path to a specific subdirectory (avoid broad roots like ~ or /), use a more specific glob pattern with a leading directory (for example "src/**/*.ts"), or inspect top-level directories with ls first.`;
}
