#!/usr/bin/env node

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { installConsumer, packageConsumerDirectoryName, smokeTestNpmConsumer } from "./local-package-install.mjs";
import { produceArtifactSet, readArtifactSet } from "./package-artifacts.mjs";
import { codingAgentName, smokeTestCodingAgent } from "./coding-agent-smoke.mjs";

if (isMainThread) {
	const root = mkdtempSync(join(tmpdir(), "pi-package-install-"));
	try {
		const { manifestPath, packages } = produceArtifactSet({ build: false, outDir: join(root, "artifacts"), repoRoot: process.cwd() });
		// Keep the synchronous release smoke checks intact. Join every worker before deleting their shared artifacts.
		const concurrency = Math.min(4, packages.length);
		const results = await Promise.allSettled(Array.from({ length: concurrency }, async (_, index) => {
			const names = packages.filter((_, i) => i % concurrency === index).map((pkg) => pkg.name);
			const worker = new Worker(new URL(import.meta.url), { workerData: { root, manifestPath, names } });
			const code = await new Promise((resolve, reject) => {
				/** @type {Error | undefined} */
				let failure;
				worker.once("error", (error) => { failure = error; });
				worker.once("exit", (code) => {
					if (failure !== undefined) reject(failure);
					else resolve(code);
				});
			});
			if (code !== 0) throw new Error(`Package checks for ${names.join(", ")} exited with ${code}`);
		}));
		for (const result of results) {
			if (result.status === "rejected") throw result.reason;
		}
		console.log(`Verified ${packages.length} isolated package consumers.`);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
} else {
	const { root, manifestPath, names } = workerData;
	const artifactSet = readArtifactSet(manifestPath);
	for (const packageName of names) {
		const directory = join(root, "consumers", packageConsumerDirectoryName(packageName));
		installConsumer({ artifactSet, directory, packageNames: [packageName] });
		smokeTestNpmConsumer({ artifactSet, directory, packageName });
		if (packageName === codingAgentName) smokeTestCodingAgent(directory);
	}
}
