// Fails when code compares a model's `type` with "chat" directly: chat models may omit `type`, so such a comparison
// misses them. Use isModelType(model, "chat") or getModelType(model). Checks the files the root biome lints
// (biome.json's includes) and p4's sources. Parse only files containing a "chat" literal so a multiline comparison
// or a call on the right is caught without running a syntax plugin over the whole repository.
// Usage: node scripts/check-model-type-comparison.mjs
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isBinaryExpression, isEqualityOperator, isPropertyAccessExpression, isStringLiteral } from "typescript/ast/is";
import { API } from "typescript/sync";

const FILES = [
	"scripts/model-catalog-protocol.ts",
	"scripts/model-catalog-protocol.test.ts",
	"packages/*/src/**/*.ts",
	"packages/*/test/**/*.ts",
	"packages/ai/catalog/**/*.ts",
	"packages/coding-agent/examples/**/*.ts",
	"packages/agent/examples/**/*.ts",
	"apps/p4/**/*.ts",
	"apps/p4/**/*.tsx",
];
const SKIPPED = /(^|\/)(node_modules\/|test-sessions\.ts$|models\.generated\.ts$|[^/]*\.models\.ts$)/;

const MESSAGE =
	"Chat models may omit type. Use isModelType(model, 'chat') or getModelType(model) instead of comparing type to 'chat'.";

function comparesChat(property, literal) {
	return isPropertyAccessExpression(property) && property.name.text === "type" && isStringLiteral(literal) && literal.text === "chat";
}

// Tracked and untracked files, .gitignore respected, as biome-check.mjs lists them; a deleted tracked file left out.
const pathspecs = FILES.map((glob) => `:(glob)${glob}`);
const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...pathspecs], {
	encoding: "utf8",
})
	.split("\0")
	.filter((file) => file !== "" && !SKIPPED.test(file) && existsSync(file));

const found = [];
const api = new API({
	cwd: process.cwd(),
	tsserverPath: process.platform === "android"
		? realpathSync(fileURLToPath(new URL("../node_modules/.bin/tsc", import.meta.url))) : undefined,
});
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
