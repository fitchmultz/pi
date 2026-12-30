import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
	classifyShellSearchCommand,
	DEFAULT_SEARCH_TIMEOUT_SECONDS,
	formatSearchToolTimeoutMessage,
	formatShellSearchTimeoutMessage,
	MAX_SEARCH_TIMEOUT_SECONDS,
	resolveShellTimeout,
} from "../src/tools/search-bounds.ts";

describe("shell search classification", () => {
	it.each([
		`if ! '/bin/sh' '-c' 'unset TZ
set -efuC
ledger=$dir/shells/$token
printf "%s\\n" "$1"
owner() { /bin/ps -p "$pid" -o lstart=; }
owner' 'register' '/tmp/pi-actor 1' 'token' '1' '{}' 'a' 'b' "$$"; then exit 125; fi`,
		`if ! '/usr/bin/node' '/tmp/pi-subagents/shell.js' '/tmp/pi-actor 1' 'token' "$$"; then exit 125; fi`,
	])("classifies the script after the quote-aware pi-subagents registration preamble", (registration) => {
		expect(classifyShellSearchCommand(`${registration}\nrg needle src | head`)).toBe("search");
		expect(classifyShellSearchCommand(`${registration}\nnpm test | rg failure`)).toBe("general");
	});

	it.each([
		...[
			"find",
			"fd",
			"fdfind",
			"rg",
			"ripgrep",
			"ag",
			"ack",
			"ugrep",
			"ug",
			"mdfind",
			"locate",
			"mlocate",
			"plocate",
			"tree",
		].map((name) => `${name} src`),
		"git -C src grep foo",
		...[
			"-r",
			"-R",
			"--recursive",
			"--dereference-recursive",
			"--directories=recurse",
			"-d recurse",
			"-rn",
			"-rl",
			"-rni",
			"-rnE",
			"-ir",
		].map((flag) => `grep ${flag} foo`),
		"grep needle README.md",
		"egrep -e needle README.md | sort",
		"ggrep -rl needle",
		"fgrep -f patterns.txt README.md",
		"ls -laR /",
		"gls --recursive /",
		"cd src && export LANG=C; FOO='hello world' rg needle . 2>/dev/null |& sort -u | head -20",
		"(rg needle src && find src) | cut -c 2-",
		"{ cd src; rg '#literal' .; } |\n head",
		"# npm test\nrg foo#bar . # ls\nprintf '%s' done",
		"'rg' \"two words\" src 2>&1 <file 2>/dev/null",
		String.raw`r\g 'literal | rm' src`,
		String.raw`r$'\x67' -e $'x\'y' .`,
		"rg a / <<<word",
		"rg a / <<EOF\nnpm test\nEOF\nfd x .",
		"find . <<-'DOC' <<\"THEEND\"\n\tnpm test\n\tDOC\nrm file\nTHEEND",
		"find src -exec grep foo {} +",
		String.raw`find src -execdir rg foo {} \;`,
		"xargs -0n 1 rg foo",
		"find src -print0 | xargs -0 wc -l",
		"env -iu FOO BAR=b command -p builtin -- exec -a label nohup nice -n 1 sudo -Eu root timeout -vk 2 15 time -p stdbuf -oL ionice -c 3 chrt -i 0 rg needle .",
		"bash -euo pipefail -lc 'cd src; sh -c \"rg needle | sort\"'",
		"/bin/dash -c 'find /'",
		"zsh -c 'rg foo' && ksh -c 'find src'",
		"find src 2>/dev/null & echo ok",
		"rg needle src | sort -t o -k 2 | uniq | wc -l",
		"rg --files | sort | uniq -c",
		"rg --files | sort | uniq -",
		"rg --files | sort | uniq -ciw 4 --skip-fields=2 -- -input",
		"rg --files | sort | uniq --group=both --skip-chars 1",
		"rg needle src | sed -e 's/foo/bar/' | awk '{ print $1 }' | column -t",
		String.raw`rg needle src | sed -ne '2,$s|a\|b|c\|d|gp'`,
		"rg needle src | sed 's/[/]/-/; s/old/new/'",
		"rg needle src | grep -h foo | rg -e foo | ggrep foo",
		"rg needle src | (head; tail)",
		"rg needle src | bash -c 'head'",
		"find . -print0 | xargs -0 grep needle",
		"echo src/a.ts | xargs grep needle",
		"printf '%s\\0' src/a.ts | xargs -0 grep needle",
		"echo src/a.ts | xargs -I {} grep needle {}",
		"fd -ex foo",
		"rg -e '--help' src",
		"rg -- --version src",
		"git grep -e -O",
		"bash -c -e 'find ~'",
		"bash -c -- 'find ~'",
		"bash +e -c 'find ~'",
		"bash +o pipefail -c 'find ~'",
		"bash -c 'rg foo' --help",
		"bash -oc pipefail 'fd needle'",
		String.raw`find . -exec grep -F + {} \;`,
		String.raw`rg foo <<EOF
\$(npm test)
\`date\`
EOF`,
		"rg foo <<'EOF'\n$(npm test)\n`date`\nEOF",
		...[
			"-samefile",
			"-newer",
			"-type",
			"-user",
			"-group",
			"-maxdepth",
			"-mindepth",
			"-path",
			"-wholename",
			"-ipath",
			"-iwholename",
			"-regex",
			"-iregex",
			"-size",
			"-perm",
			"-mtime",
			"-mmin",
			"-atime",
			"-amin",
			"-ctime",
			"-cmin",
			"-printf",
		].map((option) => `find . ${option} '-delete'`),
	])("identifies %j as a search", (script) => {
		expect(classifyShellSearchCommand(script)).toBe("search");
	});

	it.each([
		"npm test 2>&1 | grep -i fail",
		"git log --oneline | rg fix",
		"ps aux | grep node",
		"cargo build && rg WARN target/",
		'git commit -m "grep -rn foo ~"',
		'echo "find /"',
		"echo rg; # find /",
		"echo hi <<'DOC'\nfind /\ngrep -rn ~\nDOC",
		"echo hi <<-DOC\n\tfind /\n\tDOC",
		"cat <<EOF\nfind /\nEOF\nrg foo .",
		"ls -la",
		"ls -r",
		"ls -I -R",
		"ls -- -R",
		"command -v rg",
		"echo foo | grep -e -rn",
		"grep needle",
		"grep needle <<<word",
		"grep -e needle < README.md",
		"rg --help",
		"rg --pre ./convert needle .",
		"fd --exec rm {}",
		"find . -delete",
		"find --help",
		"find . -exec rm {} +",
		"find . -ok rg foo {} +",
		"find . -fprint files.txt",
		"find() { echo fake; }; find src",
		"alias find=echo; find src",
		'if ! touch "/tmp/sentinel" "$$"; then exit 125; fi\nrg foo',
		"zsh -c 'npm test | rg foo'",
		"find .; date",
		"{ rg foo; npm test; } | head",
		"find src -name '*.test.ts' | xargs node --test",
		"rg -l TODO src | xargs eslint --fix",
		"rg needle src | python3 transform.py",
		"fd . | xargs rm",
		"rg needle src | sort -o out",
		"rg needle src | sort --output=out",
		"rg needle src | sort file -ou ",
		"rg --files | sort | uniq - manifest.txt",
		"rg --files | sort | uniq - -c",
		"rg --files | sort | uniq {-,manifest.txt}",
		"rg --files > manifest.txt",
		"find src > names & echo ok",
		"rg --files | sort | uniq -- input.txt -output",
		"rg --files | sort | uniq --all-repeated input.txt manifest.txt",
		"rg --files | sort | uniq -f 1 input.txt -w4 manifest.txt",
		"rg needle src | sed -ni 's/a/b/p'",
		"rg needle src | gsed --in-place=.bak 's/a/b/'",
		"rg needle src | awk '{ system(\"date\") }'",
		"rg needle src | sed 's/a/date/e'",
		"rg needle src | sed 's/a/b/ p w manifest.txt'",
		"rg needle src | sed 's/a/b'",
		"rg needle src | sed 's/a/b/unknown'",
		"rg needle src | sed 's/a/b/; /needle/W manifest.txt'",
		"rg needle src | sed --expression='s/a/b/w manifest.txt'",
		"rg needle src | head >out",
		"rg needle src | rg needle dest",
		"rg needle src | rg --files",
		"rg needle src | (head; npm test)",
		"rg needle src | bash -c 'npm test'",
		"rg needle src | echo ok",
		"fd log -x rm {}",
		"rg bug --pre ./hook",
		"rg code --help",
		"rg --help=short",
		"rg --generate=man",
		"rg -V",
		"rg -h",
		"rg -nV foo",
		"rg -nh foo",
		"fd -u -x rm {}",
		"fd -u --help",
		"rg -l TODO | xargs sed /TODO/w /tmp/out",
		"rg -l TODO | xargs sed /TODO/e",
		"find -version",
		"find -help",
		"ack --man",
		"rg foo <<EOF\n$(npm test)\nEOF",
		"rg foo <<EOF\n`date`\nEOF",
		"rg foo <<EOF\n\\\\$(npm test)\nEOF",
		"env -S 'rg foo'",
		"env -S'rg foo'",
		"env -iS'rg foo'",
		"env --split-string='rg foo'",
		"git -v grep needle",
		"git -h grep needle",
		"git grep -O needle",
		"git grep --open-files-in-pager=less needle",
		"git -c core.pager=tee grep needle",
		"git -c pager.grep=tee grep needle",
		"ugrep --filter=converter needle",
		"ug --pager=less needle",
		"ugrep --view=file needle",
		"ag --pager=less needle",
		"ack --pager=less needle",
		"sudo -v rg foo",
		"sudo -e rg foo",
		"bash --rcfile ./startup -c 'rg foo'",
		"sh --init-file ./startup -c 'rg foo'",
		"zsh --rcfile=./startup -c 'rg foo'",
		"find . -exec rg foo + rm -rf /",
		`if ! '/bin/sh' '-c' 'npm test' 'register' "$$"; then exit 125; fi\nrg foo`,
		`if ! '/usr/bin/python' '/tmp/pi-subagents/shell.js' '/tmp/pi-actor' 'token' "$$"; then exit 125; fi\nrg foo`,
	])("does not apply search bounds to %j", (script) => {
		expect(classifyShellSearchCommand(script)).toBe("general");
	});

	it("classifies a substitution with a long run of backslashes without stalling", () => {
		const command = `rg foo | sed 's/${"\\".repeat(128)}/x/'`;
		const moduleUrl = new URL("../src/tools/search-bounds.ts", import.meta.url).href;
		// Bound the child process independently of Vitest in case a synchronous scan stalls.
		const output = execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`import { classifyShellSearchCommand } from ${JSON.stringify(moduleUrl)};
				console.log(classifyShellSearchCommand(process.argv[1]));`,
				command,
			],
			{ encoding: "utf8", timeout: 5_000 },
		);
		expect(output.trim()).toBe("search");
	});

	it.each([
		["Get-ChildItem -Recurse C:\\Users", "search"],
		["gci -r . | Where-Object Name -like '*.ts'", "search"],
		["dir -Recurse:$true .", "search"],
		["& { ls -Recurse . }", "search"],
		["SELECT-STRING needle .\\file.txt | Select-Object -First 3", "search"],
		["sls 'needle' .", "search"],
		["Get-Content README.md | sls needle", "general"],
		["Get-ChildItem .", "general"],
		["Get-ChildItem -Recurse:$false .", "general"],
		["Get-ChildItem -LiteralPath '-Recurse'", "general"],
		["echo 'Get-ChildItem -Recurse C:\\'", "general"],
		["Get-ChildItem -Recurse | Remove-Item", "general"],
		["Get-ChildItem -Recurse | xargs grep needle", "general"],
		["Get-ChildItem -Recurse | bash -c 'head'", "general"],
		["Select-String needle file.txt | Out-File out.txt", "general"],
		["Get-ChildItem -Recurse | Sort-Object Name | Format-Table | Out-String", "search"],
		["echo needle | Select-String needle", "general"],
	] as const)("classifies PowerShell %j", (script, kind) => {
		expect(classifyShellSearchCommand(script, "powershell")).toBe(kind);
	});
});

