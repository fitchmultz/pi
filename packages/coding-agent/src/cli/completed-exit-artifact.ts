import { createHash } from "node:crypto";
import { assertPrivateFilePath, atomicWriteFileSync } from "../utils/atomic-file.ts";
import { readJsonFileSync } from "../utils/streaming-file.ts";
import type { CompletedWorkingSession } from "./restart-protocol.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object";
}

function isCompletedArtifact(artifact: unknown, sessionId: string): boolean {
	if (!isRecord(artifact) || artifact.version !== 1) {
		return false;
	}
	return isRecord(artifact.header) && artifact.header.id === sessionId;
}

export function writeCompletedExitArtifact(
	completed: CompletedWorkingSession,
	exitPath: string,
	launchId: string,
): void {
	assertPrivateFilePath(completed.path);
	assertPrivateFilePath(exitPath);
	// Native finalization owns the full codec; the launcher checks its exact identity and bytes.
	const hash = createHash("sha256");
	const artifact = readJsonFileSync(completed.path, hash);
	if (hash.digest("hex") !== completed.digest || !isCompletedArtifact(artifact, completed.sessionId)) {
		throw new Error("Native completed-exit artifact mismatch");
	}
	atomicWriteFileSync(
		exitPath,
		`${JSON.stringify({ version: 1, ...completed, launcherPid: process.pid, launcher: launchId })}\n`,
	);
}
