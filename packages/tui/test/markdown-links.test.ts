import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { Chalk } from "chalk";
import { Markdown, type MarkdownTheme } from "../src/components/markdown.ts";
import { copySelectionSource, renderForSelectionReader } from "../src/selection-source.ts";
import { resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { getOsc8LinkAtColumn, stripTerminalSequences } from "../src/utils.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

const chalk = new Chalk({ level: 3 });

function stripAnsi(line: string): string {
	return line.replace(/\x1b\[[0-9;]*m/g, "");
}

function stripOsc8AndAnsi(line: string): string {
	return stripAnsi(line.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, ""));
}

await describe("Markdown links", async () => {
	afterEach(() => {
		resetCapabilitiesCache();
	});

	await it("preserves bytes when no link matches and limits multiline clickable areas", () => {
		const markdown = "# 日本語\n\n**plain** and *styled*, with ~~text~~ and an `@` sign.";
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		const plain = new Markdown(markdown, 1, 0, defaultMarkdownTheme).render(23);
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		assert.deepStrictEqual(new Markdown(markdown, 1, 0, defaultMarkdownTheme).render(23), plain);

		const lines = new Markdown("[label\nnext](https://x.io)", 2, 0, defaultMarkdownTheme).render(20);
		assert.strictEqual(lines.length, 2);
		for (const [row, label] of ["label", "next"].entries()) {
			const rowLine = lines[row] ?? "";
			for (let col = 0; col < 20; col++) {
				const target = col >= 2 && col < 2 + label.length ? "https://x.io" : undefined;
				assert.strictEqual(getOsc8LinkAtColumn(rowLine, col), target, `row ${row}, col ${col}`);
			}
		}
	});

	await it("links literal local file URIs and ignores remote, qualified, or non-file URIs", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		for (const uri of ["file:///tmp/a%20b.png", "file://localhost/tmp/a%20b.png"]) {
			for (const source of [uri, `\`${uri}\``, `<${uri}>`, `[${uri}](${uri})`]) {
				const [line = ""] = new Markdown(source, 0, 0, defaultMarkdownTheme).render(80);
				assert.strictEqual(stripAnsi(line).trim(), `\x1b]8;;file:///tmp/a%20b.png\x1b\\${uri}\x1b]8;;\x1b\\`);
			}
		}

		for (const uri of [
			"file://server/tmp/report.html",
			"file:///tmp/report.html?",
			"file:///tmp/report.html?download=1",
			"file://localhost/tmp/report.html#section",
			"ssh://host/a/b",
			"s3://bucket/key",
		]) {
			for (const source of [uri, `\`${uri}\``, `<${uri}>`, `\`\`\`\n${uri}\n\`\`\``]) {
				const lines = new Markdown(source, 0, 0, defaultMarkdownTheme).render(80);
				assert.ok(!lines.join("").includes("\x1b]8;"), source);
			}
		}
	});

	const splitColors = (code: string): string[] =>
		code.split("\n").map((line) => `\x1b[31m${line.replaceAll("/", "/\x1b[0m\x1b[34m")}\x1b[39m`);

	for (const highlightCode of [undefined, splitColors]) {
		const theme: MarkdownTheme = { ...defaultMarkdownTheme, highlightCode, codeBlockIndent: "" };
		const kind = highlightCode ? "highlighted" : "plain";

		await it(`links existing paths and URLs in ${kind} code without changing styling or linking delimiters`, () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			const dir = mkdtempSync(join(tmpdir(), "pi-md-code-"));
			const homeDir = mkdtempSync(join(homedir(), ".pi-md-code-"));
			try {
				const png = join(dir, "image.png");
				const html = join(dir, "report.html");
				const subdir = `${join(dir, "logs")}/`;
				const homeApp = join(homeDir, "app.ts");
				writeFileSync(png, "");
				writeFileSync(html, "");
				mkdirSync(subdir);
				writeFileSync(homeApp, "");
				const tildePath = `~/${basename(homeDir)}/app.ts:12:3`;
				const paths: ReadonlyArray<readonly [string, string]> = [
					[png, pathToFileURL(png).href],
					[html, pathToFileURL(html).href],
					[subdir, pathToFileURL(subdir).href],
					[tildePath, pathToFileURL(homeApp).href],
					["https://x.io/a?x=2", "https://x.io/a?x=2"],
					["file:///tmp/file.png", "file:///tmp/file.png"],
					["file://localhost/tmp/b", "file:///tmp/b"],
				];
				const code = paths.map(([path]) => `open \`${path}\` and "${path}"`).join("\n");
				const lines = new Markdown(`\`\`\`js\n${code}\n\`\`\``, 0, 0, theme).render(200).slice(1, -1);
				const styled = highlightCode ? highlightCode(code) : code.split("\n").map((line) => theme.codeBlock(line));
				assert.deepStrictEqual(
					lines.map((line) => line.trimEnd().replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "")),
					styled,
				);
				for (const [index, [path, url]] of paths.entries()) {
					const linked = `\x1b]8;;${url}\x1b\\${path}\x1b]8;;\x1b\\`;
					assert.strictEqual(stripAnsi(lines[index] ?? "").trimEnd(), `open \`${linked}\` and "${linked}"`);
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
				rmSync(homeDir, { recursive: true, force: true });
			}
		});

		await it(`links every wrapped row in ${kind} code to the full path and copies the original source`, () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			const dir = mkdtempSync(join(tmpdir(), "pi-md-wrap-"));
			try {
				const nested = join(dir, "long-directory-name");
				mkdirSync(nested);
				const path = join(nested, "report-for-today.html");
				writeFileSync(path, "");
				const source = `\`\`\`sh\n${path}\nopen\t~/notes/a.md\n\`\`\``;
				const markdown = new Markdown(source, 1, 0, theme);
				const lines = renderForSelectionReader(() => markdown.render(18));
				const expectedRows = Math.ceil(path.length / 16);
				const rows = lines.slice(1, 1 + expectedRows);
				assert.strictEqual(rows.map((line) => stripTerminalSequences(line).trim()).join(""), path);
				for (const row of rows) {
					assert.strictEqual(getOsc8LinkAtColumn(row, 1), pathToFileURL(path).href);
					assert.strictEqual(getOsc8LinkAtColumn(row, 17), undefined);
				}
				const selection = lines.map((_, row) => ({ row, start: 0, end: 18 }));
				assert.strictEqual(copySelectionSource(lines, selection.slice(1, 1 + expectedRows)), path);
				assert.strictEqual(copySelectionSource(lines, selection), source);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	await it("keeps existing code links intact, memoizes path existence across append-only streams, and skips non-paths in code", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const dir = mkdtempSync(join(tmpdir(), "pi-md-code-misc-"));
		try {
			const three = join(dir, "three.ts");
			writeFileSync(three, "");
			const open = "\x1b]8;id=code;https://x.io\x07";
			const close = "\x1b]8;;\x07";
			const styled = `${open}/tmp/one${close} /tmp/${open}two${close}.ts ${three}`;
			const theme: MarkdownTheme = { ...defaultMarkdownTheme, highlightCode: () => [styled] };
			const line = new Markdown(`\`\`\`ts\n/tmp/one /tmp/two.ts ${three}\n\`\`\``, 0, 0, theme).render(160)[1] ?? "";
			const expected = styled.replace(three, `\x1b]8;;${pathToFileURL(three).href}\x1b\\${three}\x1b]8;;\x1b\\`);
			assert.strictEqual(line.trim(), expected);

			const file = join(dir, "later.png");
			const streaming = new Markdown(`\`\`\`sh\n${file}`, 0, 0, defaultMarkdownTheme);
			assert.ok(!streaming.render(120).join("").includes("\x1b]8;"));
			writeFileSync(file, "");
			streaming.setText(`\`\`\`sh\n${file}\nmore\n\`\`\``);
			assert.ok(!streaming.render(120).join("").includes("\x1b]8;"));
			streaming.invalidate();
			assert.strictEqual(getOsc8LinkAtColumn(streaming.render(120)[1] ?? "", 2), pathToFileURL(file).href);
			rmSync(file);
			streaming.setText(`\`\`\`sh\n${file}\n\`\`\``);
			assert.ok(!streaming.render(120).join("").includes("\x1b]8;"));

			const ignoredCode = [
				'fetch("/api/v1/users")',
				"app.get('/api/v1/users', handler)",
				'import x from "/src/lib/util"',
				'<a href="/docs/getting-started">',
				"GET /api/v1/users HTTP/1.1",
				"const re = /^\\/api\\/v1\\/users$/;",
				"if (/foo\\/bar/.test(x)) {}",
				'str.replace(/\\/+$/, "")',
				"const g = /\\w+\\/\\w+/g;",
				"/model src/foo.ts",
				"const pattern = /foo/;",
				"/foo/.test(x);",
				`https://x.io/${"a".repeat(20_000)}`,
			].join("\n");
			assert.ok(
				!new Markdown(`\`\`\`js\n${ignoredCode}\n\`\`\``, 0, 0, defaultMarkdownTheme)
					.render(120)
					.join("")
					.includes("\x1b]8;"),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	await it("handles CJK punctuation boundaries for bare URLs, explicit links, and oversized bare URLs", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: true });
		for (const punctuation of "。，；：！？、“”‘’（）【】《》「」『』…—·・〈〉［］｛｝．｡｢｣､･") {
			for (const url of ["https://example.com", "https://example.com/中文?q=搜索#片段", "www.example.com"]) {
				const source = `${url}${punctuation}后面的中文`;
				const output = new Markdown(source, 0, 0, defaultMarkdownTheme).render(160).join("");
				const href = url.startsWith("www.") ? `http://${url}` : url;
				assert.ok(output.includes(`\x1b]8;;${href}\x1b\\`), source);
				assert.ok(stripAnsi(output).includes(`\x1b]8;;\x1b\\${punctuation}后面的中文`), source);
				assert.strictEqual(stripOsc8AndAnsi(output).trimEnd(), source);
			}
		}

		for (const url of [
			"https://example.com紧接着中文",
			"https://example.com/中文?q=搜索#片段",
			"https://example.com/テストー한글",
		]) {
			const output = new Markdown(url, 0, 0, defaultMarkdownTheme).render(160).join("");
			assert.ok(output.includes(`\x1b]8;;${url}\x1b\\`));
		}

		const cjkUrl = "https://example.com/中文，路径·テスト・한글…—。";
		for (const source of [`[文档](${cjkUrl})`, `<${cjkUrl}>`]) {
			assert.ok(
				new Markdown(source, 0, 0, defaultMarkdownTheme).render(160).join("").includes(`\x1b]8;;${cjkUrl}\x1b\\`),
			);
		}

		const punctOut = new Markdown("https://example.com.，后面的中文", 0, 0, defaultMarkdownTheme)
			.render(160)
			.join("");
		assert.ok(punctOut.includes("\x1b]8;;https://example.com\x1b\\"));
		assert.ok(stripAnsi(punctOut).includes("\x1b]8;;\x1b\\.，后面的中文"));

		const longUrl = `https://example.com/path,data:${"x".repeat(20_000)}`;
		const longOut = new Markdown(longUrl, 0, 0, defaultMarkdownTheme).render(80).join("");
		assert.ok(!longOut.includes("\x1b]8;"));
		assert.ok(longOut.length < 3 * longUrl.length);
		assert.strictEqual(stripAnsi(longOut).replace(/\s/g, ""), longUrl);
	});

	await it("formats links, emails, bare URLs, resolveLink, and showLinkUrls with and without OSC 8", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
		const emailPlain = stripAnsi(
			new Markdown("Contact user@example.com for help", 0, 0, defaultMarkdownTheme).render(80).join(" "),
		);
		assert.ok(emailPlain.includes("user@example.com") && !emailPlain.includes("mailto:"));

		const barePlain = stripAnsi(
			new Markdown("Visit https://example.com for more", 0, 0, defaultMarkdownTheme).render(80).join(" "),
		);
		assert.strictEqual((barePlain.match(/https:\/\/example\.com/g) ?? []).length, 1);

		const mdLinkPlain = stripAnsi(
			new Markdown("[click here](https://example.com)", 0, 0, defaultMarkdownTheme).render(80).join(" "),
		);
		assert.ok(mdLinkPlain.includes("click here") && mdLinkPlain.includes("(https://example.com)"));

		const mailtoPlain = stripAnsi(
			new Markdown("[Email me](mailto:test@example.com)", 0, 0, defaultMarkdownTheme).render(80).join(" "),
		);
		assert.ok(mailtoPlain.includes("Email me") && mailtoPlain.includes("(mailto:test@example.com)"));

		setCapabilities({ images: null, trueColor: false, hyperlinks: true });
		const oscLink = new Markdown("[click here](https://example.com)", 0, 0, defaultMarkdownTheme).render(80).join("");
		assert.ok(oscLink.includes("\x1b]8;;https://example.com\x1b\\") && oscLink.includes("\x1b]8;;\x1b\\"));
		assert.ok(
			stripOsc8AndAnsi(oscLink).includes("click here") &&
				!stripOsc8AndAnsi(oscLink).includes("(https://example.com)"),
		);

		const oscMailto = new Markdown("[Email me](mailto:test@example.com)", 0, 0, defaultMarkdownTheme)
			.render(80)
			.join("");
		assert.ok(oscMailto.includes("\x1b]8;;mailto:test@example.com\x1b\\") && oscMailto.includes("\x1b]8;;\x1b\\"));

		const oscBare = new Markdown("Visit https://example.com for more", 0, 0, defaultMarkdownTheme)
			.render(80)
			.join("");
		assert.ok(
			oscBare.includes("\x1b]8;;https://example.com\x1b\\") &&
				!stripOsc8AndAnsi(oscBare).includes("(https://example.com)"),
		);

		const unopenable = new Markdown("[notes](_trash/notes.md) and [\u2026](\u2026)", 0, 0, {
			...defaultMarkdownTheme,
			link: (text) => `<${text}>`,
		})
			.render(80)
			.join("");
		assert.ok(!unopenable.includes("\x1b]8;;") && !unopenable.includes("<"));
		assert.strictEqual(stripAnsi(unopenable).trimEnd(), "notes (_trash/notes.md) and \u2026");

		const resolved = new Markdown("[notes](notes.md)", 0, 0, {
			...defaultMarkdownTheme,
			resolveLink: (href) => `file:///repo/${href}`,
		})
			.render(80)
			.join("");
		assert.ok(resolved.includes("\x1b]8;;file:///repo/notes.md\x1b\\"));
		assert.strictEqual(stripOsc8AndAnsi(resolved).trimEnd(), "notes");

		const showUrls = new Markdown("[Pi](https://pi.dev/) https://example.com", 0, 0, {
			...defaultMarkdownTheme,
			showLinkUrls: true,
		})
			.render(80)
			.join("");
		assert.ok(showUrls.includes("\x1b]8;;https://pi.dev/\x1b\\"));
		assert.strictEqual(stripOsc8AndAnsi(showUrls).trimEnd(), "Pi (https://pi.dev/) https://example.com");

		setCapabilities({ images: null, trueColor: false, hyperlinks: true, inlineUrls: true });
		const inlineResolved = new Markdown("[notes](notes.md)", 0, 0, {
			...defaultMarkdownTheme,
			resolveLink: (href) => `file:///repo/${href}`,
			showLinkUrls: false,
		});
		const lines = renderForSelectionReader(() => inlineResolved.render(80));
		const line0 = lines[0] ?? "";
		assert.strictEqual(getOsc8LinkAtColumn(line0, 1), "file:///repo/notes.md");
		assert.strictEqual(getOsc8LinkAtColumn(line0, 8), "file:///repo/notes.md");
		assert.strictEqual(copySelectionSource(lines, [{ row: 0, start: 7, end: 15 }]), "notes.md");
	});

	await it("links wrapped local paths, inline-code paths with spaces/punctuation, and CJK prose/code boundaries", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: true });
		const longPath = "/Users/me/Projects/jobs-new/careeros/briefs/career-trajectory-workos-vs-cursor-sa-2026-10.html";
		const wrappedLines = new Markdown(`\`${longPath}\``, 0, 0, defaultMarkdownTheme).render(30);
		assert.ok(wrappedLines.length > 2);
		for (const line of wrappedLines) {
			assert.ok(line.includes(`\x1b]8;;file://${longPath}\x1b\\`));
		}
		assert.strictEqual(wrappedLines.map((line) => stripOsc8AndAnsi(line).trimEnd()).join(""), longPath);

		const prosePath = new Markdown("Run /model, then edit ~/notes/todo.md:12.", 0, 0, defaultMarkdownTheme)
			.render(80)
			.join("");
		const todoUrl = pathToFileURL(join(homedir(), "notes/todo.md")).href;
		assert.ok(prosePath.includes(`\x1b]8;;${todoUrl}\x1b\\~/notes/todo.md:12`));
		assert.strictEqual(prosePath.match(/\x1b\]8;;file:/g)?.length, 1);

		const spacedPath = "~/Library/Application Support/pi/settings.json";
		const spacedUrl = pathToFileURL(join(homedir(), "Library/Application Support/pi/settings.json")).href;
		assert.ok(
			new Markdown(`\`${spacedPath}:14\``, 0, 0, defaultMarkdownTheme)
				.render(120)
				.join("")
				.includes(`\x1b]8;;${spacedUrl}\x1b\\`),
		);

		const routeGroupPath = "/app/(dashboard)/[id]/page.tsx";
		const routeGroupJoined = new Markdown(
			`\`${routeGroupPath}\` and \`/tmp/report(final)\``,
			0,
			0,
			defaultMarkdownTheme,
		)
			.render(120)
			.join("");
		assert.ok(routeGroupJoined.includes(`\x1b]8;;${pathToFileURL(routeGroupPath).href}\x1b\\`));
		assert.ok(routeGroupJoined.includes(`\x1b]8;;${pathToFileURL("/tmp/report(final)").href}\x1b\\`));

		const commandJoined = new Markdown("`/bin/echo hello`", 0, 0, defaultMarkdownTheme).render(120).join("");
		assert.ok(
			commandJoined.includes(`\x1b]8;;${pathToFileURL("/bin/echo").href}\x1b\\`) &&
				!commandJoined.includes("echo%20hello"),
		);

		const pathUrl = pathToFileURL("/Users/me/file.ts").href;
		const cjkPathUrl = pathToFileURL("/Users/me/中文/file.ts").href;
		for (const punctuation of "。，；：！？）」】…—") {
			const proseOut = new Markdown(`Edit /Users/me/file.ts${punctuation}后面`, 0, 0, defaultMarkdownTheme)
				.render(120)
				.join("");
			assert.ok(proseOut.includes(`\x1b]8;;${pathUrl}\x1b\\/Users/me/file.ts\x1b]8;;\x1b\\${punctuation}后面`));
			const codeUrlOut = new Markdown(`\`https://example.com${punctuation}后面\``, 0, 0, defaultMarkdownTheme)
				.render(120)
				.join("");
			assert.ok(
				stripAnsi(codeUrlOut).includes(
					`\x1b]8;;https://example.com\x1b\\https://example.com\x1b]8;;\x1b\\${punctuation}后面`,
				),
			);
			const codePathOut = new Markdown(`\`/Users/me/file.ts${punctuation}后面\``, 0, 0, defaultMarkdownTheme)
				.render(120)
				.join("");
			assert.ok(
				stripAnsi(codePathOut).includes(
					`\x1b]8;;${pathUrl}\x1b\\/Users/me/file.ts\x1b]8;;\x1b\\${punctuation}后面`,
				),
			);
		}

		assert.ok(
			new Markdown("路径：/Users/me/中文/file.ts。后面", 0, 0, defaultMarkdownTheme)
				.render(120)
				.join("")
				.includes(`路径：\x1b]8;;${cjkPathUrl}\x1b\\/Users/me/中文/file.ts\x1b]8;;\x1b\\。后面`),
		);
		assert.ok(
			stripAnsi(
				new Markdown("`https://example.com.，后面`", 0, 0, defaultMarkdownTheme).render(120).join(""),
			).includes("\x1b]8;;https://example.com\x1b\\https://example.com\x1b]8;;\x1b\\.，后面"),
		);
		const fullCjkUrl = "https://example.com/中文?q=搜索#片段";
		assert.ok(
			new Markdown(`\`${fullCjkUrl}\``, 0, 0, defaultMarkdownTheme)
				.render(120)
				.join("")
				.includes(`\x1b]8;;${fullCjkUrl}\x1b\\`),
		);
		assert.ok(
			new Markdown("`/Users/me/中文/file.ts`", 0, 0, defaultMarkdownTheme)
				.render(120)
				.join("")
				.includes(`\x1b]8;;${cjkPathUrl}\x1b\\`),
		);
	});

	await it("invokes theme.code once per codespan when hyperlinking paths and URLs", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: true });
		const pathUrl = pathToFileURL("/Users/me/file.ts").href;

		let delimiterCalls = 0;
		const delimiterTheme: MarkdownTheme = {
			...defaultMarkdownTheme,
			code: (text) => {
				delimiterCalls++;
				return `\`${text}\``;
			},
		};

		const cases: ReadonlyArray<readonly [string, string]> = [
			["`edit /Users/me/file.ts now`", `\`edit \x1b]8;;${pathUrl}\x1b\\/Users/me/file.ts\x1b]8;;\x1b\\ now\``],
			["`/Users/me/file.ts`", `\`\x1b]8;;${pathUrl}\x1b\\/Users/me/file.ts\x1b]8;;\x1b\\\``],
			["`https://example.com。后面`", "`\x1b]8;;https://example.com\x1b\\https://example.com\x1b]8;;\x1b\\。后面`"],
		];
		for (const [source, expected] of cases) {
			delimiterCalls = 0;
			assert.strictEqual(new Markdown(source, 0, 0, delimiterTheme).render(120).join("").trimEnd(), expected);
			assert.strictEqual(delimiterCalls, 1);
		}

		let ansiCalls = 0;
		const ansiTheme: MarkdownTheme = {
			...defaultMarkdownTheme,
			code: (text) => {
				ansiCalls++;
				return chalk.yellow(text);
			},
		};
		const ansiLines = new Markdown("`edit /Users/me/file.ts now`", 0, 0, ansiTheme).render(16);
		assert.strictEqual(ansiCalls, 1);
		assert.ok(ansiLines.join("").includes(`\x1b]8;;${pathUrl}\x1b\\`));
		assert.ok(ansiLines.every((line) => line.includes("\x1b[33m")));
	});
});
