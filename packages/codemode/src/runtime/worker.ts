/**
 * Worker thread entry. Each script runs inside a fresh QuickJS VM
 * (a separate wasm instance), relays tool calls and output to the host, and
 * reports the result. Node standbys can prepare another VM after clean disposal.
 * The host terminates failed or interrupted workers without waiting on the VM.
 *
 * Importing this module starts the worker. Hosts that bundle their code (for
 * example a Bun compiled executable) add a file that imports
 * `@earendil-works/pi-codemode/worker` as a separate entrypoint and pass its URL
 * or embedded-module string specifier as `workerUrl`.
 */
import { parentPort, workerData } from "node:worker_threads";
import {
	isHostToWorkerMessage,
	isStandbyStartMessage,
	isStandbyWorkerData,
	type StandbyStartMessage,
	type StandbyWorkerData,
	type WorkerData,
	type WorkerReadyMessage,
	type WorkerToHostMessage,
} from "./protocol.ts";
import { prepareVm, startVm, type VmSession } from "./vm.ts";

function post(message: WorkerToHostMessage): void {
	parentPort?.postMessage(message);
}

/** Each checkout owns one listener and one VM. Never dispose from inside the QuickJS bridge. */
async function runStandby(data: StandbyWorkerData, generation: number): Promise<WorkerToHostMessage> {
	const start = Promise.withResolvers<StandbyStartMessage>();
	const done = Promise.withResolvers<WorkerToHostMessage>();
	let interrupt: Int32Array | undefined;
	let session: VmSession | undefined;
	let terminal: WorkerToHostMessage | undefined;
	function send(message: WorkerToHostMessage): void {
		if (message.type === "done" || message.type === "crash") terminal = message;
		else post(message);
	}
	function receive(message: unknown): void {
		if (isStandbyStartMessage(message)) start.resolve(message);
		else if (session && isHostToWorkerMessage(message) && (message.generation ?? 0) === generation) {
			session.deliver(message);
			if (terminal) done.resolve(terminal);
		}
	}
	parentPort?.on("message", receive);
	try {
		const vm = await prepareVm({
			wasm: data.wasm,
			memoryLimitBytes: data.memoryLimitBytes,
			shouldInterrupt: () => interrupt !== undefined && Atomics.load(interrupt, 0) !== 0,
		});
		parentPort?.postMessage({ type: "ready" } satisfies WorkerReadyMessage);
		const script = await start.promise;
		interrupt = new Int32Array(script.interrupt ?? data.interrupt);
		session = vm.start(script.data, send);
		return terminal ?? (await done.promise);
	} finally {
		parentPort?.off("message", receive);
		session?.dispose();
	}
}

async function standby(data: StandbyWorkerData): Promise<void> {
	for (let generation = 0; ; generation++) {
		const terminal = await runStandby(data, generation);
		// Only a disposed VM can report success. Begin preparing the next VM while the host decodes it.
		post(terminal);
		if (!data.reusable || terminal.type !== "done" || !terminal.ok) return;
	}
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
