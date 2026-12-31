import { describe, expect, test } from "vitest";
import { expandPromptTemplate, parseCommandArgs, substituteArgs } from "../src/core/prompt-templates.ts";

const args = ["a", "b", "c", "d"];

describe("substituteArgs", () => {
	test.for([
		["ordered and adjacent positions", "$3/$1$2", args, "c/ab"],
		["out-of-range and zero positions", "$1 $0 $5", args, "a  "],
		["multiple-digit positions", "$10 $12 $15", Array.from({ length: 15 }, (_, i) => `val${i}`), "val9 val11 val14"],
		["punctuation after positions", "$1.5", args, "a.5"],
		["both wildcard spellings with positions", "$1: $@ ($ARGUMENTS)", args, "a: a b c d (a b c d)"],
		["empty arguments", "$1/$@/$ARGUMENTS", [], "//"],
		["wildcards embedded in text", "pre$@/$ARGUMENTS-suffix", args, "prea b c d/a b c d-suffix"],
		[
			"literal, case-sensitive matching",
			"$A $$ $ $ARGS $arguments $Arguments $ARGUMENTS",
			args,
			"$A $$ $ $ARGS $arguments $Arguments a b c d",
		],
		["backslash before a placeholder", "Price: \\$100", [], "Price: \\"],
		["unchanged plain text", "Just plain text", args, "Just plain text"],
		[
			"literal argument values",
			"$1/$@/$ARGUMENTS",
			["$1", "$ARGUMENTS", "$100"],
			"$1/$1 $ARGUMENTS $100/$1 $ARGUMENTS $100",
		],
		[
			"Unicode, whitespace, and empty arguments",
			"$1|$@",
			[" 日本語\n🎉", "", "café\t "],
			" 日本語\n🎉| 日本語\n🎉  café\t ",
		],
	] satisfies [string, string, string[], string][])("handles %s", ([, template, values, expected]) => {
		expect(substituteArgs(template, values)).toBe(expected);
	});

	test.for([
		["missing values", `\${1:-7} \${2:-brief}`, [], "7 brief"],
		["partially present values", `\${1:-7} \${2:-brief}`, ["3"], "3 brief"],
		["present values", `\${1:-7} \${2:-brief}`, ["3", "verbose"], "3 verbose"],
		["empty values and defaults with spaces", `Mode: \${1:-seven steps}`, [""], "Mode: seven steps"],
		["literal input", `\${1:-7} \${2:-7}`, ["$ARGUMENTS", "$1"], "$ARGUMENTS $1"],
		["literal fallback", `\${1:-$ARGUMENTS} \${3:-$ARGUMENTS}`, ["a", "b"], "a $ARGUMENTS"],
		["wildcard fallbacks", `\${@:-default}\n\${ARGUMENTS:-default}`, [], "default\ndefault"],
		["wildcard values", `\${@:-default}\n\${ARGUMENTS:-default}`, ["a", "b"], "a b\na b"],
		["mixed positions and wildcards", `$1 \${2:-x} $ARGUMENTS`, ["a"], "a x a"],
	] satisfies [string, string, string[], string][])("applies defaults for %s", ([, template, values, expected]) => {
		expect(substituteArgs(template, values)).toBe(expected);
	});

	test.for([
		["start offset", `\${@:2}`, args, "b c d"],
		["zero offset", `\${@:0}`, args, "a b c d"],
		["start and length", `\${@:2:2}`, args, "b c"],
		["out of range", `\${@:99}/\${@:10:5}`, args, "/"],
		["zero length", `\${@:2:0}`, args, ""],
		["length beyond end", `\${@:2:99}`, args, "b c d"],
		["empty argument lists", `\${@:1}`, [], ""],
		["single argument", `\${@:1}/\${@:2}`, ["only"], "only/"],
		["literal slice values", `\${@:2}`, ["a", `\${@:3}`, "c"], `\${@:3} c`],
		[
			"slices inside words and mixed with other placeholders",
			`$1 pre\${@:2:2}post \${@:4} vs $@`,
			args,
			"a preb cpost d vs a b c d",
		],
		[
			"Unicode, spacing, and punctuation in slices",
			`\${@:2}`,
			["cmd", "first arg", "日本語 🎉", "$100"],
			"first arg 日本語 🎉 $100",
		],
	] satisfies [string, string, string[], string][])("slices arguments with %s", ([, template, values, expected]) => {
		expect(substituteArgs(template, values)).toBe(expected);
	});
});

