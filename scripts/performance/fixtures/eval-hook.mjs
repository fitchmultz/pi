import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env["PI_PERF_REPO"];
if (root === undefined) {
	throw new Error("Missing PI_PERF_REPO");
}
const dockerUrl = pathToFileURL(join(root, "packages/evals/src/docker.ts")).href;
registerHooks({
	resolve(specifier, context, nextResolve) {
		const result = nextResolve(specifier, context);
		return result.url === dockerUrl ? { ...result, url: import.meta.url } : result;
	},
});

export function requireEvalAuthFile() {
	return "unused-auth.json";
}
export function buildImages() {
	return { without_docs: { name: "control", id: "control" }, with_docs: { name: "treatment", id: "treatment" } };
}
/**
 * @typedef {Parameters<typeof import("#pi-performance-source/packages/evals/src/docker.ts").createDockerContext>} CreateDockerContextArgs
 * @param {CreateDockerContextArgs[0]} images
 * @param {CreateDockerContextArgs[1]} artifactDirectory
 * @param {CreateDockerContextArgs[2]} authPath
 * @param {CreateDockerContextArgs[3]} provider
 * @param {CreateDockerContextArgs[4]} model
 * @param {CreateDockerContextArgs[5]} runsPerVariant
 */
export function createDockerContext(images, artifactDirectory, authPath, provider, model, runsPerVariant) {
	const path = process.env["PI_PERFORMANCE_STATE"];
	if (path === undefined) {
		throw new Error("Missing PI_PERFORMANCE_STATE");
	}
	writeFileSync(path, artifactDirectory);
	return { images, artifactDirectory, authPath, provider, model, runsPerVariant };
}
/** @param {ReturnType<typeof createDockerContext>} context @param {string} variant */
export function discoverCases(context, variant) {
	const reportPath = join(context.artifactDirectory, `${variant}-discovery.json`);
	writeFileSync(
		reportPath,
		JSON.stringify([
			{ name: "Persistence > completes arm", file: "/repo/packages/evals/evals/persistence.docs.eval.ts" },
		]),
	);
	return reportPath;
}
export function runTask() {
	return;
}
