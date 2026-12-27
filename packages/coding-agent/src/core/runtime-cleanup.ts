/** Finish every cleanup before reporting failures, preserving a single failure unchanged. */
export async function settleRuntimeCleanup(...tasks: Promise<void>[]): Promise<void> {
	const results = await Promise.allSettled(tasks);
	const failures = results.filter((result) => result.status === "rejected");
	if (failures.length === 1) {
		// Propagate the original rejection, including non-Error reasons.
		const reason: unknown = failures[0].reason;
		return Promise.reject(reason);
	}
	if (failures.length > 1) {
		throw new AggregateError(
			failures.map((failure): unknown => failure.reason),
			"Multiple runtime cleanups failed",
		);
	}
}