it("defaults and caps only pure searches", () => {
	const defaults = { defaultTimeoutSeconds: 120 };
	const resolve = (command: string, requestedTimeout?: number) =>
		resolveShellTimeout({ ...defaults, command, requestedTimeout });
	expect(DEFAULT_SEARCH_TIMEOUT_SECONDS).toBe(30);
	expect(MAX_SEARCH_TIMEOUT_SECONDS).toBe(60);
	expect(resolve("fd .")).toEqual({ kind: "search", effectiveTimeoutSeconds: 30, isDefaultTimeout: true });
	expect(resolve("fd .", 120)).toEqual({
		kind: "search",
		effectiveTimeoutSeconds: 60,
		isDefaultTimeout: false,
		clampedFromSeconds: 120,
	});
	expect(resolve("fd .", 60)).toEqual({ kind: "search", effectiveTimeoutSeconds: 60, isDefaultTimeout: false });
	expect(resolve("fd .", 0.2)).toEqual({ kind: "search", effectiveTimeoutSeconds: 0.2, isDefaultTimeout: false });
	expect(resolve("fd .", Infinity)).toEqual({
		kind: "search",
		effectiveTimeoutSeconds: Infinity,
		isDefaultTimeout: false,
	});
	expect(resolve("npm test | rg failure")).toEqual({
		kind: "general",
		effectiveTimeoutSeconds: 120,
		isDefaultTimeout: true,
	});
	expect(resolve("npm test | rg failure", 300)).toEqual({
		kind: "general",
		effectiveTimeoutSeconds: 300,
		isDefaultTimeout: false,
	});
});

