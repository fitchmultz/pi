// The synced upstream release owns existing files. Never infer ownership from the depth of a CI checkout.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fromMarkdown } from "mdast-util-from-markdown";
import { getLeadingCommentRanges, isToken, SyntaxKind } from "typescript/ast";
import { API } from "typescript/sync";
import { visit as visitMarkdown } from "unist-util-visit";
import { getForkSources } from "./fork-sources.mjs";
import { termuxCompiler } from "./termux-compiler.ts";

/** @import { Strong } from "mdast" */
/** @import { Node } from "typescript/ast" */
const suppression = /\b(?:biome-ignore|eslint-disable|oxlint-disable)\b|@ts-(?:ignore|nocheck|expect-error)\b/gi;
const qualityException = /^\/\/\s*oxlint-disable-next-line\s+(.+?)\s+--\s+(QX-\d{3}):\s+\S/;
const ruleName = /^(?:@?[a-z0-9-]+\/)*[a-z0-9][a-z0-9-]*$/;

/** @typedef {{ kind: "source" } | { kind: "config"; files: ReadonlySet<string>; tokens: ReadonlySet<string> }} DocumentedException */
/** @typedef {{ files: Set<string>; tokens: Set<string> }} ExceptionReferences */

/** @param {Strong} node */
function readExceptionId(node) {
	const first = node.children[0];
	return node.position?.start.column === 1 && first?.type === "text"
		? /^QX-\d{3}(?=:)/.exec(first.value)?.[0]
		: undefined;
}

/**
 * @param {string} markdown
 * @returns {Map<string, DocumentedException>}
 */
