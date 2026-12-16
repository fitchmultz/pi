/**
 * Worker thread entry. One worker runs one script inside a fresh QuickJS VM
 * (a separate wasm instance), relays tool calls and output to the host, and
 * reports the result. The host terminates the worker when the script settles,
 * times out, or is aborted; the worker exists so that a spinning script never
 * blocks the host thread.
 *
 * Importing this module starts the worker. Hosts that bundle their code (for
 * example a Bun compiled executable) add a file that imports
 * `@earendil-works/pi-codemode/worker` as a separate entrypoint and pass its URL
 * or embedded-module string specifier as `workerUrl`.
 */
import { parentPort, workerData } from "node:worker_threads";
import {
	type HostToWorkerMessage,
	isHostToWorkerMessage,
	isStandbyStartMessage,
	isStandbyWorkerData,
	type StandbyWorkerData,
	type VmStartData,
	type WorkerData,
	type WorkerReadyMessage,
	type WorkerToHostMessage,
} from "./protocol.ts";
import { prepareVm, startVm, type VmSession } from "./vm.ts";

function post(message: WorkerToHostMessage): void {
	parentPort?.postMessage(message);
}

async function standby(data: StandbyWorkerData): Promise<void> {
	const interrupt = new Int32Array(data.interrupt);
	const start = Promise.withResolvers<VmStartData>();
	const pending: HostToWorkerMessage[] = [];
	let session: VmSession | undefined;
	// Checkout can race preparation. A single start promise consumes exactly one script.
	parentPort?.on("message", (message: unknown) => {
		if (isStandbyStartMessage(message)) start.resolve(message.data);
		else if (isHostToWorkerMessage(message)) {
			if (session) session.deliver(message);
			else pending.push(message);
		}
	});
	// An abort during checkout must interrupt the run, not turn lockdown into a failed idle preparation.
	let started = false;
	const vm = await prepareVm({
		wasm: data.wasm,
		memoryLimitBytes: data.memoryLimitBytes,
		shouldInterrupt: () => started && Atomics.load(interrupt, 0) !== 0,
	});
	parentPort?.postMessage({ type: "ready" } satisfies WorkerReadyMessage);
	const script = await start.promise;
	started = true;
	session = vm.start(script, post);
	for (const message of pending) session.deliver(message);
	pending.length = 0;
}

async function main(data: WorkerData): Promise<void> {
	const interrupt = new Int32Array(data.interrupt);
	// The VM lives until the host terminates the worker, so the session is never disposed.
	const session = await startVm({
		data,
		wasm: data.wasm,
		post,
		shouldInterrupt: () => Atomics.load(interrupt, 0) !== 0,
	});
	parentPort?.on("message", (message: unknown) => {
		if (isHostToWorkerMessage(message)) session.deliver(message);
	});
}

if (parentPort) {
	const running = isStandbyWorkerData(workerData) ? standby(workerData) : main(workerData as WorkerData);
	running.catch((error: unknown) => {
		post({ type: "crash", message: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
		// A preparation failure can precede checkout: don't leave a failed worker waiting for a start.
		if (isStandbyWorkerData(workerData)) parentPort?.close();
	});
}