it("keeps shell timeout status parseable and distinguishes default, explicit, and capped limits", () => {
	const guidance =
		"\n\nThis command appears to be a filesystem or content search. Do not retry a broad search with a larger timeout or in the background. Instead:\n- Prefer ignore-aware grep or find tools when available (or rg / fd).\n- Narrow the root path to a specific subdirectory (avoid scanning ~, /, or large multi-repo roots).\n- Add path, glob, type, or depth filters (for example find <dir> -maxdepth 3, rg -g '*.ts', or grep --exclude-dir=node_modules) and use a tighter pattern.";
	expect(formatShellSearchTimeoutMessage({ timeoutSeconds: 30, isDefaultTimeout: true })).toBe(
		`Command timed out after 30 seconds (search command limit). The search process group was terminated.${guidance}`,
	);
	expect(formatShellSearchTimeoutMessage({ timeoutSeconds: 1, isDefaultTimeout: false })).toBe(
		`Command timed out after 1 second. The search process group was terminated.${guidance}`,
	);
	expect(
		formatShellSearchTimeoutMessage({
			timeoutSeconds: 60,
			isDefaultTimeout: false,
			clampedFromSeconds: 150,
			shellExit: { exitCode: 7, afterSeconds: 1 },
		}),
	).toBe(
		`Command timed out after 60 seconds (maximum search command limit; requested 150s was capped). The shell exited with code 7 after 1 second, but background processes it started kept writing output until the timeout. The search process group was terminated.${guidance}`,
	);
});

