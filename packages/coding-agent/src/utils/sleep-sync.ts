const sleepState = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms: number): void {
	Atomics.wait(sleepState, 0, 0, ms);
}