describe("parseCommandArgs", () => {
	test.for([
		["unquoted whitespace", "  a\n\n\tb  c  ", ["a", "b", "c"]],
		["quoted spaces and newlines", `"line1\nline2" 'first arg' second`, ["line1\nline2", "first arg", "second"]],
		["empty input", "", []],
		// Empty quotes keep their positions, including at the start and end (#10867).
		["empty double quotes", '"" " "', ["", " "]],
		["empty single quotes", "a '' c", ["a", "", "c"]],
		["trailing empty quotes", 'a ""', ["a", ""]],
		[
			"special characters and Unicode",
			"$100 @user #tag 日本語 🎉 café",
			["$100", "@user", "#tag", "日本語", "🎉", "café"],
		],
		// Escape only the enclosing quote; keep other backslashes and ordinary apostrophes (#11861).
		["escaped double quotes", '"quoted \\"text\\""', ['quoted "text"']],
		["escaped single quotes", "'it\\'s here' next", ["it's here", "next"]],
		["quoted Windows paths", "\"C:\\dir\\file\" '\\\\server\\share'", ["C:\\dir\\file", "\\\\server\\share"]],
		["quoted opposite delimiters", "\"it's\" 'a\\\"b'", ["it's", 'a\\"b']],
		["bare backslash", 'say \\"hi', ["say", '\\"hi']],
		[
			"apostrophes inside words",
			"why doesn't the user's cache work",
			["why", "doesn't", "the", "user's", "cache", "work"],
		],
		["unmatched leading apostrophe", "'tis the season", ["'tis", "the", "season"]],
		["unclosed double quote", 'say "hello world', ["say", '"hello', "world"]],
		["unmatched trailing apostrophe", "a '", ["a", "'"]],
		["unclosed quote with escaped delimiter", '"abc\\"', ['"abc\\"']],
		["unclosed quote after a closed quote", "\"it's\" 'x", ["it's", "'x"]],
	] satisfies [string, string, string[]][])("parses %s", ([, input, expected]) => {
		expect(parseCommandArgs(input)).toEqual(expected);
	});
});

describe("expandPromptTemplate", () => {
	test.for([
		// An empty quoted value uses the default without shifting later arguments (#10867).
		[
			"empty double quotes",
			'/review "" src/index.ts',
			`Review $2. Focus: \${1:-correctness}.`,
			"Review src/index.ts. Focus: correctness.",
		],
		[
			"empty single quotes",
			"/review '' src/index.ts",
			`Review $2. Focus: \${1:-correctness}.`,
			"Review src/index.ts. Focus: correctness.",
		],
		[
			"newline between arguments",
			"/review label-2\n\nHere is some description #2.",
			`- arg1: $1\n- rest: \${@:2}`,
			"- arg1: label-2\n- rest: Here is some description #2.",
		],
		["newline after command", "/review\nlabel-2", "arg1: $1", "arg1: label-2"],
	] as const)("expands %s", ([, input, content, expected]) => {
		const filePath = "/tmp/review.md";
		expect(
			expandPromptTemplate(input, [
				{
					name: "review",
					description: "test",
					content,
					sourceInfo: { path: filePath, source: "local", scope: "temporary", origin: "top-level" },
					filePath,
				},
			]),
		).toBe(expected);
	});
});
