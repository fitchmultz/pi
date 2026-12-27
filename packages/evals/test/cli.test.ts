import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as docker from "../src/docker.ts";

vi.mock("../src/docker.ts");

const expectedObservations = ["without_docs", "with_docs", "with_docs", "without_docs"].map((variant, index) => ({
	evalSet: "Example workflow",
	caseId: "handles the case",
	variant,
	model: "fixture/model",
	runNumber: index < 2 ? 1 : 2,
	outcome: "errored",
}));
const originalArgv = process.argv;
const originalExitCode = process.exitCode;
let artifactDirectory: string | undefined;

beforeEach(() => {
	vi.resetModules();
	vi.resetAllMocks();
	process.argv = [
		process.execPath,
		"cli.ts",
		"evals/example.docs.eval.ts",
		"--provider",
		"fixture",
		"--model",
		"model",
		"--runs-per-variant",
		"2",
	];
	vi.spyOn(console, "log").mockImplementation(() => undefined);
	vi.mocked(docker.requireEvalAuthFile).mockReturnValue("unused-auth.json");
	vi.mocked(docker.buildImages).mockReturnValue({
		without_docs: { name: "without-docs", id: "control" },
		with_docs: { name: "with-docs", id: "treatment" },
	});
	vi.mocked(docker.createDockerContext).mockImplementation(
		(images, directory, authPath, provider, model, runsPerVariant) => {
			artifactDirectory = directory;
			return { images, artifactDirectory: directory, authPath, provider, model, runsPerVariant };
		},
	);
	vi.mocked(docker.discoverCases).mockImplementation((context, variant) => {
		const path = join(context.artifactDirectory, `${variant}-discovery.json`);
		writeFileSync(
			path,
			JSON.stringify([
				{
					name: "Example workflow > handles the case",
					file: "/repo/packages/evals/evals/example.docs.eval.ts",
				},
			]),
		);
		return path;
	});
});

afterEach(async () => {
	process.argv = originalArgv;
	process.exitCode = originalExitCode;
	vi.restoreAllMocks();
	if (artifactDirectory !== undefined) {
		await rm(artifactDirectory, { recursive: true, force: true });
	}
});

describe("documentation comparison persistence", () => {
	it("persists each completed failed arm before starting the next", async () => {
		const journalSnapshots: Array<string | undefined> = [];
		vi.mocked(docker.runTask).mockImplementation((context) => {
			const journalPath = join(context.artifactDirectory, "observations.jsonl");
			journalSnapshots.push(existsSync(journalPath) ? readFileSync(journalPath, "utf8") : undefined);
			return;
		});

		await vi.importActual("../src/cli.ts");

		expect(journalSnapshots).toEqual([
			undefined,
			`${JSON.stringify(expectedObservations[0])}\n`,
			expectedObservations
				.slice(0, 2)
				.map((record) => `${JSON.stringify(record)}\n`)
				.join(""),
			expectedObservations
				.slice(0, 3)
				.map((record) => `${JSON.stringify(record)}\n`)
				.join(""),
		]);
		expect(process.exitCode).toBe(1);
		if (artifactDirectory === undefined) {
			throw new Error("Expected artifactDirectory to be created");
		}
		const persisted = await readFile(join(artifactDirectory, "observations.jsonl"), "utf8");
		expect(persisted).toBe(expectedObservations.map((record) => `${JSON.stringify(record)}\n`).join(""));
		const report: unknown = JSON.parse(await readFile(join(artifactDirectory, "report.json"), "utf8"));
		const isReport =
			typeof report === "object" &&
			report !== null &&
			"blockedPairs" in report &&
			Array.isArray(report.blockedPairs) &&
			"operationalTotals" in report &&
			Array.isArray(report.operationalTotals);
		expect(isReport).toBe(true);
		if (
			typeof report !== "object" ||
			report === null ||
			!("blockedPairs" in report) ||
			!("operationalTotals" in report)
		) {
			throw new Error("Invalid report shape");
		}
		const blockedPairs: unknown[] = Array.isArray(report.blockedPairs) ? report.blockedPairs : [];
		const operationalTotals: unknown[] = Array.isArray(report.operationalTotals) ? report.operationalTotals : [];
		expect(blockedPairs).toHaveLength(2);
		expect(
			operationalTotals.map((entry) =>
				typeof entry === "object" && entry !== null && "runs" in entry ? entry.runs : undefined,
			),
		).toEqual([2, 2]);
	});

	it("leaves earlier completed arms readable when a later arm is interrupted", async () => {
		const interruption = new Error("task interrupted");
		vi.mocked(docker.runTask).mockImplementation(() => {
			if (vi.mocked(docker.runTask).mock.calls.length === 3) {
				throw interruption;
			}
			return;
		});

		await expect(vi.importActual("../src/cli.ts")).rejects.toBe(interruption);
		if (artifactDirectory === undefined) {
			throw new Error("Expected artifactDirectory to be created");
		}
		const persisted = await readFile(join(artifactDirectory, "observations.jsonl"), "utf8");
		expect(persisted).toBe(
			expectedObservations
				.slice(0, 2)
				.map((record) => `${JSON.stringify(record)}\n`)
				.join(""),
		);
		expect(existsSync(join(artifactDirectory, "report.json"))).toBe(false);
	});
});
