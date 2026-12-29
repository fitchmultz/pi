// The session's code mode (target §6): Durable's `codemode` extension, its scripts run by pi-codemode's worker sandbox.
// Each script gets a worker thread with a QuickJS VM of its own, so a computing script never blocks the session
// worker's thread and Stop ends it at once. The sandbox is made at the first script and never closed: its only threads
// are its scripts', each ending with its script, and Durable's close joins every invocation.

import { PluginError } from "@earendil-works/pi-roam/v1";
import type { ModelId, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import {
	CodemodeSandbox,
	type CodemodeSandboxBase,
	createCodemodeExtension,
	type Extension,
	type WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import type { TypedModelAccess } from "@earendil-works/pi-roam/v1/worker/providers";

/**
 * The heap cap of each script's VM: past it the script fails with `InternalError: out of memory`, the worker stays.
 * Fixed: it is part of the VM's fingerprint, which Durable records when a script starts, so a changed cap makes every
 * script a restart interrupted end with "the sandbox changed" instead of resuming. Match Fitch Pi's 256 MiB.
 */
export const CODEMODE_HEAP_BYTES = 256 * 1024 * 1024;

/**
 * Pi Roam's sandbox: a worker thread per script, started from where `codemode` says (`WorkerRuntime.codemode`), each VM
 * within `CODEMODE_HEAP_BYTES`.
 */
export function workerSandbox({ worker }: WorkerRuntime["codemode"]): CodemodeSandbox {
	return new CodemodeSandbox({
		memoryLimitBytes: CODEMODE_HEAP_BYTES,
		...(worker === undefined ? {} : { workerUrl: worker }),
	});
}

/**
 * The harness's code mode: Durable's extension, with a lazy sandbox and the place's current model and output settings.
 */
export function sessionCodemode(
	make: () => CodemodeSandboxBase,
	maxOutputTokens: () => number | undefined,
	models: () => boolean = () => true,
	typed?: () => TypedModelAccess | undefined,
): Extension {
	let sandbox: CodemodeSandboxBase | undefined;
	// Durable reads `sandbox` and `maxOutputTokens` at each script: a session that never runs one makes nothing and loads
	// no wasm, and a budget changed applies from the next script.
	return createCodemodeExtension({
		models,
		modelCatalog: () => {
			const access = typed?.();
			if (access === undefined) return undefined;
			return {
				list: async (type, provider, context) =>
					(await access.list(type, undefined, context)).flatMap((row) =>
						provider !== undefined && row.provider !== provider
							? []
							: row.models.map(({ model, ...fields }) => ({ ...fields, provider: row.provider, id: model })),
					),
				model: async (type, provider, id, context) => {
					try {
						return await access.model(provider as ProviderId, id as ModelId, type, context);
					} catch (error) {
						if (error instanceof PluginError && error.code === "pi.providers.not-offered") return undefined;
						throw error;
					}
				},
			};
		},
		get sandbox() {
			sandbox ??= make();
			return sandbox;
		},
		get maxOutputTokens() {
			return maxOutputTokens();
		},
	});
}