it.each([
	[
		"grep",
		1,
		"Search",
		"1 match",
		'add a glob filter (for example glob: "*.ts" or "src/**/*.ts"), or use a more specific pattern.',
	],
	[
		"grep",
		0,
		"Search",
		"0 matches",
		'add a glob filter (for example glob: "*.ts" or "src/**/*.ts"), or use a more specific pattern.',
	],
	[
		"find",
		1,
		"File search",
		"1 result",
		'use a more specific glob pattern with a leading directory (for example "src/**/*.ts"), or inspect top-level directories with ls first.',
	],
	[
		"find",
		2,
		"File search",
		"2 results",
		'use a more specific glob pattern with a leading directory (for example "src/**/*.ts"), or inspect top-level directories with ls first.',
	],
] as const)("formats %s timeout at count %i", (tool, count, beginning, noun, guidance) => {
	const fileOption = tool === "grep" ? " or file" : "";
	const timeoutSeconds = count === 1 ? 1 : 2;
	const elapsed = count === 1 ? "1 second" : "2 seconds";
	expect(formatSearchToolTimeoutMessage({ tool, timeoutSeconds, displayPath: "src", count })).toBe(
		`${beginning} timed out after ${elapsed} while scanning src (${noun} found before timeout). The search process group was terminated.\n\nNarrow the search before retrying: set path to a specific subdirectory${fileOption} (avoid broad roots like ~ or /), ${guidance}`,
	);
});
