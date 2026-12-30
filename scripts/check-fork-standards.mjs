// The synced upstream release owns existing files. Never infer ownership from the depth of a CI checkout.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getLeadingCommentRanges, isToken, SyntaxKind } from "typescript/ast";
import { API } from "typescript/sync";
import { getForkSources } from "./fork-sources.mjs";
import { termuxCompiler } from "./termux-compiler.ts";

/** @import { Node } from "typescript/ast" */
const suppression = /\b(?:biome-ignore|eslint-disable|oxlint-disable)\b|@ts-(?:ignore|nocheck|expect-error)\b/gi;
const qualityException = /^\/\/\s*oxlint-disable-next-line\s+(.+?)\s+--\s+(QX-\d{3}):\s+\S/;
const ruleName = /^(?:@?[a-z0-9-]+\/)*[a-z0-9][a-z0-9-]*$/;

/**
 * @param {string} markdown
 * @returns {Set<string>}
 */
export function readDocumentedExceptions(markdown) {
	/** @type {Set<string>} */
	const ids = new Set();
	for (const match of markdown.matchAll(/^\*\*(QX-\d{3}):/gm)) {
		if (match[1] !== undefined) {
			ids.add(match[1]);
		}
	}
	return ids;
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
 * @param {ReadonlySet<string>} documented
 * @returns {string[]}
 */
export function checkSourceEntries(entries, documented) {
	/** @type {string[]} */
	const failures = [];
	const api = new API({ cwd: process.cwd(), tsserverPath: termuxCompiler });
	try {
		for (const { file, text } of entries) {
			const checkTypes = /\bany\b/.test(text);
			const checkJsDoc = checkTypes && /\.[cm]?[jt]sx?$/.test(file);
			const checkComments = text.search(suppression) !== -1;
			const runtimeTest = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
			const typeTest = /\.(?:test|spec)-d\.[cm]?ts$/.test(file);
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
					const comment = getLeadingCommentRanges(text, from)?.find(({ pos, end }) => pos <= position && position < end);
					if (!comment || start === text.length || text.slice(comment.end, start).trim() !== "") {
						return false;
					}
					const match = qualityException.exec(text.slice(comment.pos, comment.end));
					return (
						match?.[1] !== undefined &&
						match[2] !== undefined &&
						documented.has(match[2]) &&
						match[1].split(/\s*,\s*|\s+/).every((rule) => ruleName.test(rule) && !rule.endsWith("no-explicit-any")) &&
						sourceFile.getLineAndCharacterOfPosition(comment.end).line + 1 ===
							sourceFile.getLineAndCharacterOfPosition(start).line
					);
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
	return failures;
}

/**
 * @param {unknown} waivers
 * @param {string} [waiverPath]
 * @param {string} [today]
 * @returns {string[]}
 */
export function checkWaivers(
	waivers,
	waiverPath = "scripts/waivers.json",
	today = new Date().toISOString().slice(0, 10),
) {
	if (!Array.isArray(waivers)) {
		throw new Error(`${waiverPath}: expected an array of waivers`);
	}
	/** @type {Set<string>} */
	const waiverIds = new Set();
	/** @type {string[]} */
	const failures = [];
	/**
	 * @param {unknown} waiver
	 * @param {number} index
	 */
	function checkWaiver(waiver, index) {
		if (typeof waiver !== "object" || waiver === null || Array.isArray(waiver)) {
			throw new Error(`${waiverPath}: waiver ${index} must be an object`);
		}
		/** @param {string} key */
		const field = (key) => {
			/** @type {unknown} */
			const value = Reflect.get(waiver, key);
			if (typeof value !== "string" || value.trim() === "") {
				throw new Error(`${waiverPath}: waiver ${index} needs ${key}`);
			}
			return value;
		};
		const id = field("id");
		if (waiverIds.has(id)) {
			throw new Error(`${waiverPath}: duplicate waiver id ${id}`);
		}
		waiverIds.add(id);
		for (const key of ["rule", "scope", "reason", "compensatingCheck"]) {
			field(key);
		}
		const expiry = field("expiry");
		if (
			!/^\d{4}-\d\d-\d\d$/.test(expiry) ||
			!Number.isFinite(Date.parse(expiry)) ||
			new Date(expiry).toISOString().slice(0, 10) !== expiry
		) {
			throw new Error(`${waiverPath}: ${id} needs a valid YYYY-MM-DD expiry`);
		}
		if (expiry < today) {
			failures.push(`${waiverPath}: ${id} expired on ${expiry}`);
		}
	}
	waivers.forEach(checkWaiver);
	return failures;
}

function main() {
	const files = getForkSources();
	const documented = readDocumentedExceptions(readFileSync("FORK.md", "utf8"));
	const entries = files.map((file) => ({ file, text: readFileSync(file, "utf8") }));
	const failures = checkSourceEntries(entries, documented);
	const waiverPath = "scripts/waivers.json";
	if (existsSync(waiverPath)) {
		/** @type {unknown} */
		const waivers = JSON.parse(readFileSync(waiverPath, "utf8"));
		failures.push(...checkWaivers(waivers, waiverPath));
	}
	if (failures.length !== 0) {
		console.error(failures.join("\n"));
		process.exitCode = 1;
	}
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main();
}
