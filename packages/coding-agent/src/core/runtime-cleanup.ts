/** Finish every cleanup before reporting failures, preserving a single failure unchanged. */
export async function settleRuntimeCleanup(...tasks: Promise<void>[]): Promise<void> {
	const failures: unknown[] = [];
	for (const result of await Promise.allSettled(tasks)) {
		if (result.status === "rejected") failures.push(result.reason);
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) throw new AggregateError(failures, "Multiple runtime cleanups failed");
}