export function readDocumentedExceptions(markdown) {
	/** @type {Map<string, ExceptionReferences>} */
	const sections = new Map();
	/** @type {ExceptionReferences | undefined} */
	let section;
	const nodeTypes = /** @type {const} */ (["heading", "strong", "link", "inlineCode"]);
	visitMarkdown(fromMarkdown(markdown), nodeTypes, (node, _index, parent) => {
		switch (node.type) {
			case "heading":
				if (parent?.type === "root") {
					section = undefined;
				}
				break;
			case "strong": {
				const id = parent?.type === "paragraph" ? readExceptionId(node) : undefined;
				if (id !== undefined) {
					section = { files: new Set(), tokens: new Set() };
					sections.set(id, section);
				}
				break;
			}
			case "link": {
				const [file = ""] = node.url.split("#", 1);
				if (file !== "") {
					section?.files.add(file);
				}
				break;
			}
			case "inlineCode":
				section?.tokens.add(node.value);
				break;
		}
	});

	/** @type {Map<string, DocumentedException>} */
	const records = new Map();
	for (const [id, { files, tokens }] of sections) {
		records.set(id, files.has(".oxlintrc.json") ? { kind: "config", files, tokens } : { kind: "source" });
	}
	return records;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isMapping(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {readonly unknown[]} */
function sequence(value) {
	return Array.isArray(value) ? value : [];
}

/**
 * @param {Extract<DocumentedException, {kind: "config"}>} record
 * @param {unknown} config
 */
function hasConfigException({ files, tokens }, config) {
	if (!isMapping(config)) {
		return false;
	}
	const rules = config["rules"];
	if (tokens.has("allowForKnownSafeCalls") && isMapping(rules)) {
		const [severity, options] = sequence(rules["typescript/no-floating-promises"]);
		if (
			(severity === "error" || severity === "warn") &&
			isMapping(options) &&
			sequence(options["allowForKnownSafeCalls"]).some((call) => {
				if (!isMapping(call) || call["from"] !== "file") {
					return false;
				}
				const { name, path } = call;
				return (
					typeof path === "string" &&
					files.has(path) &&
					(typeof name === "string"
						? tokens.has(name)
						: sequence(name).some((symbol) => typeof symbol === "string" && tokens.has(symbol)))
				);
			})
		) {
			return true;
		}
	}

	return sequence(config["overrides"]).some((override) => {
		if (
			!isMapping(override) ||
			!sequence(override["files"]).some((file) => typeof file === "string" && files.has(file))
		) {
			return false;
		}
		const overrideRules = override["rules"];
		return (
			isMapping(overrideRules) &&
			Object.entries(overrideRules).some(
				([rule, setting]) => tokens.has(rule) && (sequence(setting)[0] ?? setting) === "off",
			)
		);
	});
}

/**
 * @param {ReadonlyMap<string, DocumentedException>} documented
 * @param {ReadonlySet<string>} used
 * @param {unknown} config
 */
export function checkStaleExceptions(documented, used, config) {
	/** @type {string[]} */
	const failures = [];
	for (const [id, record] of documented) {
		if (record.kind === "source" && !used.has(id)) {
			failures.push(`FORK.md: stale ${id}: no matching inline suppression in a fork-added runtime test`);
		} else if (record.kind === "config" && !hasConfigException(record, config)) {
			failures.push(`FORK.md: stale ${id}: no matching exception in .oxlintrc.json`);
		}
	}
	return failures;
}

/**
 * @param {Node} node
 * @returns {Node | undefined}
 */
function findAny(node) {
	return node.kind === SyntaxKind.AnyKeyword ? node : node.forEachChild(findAny);
}

/**
 * @param {readonly { file: string; text: string }[]} entries
 * @param {ReadonlyMap<string, DocumentedException>} documented
 */
export function checkSourceEntries(entries, documented) {
	/** @type {string[]} */
	const failures = [];
	/** @type {Set<string>} */
	const used = new Set();
	const api = new API({ cwd: process.cwd(), tsserverPath: termuxCompiler });
	try {
		for (const { file, text } of entries) {
			const checkTypes = /\bany\b/.test(text);
			const checkJsDoc = checkTypes && /\.[cm]?[jt]sx?$/.test(file);
			const checkComments = text.search(suppression) !== -1;
			const runtimeTest = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
			const typeTest = /\.(?:test|spec)-d\.(?:[cm]?ts|tsx)$/.test(file);
			if (!checkTypes && !checkComments) {
				continue;
			}
			const lease = api.createSourceFile(resolve(file), text);
			try {
				const { sourceFile } = lease;
				/**
				 * @param {number} position
				 * @param {string} message
				 */
				function report(position, message) {
					const { line } = sourceFile.getLineAndCharacterOfPosition(position);
					failures.push(`${file}:${line + 1}: ${message}`);
				}
				/**
				 * @param {number} from
				 * @param {number} position
				 * @param {number} start
				 */
				function allowedException(from, position, start) {
					const comment = getLeadingCommentRanges(text, from)?.find(
						({ pos, end }) => pos <= position && position < end,
					);
					if (!comment || start === text.length || text.slice(comment.end, start).trim() !== "") {
						return false;
					}
					const match = qualityException.exec(text.slice(comment.pos, comment.end));
					if (
						match?.[1] !== undefined &&
						match[2] !== undefined &&
						documented.get(match[2])?.kind === "source" &&
						match[1]
							.split(/\s*,\s*|\s+/)
							.every((rule) => ruleName.test(rule) && !rule.endsWith("no-explicit-any")) &&
						sourceFile.getLineAndCharacterOfPosition(comment.end).line + 1 ===
							sourceFile.getLineAndCharacterOfPosition(start).line
					) {
						used.add(match[2]);
						return true;
					}
					return false;
				}
				/**
				 * @param {number} from
				 * @param {number} to
				 */
				function checkTrivia(from, to) {
					for (const match of text.slice(from, to).matchAll(suppression)) {
						if (typeTest && match[0] === "@ts-expect-error") {
							continue;
						}
						const position = from + match.index;
						if (
							runtimeTest &&
							!typeTest &&
							match[0] === "oxlint-disable" &&
							allowedException(from, position, to)
						) {
							continue;
						}
						report(position, `inline suppression ${match[0]}`);
					}
				}
				/**
				 * Parse type tags even when a same-line block is not attached to a declaration.
				 * @param {string} trivia
				 * @param {number} from
				 */
				function checkTypeTags(trivia, from) {
					if (!trivia.includes("any")) {
						return;
					}
					for (const { pos, end } of getLeadingCommentRanges(trivia, 0) ?? []) {
						if (!trivia.startsWith("/**", pos)) {
							continue;
						}
						const block = api.createSourceFile(resolve(file), trivia.slice(pos, end));
						try {
							const tag = block.sourceFile.endOfFileToken.jsDoc?.[0];
							const keyword = tag && findAny(tag);
							if (keyword) {
								report(from + pos + keyword.getStart(block.sourceFile), "explicit any");
							}
						} finally {
							block.dispose();
						}
					}
				}
				/** @param {Node} node */
				function visit(node) {
					if (node.kind === SyntaxKind.JSDoc) {
						return;
					}
					if (!isToken(node)) {
						for (const child of node.getChildren(sourceFile)) {
							visit(child);
						}
						return;
					}
					const start = node.getStart(sourceFile);
					if (checkTypes && node.kind === SyntaxKind.AnyKeyword) {
						report(start, "explicit any");
					}
					// Only inspect trivia between parsed tokens. Templates, regexes and JSX text stay opaque.
					if (checkJsDoc) {
						checkTypeTags(text.slice(node.pos, start), node.pos);
					}
					if (checkComments) {
						checkTrivia(node.pos, start);
					}
				}
				visit(sourceFile);
			} finally {
				lease.dispose();
			}
		}
	} finally {
		api.close();
	}
	return { failures, used };
}

function main() {
	const files = getForkSources();
	const documented = readDocumentedExceptions(readFileSync("FORK.md", "utf8"));
	/** @type {unknown} */
	const config = JSON.parse(readFileSync(".oxlintrc.json", "utf8"));
	const entries = files.map((file) => ({ file, text: readFileSync(file, "utf8") }));
	const { failures, used } = checkSourceEntries(entries, documented);
	failures.push(...checkStaleExceptions(documented, used, config));
	if (failures.length !== 0) {
		console.error(failures.join("\n"));
		process.exitCode = 1;
	}
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main();
}
