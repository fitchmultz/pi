import type { Context } from "@earendil-works/chord/context";
import { arr, obj, type Static, str } from "@earendil-works/pi-schema";
import type { ExecutionEnv, FileError } from "../env/index.ts";
import { defineTool } from "../harness/define.ts";
import type { ToolRegistration } from "../harness/types.ts";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	type Edit,
	generateEditDiff,
	normalizeToLF,
} from "./edit-diff.ts";
import { requireEnv } from "./env.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { withMissingPathHint } from "./missing-path.ts";
import { resolveReadToolPath } from "./path-utils.ts";

const replaceEditSchema = obj(
	{
		oldText: str({
			description:
				"Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
		}),
		newText: str({ description: "Replacement text for this targeted edit." }),
	},
	{ open: true },
);

const editSchema = obj(
	{
		path: str({ description: "Path to the file to edit (relative or absolute)" }),
		edits: arr(replaceEditSchema, {
			description:
				"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
		}),
	},
	{ open: true },
);

export type EditToolInput = Static<typeof editSchema>;
type LegacyEditToolInput = EditToolInput & { oldText?: unknown; newText?: unknown };
type SingleEditInput = { oldText: string; newText: string };

function isSingleEditInput(value: unknown): value is SingleEditInput {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const edit = value as Record<string, unknown>;
	return typeof edit.oldText === "string" && typeof edit.newText === "string";
}

/**
 * Repair shapes models commonly send: `edits` as a JSON string or as a single edit object, and a top-level
 * `oldText`/`newText` pair. Works on a copy; the call's arguments stay unchanged.
 */
function prepareEditArguments(input: unknown): EditToolInput {
	if (!input || typeof input !== "object" || Array.isArray(input)) return input as EditToolInput;
	const args: Record<string, unknown> = { ...input };
	if (typeof args.edits === "string") {
		try {
			const parsed: unknown = JSON.parse(args.edits);
			if (Array.isArray(parsed)) {
				args.edits = parsed;
			} else if (isSingleEditInput(parsed)) {
				args.edits = [parsed];
			}
		} catch {}
	} else if (isSingleEditInput(args.edits)) {
		args.edits = [args.edits];
	}

	const legacy = args as LegacyEditToolInput;
	if (typeof legacy.oldText !== "string" || typeof legacy.newText !== "string") return legacy;
	const edits = Array.isArray(legacy.edits) ? [...legacy.edits] : [];
	edits.push({ oldText: legacy.oldText, newText: legacy.newText });
	const { oldText: _oldText, newText: _newText, ...rest } = legacy;
	return { ...rest, edits };
}

export type EditToolDetails = {
	diff: string;
	patch: string;
	firstChangedLine?: number;
};

function validateEditInput(input: EditToolInput): { path: string; edits: Edit[] } {
	if (!Array.isArray(input.edits) || input.edits.length === 0) {
		throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
	}
	return { path: input.path, edits: input.edits };
}

async function editAccessError(
	env: ExecutionEnv,
	path: string,
	absolutePath: string,
	error: FileError,
	context: Context,
): Promise<Error> {
	const base = `Could not edit file: ${path}. Error code: ${error.code}.`;
	const message = error.code === "not_found" ? await withMissingPathHint(env, base, absolutePath, context) : base;
	return new Error(message, { cause: error });
}

export function createEditTool(): ToolRegistration<typeof editSchema, EditToolDetails> {
	return defineTool({
		name: "edit",
		description:
			"Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
		parameters: editSchema,
		// A caller listing its calls (code mode) keeps the file, which its cut arguments may lose behind the content.
		subject: ({ path }) => ({ path }),
		prepareArguments: prepareEditArguments,
		async execute(args, api, context) {
			const { path: given, edits } = validateEditInput(args);
			const env = requireEnv(api);
			// Messages and the patch name the spelling found.
			const { spelling: path, absolutePath } = await resolveReadToolPath(env, given, context);
			return withFileMutationQueue(
				env,
				absolutePath,
				async () => {
					if (context.abortSignal?.aborted) throw new Error("Operation aborted");
					const info = await env.fileInfo(absolutePath, context);
					if (!info.ok) throw await editAccessError(env, path, absolutePath, info.error, context);
					if (info.value.kind !== "file" && info.value.kind !== "symlink") {
						throw new Error(`Could not edit file: ${path}. Path is not a file.`);
					}

					const readResult = await env.readBinaryFile(absolutePath, context);
					if (!readResult.ok) throw await editAccessError(env, path, absolutePath, readResult.error, context);
					if (context.abortSignal?.aborted) throw new Error("Operation aborted");

					let rawContent: string;
					try {
						rawContent = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readResult.value);
					} catch {
						throw new Error("Cannot edit file: input is not valid UTF-8.");
					}
					const bom = rawContent.startsWith("\uFEFF") ? "\uFEFF" : "";
					const content = rawContent.slice(bom.length);
					const normalizedContent = normalizeToLF(content);
					const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(
						normalizedContent,
						edits,
						path,
					);
					const diffResult = generateEditDiff(path, baseContent, newContent, replacements);
					if (context.abortSignal?.aborted) throw new Error("Operation aborted");

					const finalContent =
						bom +
						(content === normalizedContent ? newContent : applyReplacementsToOriginal(content, replacements));
					const writeResult = await env.writeFile(absolutePath, finalContent, context);
					if (!writeResult.ok) throw await editAccessError(env, path, absolutePath, writeResult.error, context);
					if (context.abortSignal?.aborted) throw new Error("Operation aborted");

					const details: EditToolDetails = {
						diff: diffResult.diff,
						patch: diffResult.patch,
						...(diffResult.firstChangedLine === undefined
							? {}
							: { firstChangedLine: diffResult.firstChangedLine }),
					};
					return {
						output: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${path}.` }],
						details,
					};
				},
				context,
			);
		},
	});
}
