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
