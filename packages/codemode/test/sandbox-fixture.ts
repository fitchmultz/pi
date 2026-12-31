import { onTestFinished } from "vitest";
import {
	CodemodeSandbox,
	type CodemodeSandboxBase,
	type CodemodeSandboxBaseOptions,
	type CodemodeTool,
	InlineCodemodeSandbox,
	loadQuickJSWasm,
	RemoteCodemodeSandbox,
	serveCodemodeRemote,
} from "../src/index.ts";

const INTERRUPT_BUDGET = 20_000;

const backends = {
	worker: (options: CodemodeSandboxBaseOptions) => new CodemodeSandbox(options),
	inline: (options: CodemodeSandboxBaseOptions) =>
		new InlineCodemodeSandbox({ ...options, wasm: loadQuickJSWasm(), interruptBudget: INTERRUPT_BUDGET }),
	// Clone the transport boundary as Workers RPC would.
	remote: (options: CodemodeSandboxBaseOptions) =>
		new RemoteCodemodeSandbox({
			...options,
			remote: () => ({
				execute: (request, exchange) =>
					serveCodemodeRemote(
						structuredClone(request),
						async (messages) => structuredClone(await exchange(structuredClone(messages))),
						{ wasm: loadQuickJSWasm(), maxInterruptBudget: INTERRUPT_BUDGET },
					),
			}),
		}),
};

export const sandboxBackends = ["worker", "inline", "remote"] as const;

export function sandboxFactory(backend: (typeof sandboxBackends)[number]): {
	createSandbox: (tools?: CodemodeTool[], timeoutMs?: number) => CodemodeSandboxBase;
	newSandbox: (options?: CodemodeSandboxBaseOptions) => CodemodeSandboxBase;
} {
	const newSandbox = (options: CodemodeSandboxBaseOptions = {}) => {
		const sandbox = backends[backend](options);
		onTestFinished(() => sandbox.close());
		return sandbox;
	};
	const createSandbox = (tools: CodemodeTool[] = [], timeoutMs = 10_000) => newSandbox({ tools, timeoutMs });
	return { createSandbox, newSandbox };
}

export const echo: CodemodeTool = { name: "echo", execute: (args) => args };

// Leading bytes only: image() inspects the signature.
export const PNG = "iVBORw0KGgo=";
export const JPEG = "/9j/4A==";
