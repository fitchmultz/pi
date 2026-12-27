// Fails when code compares a model's `type` with "chat" directly: chat models may omit `type`, so such a comparison
// misses them. Use isModelType(model, "chat") or getModelType(model). Checks the files the root biome lints
// (biome.json's includes) and Pi Roam's sources. Parse only files containing a "chat" literal so a multiline comparison
// or a call on the right is caught without running a syntax plugin over the whole repository.
// Usage: node scripts/check-model-type-comparison.mjs
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { matchesGlob, resolve } from "node:path";
import { isBinaryExpression, isEqualityOperator, isPropertyAccessExpression, isStringLiteral } from "typescript/ast/is";
import { API } from "typescript/sync";
import { termuxCompiler } from "./termux-compiler.ts";

const FILES = [
	"scripts/model-catalog-protocol.ts",
	"scripts/model-catalog-protocol.test.ts",
	"packages/*/src/**/*.ts",
	"packages/*/test/**/*.ts",
	"packages/ai/catalog/**/*.ts",
	"packages/coding-agent/examples/**/*.ts",
	"packages/agent/examples/**/*.ts",
	"apps/roam/**/*.ts",
	"apps/roam/**/*.tsx",
];
const SKIPPED = /(^|\/)(node_modules\/|test-sessions\.ts$|models\.generated\.ts$|[^/]*\.models\.ts$)/;

const MESSAGE =
	"Chat models may omit type. Use isModelType(model, 'chat') or getModelType(model) instead of comparing type to 'chat'.";

function comparesChat(property, literal) {
	return isPropertyAccessExpression(property) && property.name.text === "type" && isStringLiteral(literal) && literal.text === "chat";
}

// A tracked file may have been deleted locally. Require a live match for every configured path.
if (!FILES.length) throw new Error("No model comparison paths configured");
const pathspecs = FILES.map((glob) => `:(glob)${glob}`);
const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...pathspecs], {
	encoding: "utf8",
})
	.split("\0")
	.filter((file) => file !== "" && !SKIPPED.test(file) && existsSync(file));
for (const glob of FILES) {
	if (!files.some((file) => matchesGlob(file, glob))) throw new Error(`No model comparison files matched ${glob}`);
}

const found = [];
const api = new API({ cwd: process.cwd(), tsserverPath: termuxCompiler });
try {
	for (const file of files) {
		const text = readFileSync(file, "utf8");
		if (!/["']chat["']/.test(text)) continue;
		const lease = api.createSourceFile(resolve(file), text);
		const { sourceFile } = lease;
		function visit(node) {
			if (
				isBinaryExpression(node) && isEqualityOperator(node.operatorToken.kind) &&
				(comparesChat(node.left, node.right) || comparesChat(node.right, node.left))
			) {
				const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
				found.push(`${file}:${line + 1}: ${node.getText(sourceFile)}`);
			}
			node.forEachChild(visit);
		}
		visit(sourceFile);
		lease.dispose();
	}
} finally {
	api.close();
}

if (found.length > 0) {
	console.error(`${MESSAGE}\n${found.join("\n")}`);
	process.exit(1);
}
