// Detached jobs on one machine, bound to the connection its keeper owns.

import {
	attachJob,
	type Connection,
	cancelJob,
	getJob,
	type KeptJob,
	listJobs,
	readJobLog,
	removeJob,
	startJob,
	waitJob,
} from "@earendil-works/pi-roam/v1/server";
import type { KeptJobs } from "./contract.server.ts";

/** The kept jobs of the machine behind `connection`. */
export function keptJobs(connection: Connection): KeptJobs {
	return {
		start: (options) => startJob(connection, options),
		info: (scope, id) => getJob(connection, scope, id),
		attach: (options) => attachJob(connection, options),
		wait: (scope, id) => waitJob(connection, scope, id),
		log: (scope, id, options) => readJobLog(connection, scope, id, options),
		list: (scope) => listJobs(connection, scope),
		cancel: (scope, id) => cancelJob(connection, scope, id),
		remove: (scope, id) => removeJob(connection, scope, id),
	};
}

/** A local failure (for example a missing daemon binary) can carry the same code as a remote refusal. */
function isRemoteError(error: unknown, code: string): boolean {
	return error instanceof Error && error.name === "RemoteError" && "code" in error && error.code === code;
}

/**
 * For a plugin's `workspaceGone` or `SessionRemoved` hook: stop and forget only its matching jobs on a reached
 * machine. A plugin owns the scope and knows which tags belong to the removed workspace or session.
 */
export async function removeKeptJobs(
	jobs: KeptJobs | undefined,
	scope: string,
	owns: (job: KeptJob) => boolean,
): Promise<void> {
	if (jobs === undefined) {
		return;
	}
	// This device can defer capability negotiation until the first call.
	const listed = await jobs.list(scope).catch((error: unknown) => {
		if (isRemoteError(error, "not_supported")) {
			return [];
		}
		throw error;
	});
	const outcomes = await Promise.allSettled(
		listed.filter(owns).map(async ({ id, state }) => {
			if (state === "starting" || state === "running") {
				await jobs.cancel(scope, id);
			}
			await jobs.remove(scope, id);
		}),
	);
	const errors: unknown[] = [];
	for (const outcome of outcomes) {
		// The holder can expire or another cleanup can remove it after the listing.
		if (outcome.status === "rejected" && !isRemoteError(outcome.reason, "ENOENT")) {
			errors.push(outcome.reason);
		}
	}
	if (errors.length > 0) {
		throw new AggregateError(errors, "Failed to remove kept jobs");
	}
}
