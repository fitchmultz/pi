import { statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentToolResult, ExtensionToolContext } from "../../core/extensions/types.ts";
import { executeEdit } from "../../core/tools/edit.ts";
import {
	createWriteToolDefinition,
	type EditToolDetails,
	type EditToolInput,
	type WriteToolInput,
} from "../../core/tools/index.ts";
import type { PathCandidate } from "../../core/tools/path-utils.ts";
import { fileTarget, isRecord, queueTarget } from "./native-paths.ts";

export interface DelegatedExecution {
	delegatedPath: string;
	execute: (
		id: string,
		params: object,
		signal: AbortSignal | undefined,
		ctx: ExtensionToolContext,
	) => Promise<AgentToolResult<EditToolDetails | undefined>>;
}

function isTextPair(value: unknown): value is { oldText: string; newText: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		"oldText" in value &&
		"newText" in value &&
		typeof value.oldText === "string" &&
		typeof value.newText === "string"
	);
}

function argumentString(params: object, key: string): string | undefined {
	if (!isRecord(params)) {
		return undefined;
	}
	const value: unknown = params[key];
	return typeof value === "string" ? value : undefined;
}

function writeArguments(params: object): WriteToolInput {
	const path = argumentString(params, "path");
	const content = argumentString(params, "content");
	if (path === undefined || content === undefined) {
		throw new Error("Expected write arguments");
	}
	return { ...params, path, content };
}

function argumentEdits(params: object): Array<{ oldText: string; newText: string }> | undefined {
	if (!isRecord(params) || !Array.isArray(params.edits)) {
		return undefined;
	}
	return params.edits.map((item) => {
		if (!isTextPair(item)) {
			throw new Error("Expected edit pairs");
		}
		return item;
	});
}

function editArguments(params: object): EditToolInput {
	const path = argumentString(params, "path");
	const edits = argumentEdits(params);
	if (path === undefined || edits === undefined) {
		throw new Error("Expected edit arguments");
	}
	return { ...params, path, edits };
}

/** Build the write/edit delegate whose operations stay pinned to the captured directory. */
export function mutationDelegate(call: {
	editCandidates: readonly PathCandidate[] | undefined;
	cwd: string;
	path: string;
	showTarget: (shown?: string) => void;
	signal: AbortSignal | undefined;
}): DelegatedExecution {
	const { editCandidates, cwd, path, showTarget, signal } = call;
	// Factory execution registers its queue before any asynchronous preparation.
	const delegatedPath = pathToFileURL(queueTarget(path)).href;
	const publish = async (_absolutePath: string, content: string): Promise<void> => {
		signal?.throwIfAborted();
		const publishedTarget = fileTarget(path);
		showTarget(publishedTarget);
		await writeFile(publishedTarget, content, "utf8");
	};
	if (!editCandidates) {
		const definition = createWriteToolDefinition(cwd, {
			operations: {
				mkdir: async () => {
					await mkdir(dirname(path), { recursive: true });
				},
				writeFile: publish,
			},
		});
		return {
			delegatedPath,
			execute: async (id, params, delegateSignal, delegateCtx) => {
				const input = { ...writeArguments(params), path: delegatedPath };
				return definition.execute(id, input, delegateSignal, undefined, delegateCtx);
			},
		};
	}

	try {
		statSync(path);
		showTarget(fileTarget(path));
	} catch {
		// Missing previews wait for queued validation.
	}
	return {
		delegatedPath,
		execute: (_id, params, delegateSignal) =>
			executeEdit(editArguments(params), editCandidates, delegateSignal, {
				kind: "native",
				queueTarget,
				showTarget,
			}),
	};
}
