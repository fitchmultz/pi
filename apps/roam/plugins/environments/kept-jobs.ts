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
	const matching = (await jobs.list(scope)).filter(owns);
	const outcomes = await Promise.allSettled(
		matching.map(async ({ id, state }) => {
			if (state === "starting" || state === "running") {
				await jobs.cancel(scope, id);
			}
			await jobs.remove(scope, id);
		}),
	);
	const errors: unknown[] = [];
	for (const outcome of outcomes) {
		if (outcome.status === "rejected") {
			errors.push(outcome.reason);
		}
	}
	if (errors.length > 0) {
		throw new AggregateError(errors, "Failed to remove kept jobs");
	}
}
