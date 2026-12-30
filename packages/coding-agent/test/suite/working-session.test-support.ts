import type { Harness } from "./harness.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function readReflect(target: object, key: PropertyKey, receiver: unknown): unknown {
	const value: unknown = Reflect.get(target, key, receiver);
	return value;
}

export interface HarnessPool {
	harnesses: Harness[];
	cleanup: () => void;
}

export function createHarnessPool(): HarnessPool {
	const harnesses: Harness[] = [];
	const cleanup = (): void => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	};
	return { harnesses, cleanup };
}
