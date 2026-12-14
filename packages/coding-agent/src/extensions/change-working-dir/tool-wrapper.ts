import { pathToFileURL } from "node:url";
import type { Static, TSchema } from "typebox";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionContext,
	ExtensionToolContext,
	ToolDefinition,
} from "../../core/extensions/types.ts";
import type {
	BashToolDetails,
	EditToolDetails,
	FindToolDetails,
	GrepToolDetails,
	LsToolDetails,
	PowerShellToolDetails,
	ReadToolDetails,
} from "../../core/tools/index.ts";
import { type DelegatedExecution, mutationDelegate } from "./mutation-delegate.ts";
import { assertAvailable, bindPath, isRecord, operationPath, readTarget, searchTarget } from "./native-paths.ts";
import type { Selection } from "./selection.ts";

const DEFAULT_PATH_TOOLS = new Set(["ls", "grep", "find"]);
const PATH_TOOLS = new Set(["read", "write", "edit", ...DEFAULT_PATH_TOOLS]);

/** Shared per-row render state carried between wrapped render callbacks. */
export interface RenderState {
	callComponent?: { preview?: { error?: string | undefined } } | undefined;
	workingDirectory?: string | undefined;
	workingTarget?: string | undefined;
}

/** Receipt fields the wrapper adds to every result's details at runtime. */
export interface WorkingDetails {
	workingDirectory: string;
	workingPath?: string | undefined;
	workingTarget?: string | undefined;
}

/** The details types of every wrapped native tool, plus the wrapper's receipt. */
export type WrappedDetails =
	| BashToolDetails
	| PowerShellToolDetails
	| EditToolDetails
	| FindToolDetails
	| GrepToolDetails
	| LsToolDetails
	| ReadToolDetails
	| WorkingDetails
	| undefined;

export interface Invocation {
	cwd: string;
	readFallback: { bound: string; requested: string } | undefined;
}

type BaseRenderContext = Parameters<NonNullable<ToolDefinition<TSchema, unknown, RenderState>["renderCall"]>>[2];
export type RenderContext = Omit<BaseRenderContext, "args"> & { args: unknown };

interface Delegation {
	delegatedPath: string;
	target: string | undefined;
	mutation: boolean;
}

interface Prepared {
	delegatedPath: string | undefined;
	delegatedExecute: DelegatedExecution["execute"] | undefined;
}

export interface ToolBinder {
	wrap: <TParams extends TSchema, TDetails extends WrappedDetails, TState>(
		definition: ToolDefinition<TParams, TDetails, TState>,
	) => ToolDefinition<TParams, TDetails | WorkingDetails, TState & RenderState>;
	/** Admit a call, binding its path arguments once and fixing the directory for its execution. */
	admit: (name: string, input: object, ctx: ExtensionContext) => Invocation;
	dispose: () => void;
}

interface BinderDeps {
	admit: (name: string, input: object, ctx: ExtensionContext) => Invocation;
	renderCalls: Map<string, RenderContext>;
}

function rebindPath(name: string, input: object, cwd: string): void {
	if (!PATH_TOOLS.has(name) || !isRecord(input)) {
		return;
	}
	const rawPath = input.path;
	input.path =
		DEFAULT_PATH_TOOLS.has(name) && (rawPath === undefined || rawPath === "") ? cwd : bindPath(rawPath, cwd);
}

function withBoundArgs<T>(args: T, target: string, name: string): T {
	return {
		...args,
		path: name === "edit" ? pathToFileURL(target).href : target,
		file_path: target,
	};
}

function isMutation(name: string): boolean {
	return name === "write" || name === "edit";
}

function targetDisplay(
	deps: BinderDeps,
	id: string,
	cwd: string,
): { cell: { current: string | undefined }; show: (shown?: string) => void } {
	const cell = { current: undefined as string | undefined };
	const show = (shown?: string): void => {
		cell.current = shown;
		const rendering = deps.renderCalls.get(id);
		if (rendering !== undefined) {
			rendering.state.workingDirectory = cwd;
			rendering.state.workingTarget = shown;
			rendering.invalidate();
		}
	};
	return { cell, show };
}

function invalidatePreview(ctx: RenderContext, name: string): void {
	const target = ctx.state.workingTarget;
	const preview = ctx.state.callComponent?.preview;
	if (name === "edit" && preview !== undefined && typeof preview.error === "string" && target !== undefined) {
		preview.error = preview.error.replaceAll(pathToFileURL(target).href, () => target);
	}
}

function workingFromDetails(details: unknown): { directory: string; target: string | undefined } | undefined {
	if (!isRecord(details) || typeof details.workingDirectory !== "string") {
		return undefined;
	}
	const target = details.workingTarget ?? details.workingPath;
	return {
		directory: details.workingDirectory,
		target: typeof target === "string" ? target : undefined,
	};
}

function admitInvocation(
	deps: BinderDeps,
	name: string,
	call: { value: object; ctx: ExtensionToolContext },
): {
	cwd: string;
	path: string | undefined;
	requestedPath: string | undefined;
	invocation: Invocation;
} {
	const { value, ctx } = call;
	if (!isRecord(value)) {
		throw new Error("Expected tool arguments");
	}
	const invocation = deps.admit(name, value, ctx);
	const requestedPath = PATH_TOOLS.has(name) && typeof value.path === "string" ? value.path : undefined;
	return {
		cwd: invocation.cwd,
		path: requestedPath === undefined ? undefined : operationPath(requestedPath, invocation.cwd),
		requestedPath,
		invocation,
	};
}

async function prepareExecution(
	definition: { name: string },
	admitted: {
		cwd: string;
		path: string | undefined;
		requestedPath: string | undefined;
		invocation: Invocation;
	},
	showTarget: (shown?: string) => void,
	signal: AbortSignal | undefined,
): Promise<Prepared> {
	const { cwd, path, requestedPath, invocation } = admitted;
	if (path === undefined) {
		showTarget();
		return { delegatedPath: undefined, delegatedExecute: undefined };
	}
	if (isMutation(definition.name)) {
		const delegated = mutationDelegate({ name: definition.name, cwd, path, showTarget, signal });
		return { delegatedPath: delegated.delegatedPath, delegatedExecute: delegated.execute };
	}
	const fallback = invocation.readFallback;
	const request =
		requestedPath === undefined
			? path
			: fallback !== undefined && fallback.bound === requestedPath
				? fallback.requested
				: requestedPath;
	const target = definition.name === "read" ? await readTarget(request, cwd) : await searchTarget(path);
	showTarget(target);
	return { delegatedPath: pathToFileURL(target).href, delegatedExecute: undefined };
}

function rewrittenBlock(
	block: AgentToolResult<unknown>["content"][number],
	delegatedPath: string,
	display: string,
): AgentToolResult<unknown>["content"][number] {
	if (block.type === "text") {
		return { ...block, text: block.text.replaceAll(delegatedPath, () => display) };
	}
	return block;
}

async function runWrapped<TParams extends TSchema, TDetails extends WrappedDetails, TState>(
	deps: BinderDeps,
	definition: ToolDefinition<TParams, TDetails, TState>,
	call: {
		id: string;
		value: Static<TParams>;
		signal: AbortSignal | undefined;
		onUpdate: AgentToolUpdateCallback<TDetails> | undefined;
		ctx: ExtensionToolContext;
	},
): Promise<AgentToolResult<TDetails | WorkingDetails>> {
	const { id, signal, onUpdate, ctx } = call;
	const admitted = admitInvocation(deps, definition.name, call);
	const { cwd, path } = admitted;
	assertAvailable(cwd);
	const display = targetDisplay(deps, id, cwd);
	try {
		signal?.throwIfAborted();
		const prepared = await prepareExecution(definition, admitted, display.show, signal);
		const delegatedPath = prepared.delegatedPath;
		signal?.throwIfAborted();
		// File URLs bypass host Unicode-space rewriting as well as lexical traversal.
		const input = delegatedPath === undefined ? call.value : { ...call.value, path: delegatedPath };
		const executionContext = Object.create(ctx, {
			cwd: { value: cwd, enumerable: true },
			executionCwd: { value: cwd, enumerable: true },
		}) as ExtensionToolContext;
		let native: AgentToolResult<TDetails> | AgentToolResult<EditToolDetails | undefined>;
		try {
			native =
				prepared.delegatedExecute === undefined
					? await definition.execute(id, input, signal, onUpdate, executionContext)
					: await prepared.delegatedExecute(id, call.value, signal, executionContext);
		} catch (error) {
			if (error instanceof Error && delegatedPath !== undefined && path !== undefined) {
				error.message = error.message.replaceAll(delegatedPath, () => display.cell.current ?? path);
			}
			throw error;
		}
		const delegation =
			delegatedPath === undefined
				? undefined
				: { delegatedPath, target: display.cell.current, mutation: isMutation(definition.name) };
		const working: WorkingDetails = {
			workingDirectory: cwd,
			...(path !== undefined ? { workingPath: path, workingTarget: display.cell.current } : {}),
		};
		return withWorkingDetails<TDetails>(native, working, delegation);
	} finally {
		deps.renderCalls.delete(id);
	}
}

function withWorkingDetails<TDetails extends WrappedDetails>(
	result: AgentToolResult<TDetails> | AgentToolResult<EditToolDetails | undefined>,
	working: WorkingDetails,
	delegation: Delegation | undefined,
): AgentToolResult<TDetails | WorkingDetails> {
	const details: unknown = result.details;
	const rewritten = delegatedRewrite(result, details, delegation);
	const base: Record<string, unknown> = isRecord(details) ? { ...details } : {};
	if (rewritten.patch !== undefined) {
		base.patch = rewritten.patch;
	}
	return {
		...result,
		content: rewritten.content,
		details: { ...base, ...working },
	};
}

function delegatedRewrite(
	result: AgentToolResult<unknown>,
	details: unknown,
	delegation: Delegation | undefined,
): { content: AgentToolResult<unknown>["content"]; patch: string | undefined } {
	const hasTruncationHint =
		isRecord(details) && isRecord(details.truncation) && details.truncation.firstLineExceedsLimit === true;
	if (delegation === undefined || delegation.target === undefined || (!delegation.mutation && !hasTruncationHint)) {
		return { content: result.content, patch: undefined };
	}
	const display = delegation.mutation ? delegation.target : `'${delegation.target.replaceAll("'", "'\\''")}'`;
	const content = result.content.map((block) => rewrittenBlock(block, delegation.delegatedPath, display));
	const patch = isRecord(details) && typeof details.patch === "string" ? details.patch : undefined;
	const header = `--- ${delegation.delegatedPath}\n+++ ${delegation.delegatedPath}\n`;
	if (patch?.startsWith(header)) {
		return {
			content,
			patch: `--- ${delegation.target}\n+++ ${delegation.target}\n${patch.slice(header.length)}`,
		};
	}
	return { content, patch: undefined };
}

function bindInvocation(
	invocations: WeakMap<object, Invocation>,
	name: string,
	input: object,
	cwd: string,
): Invocation {
	assertAvailable(cwd);
	const rawPath = isRecord(input) ? input.path : undefined;
	rebindPath(name, input, cwd);
	const boundPath = isRecord(input) ? input.path : undefined;
	const invocation: Invocation = {
		cwd,
		readFallback:
			name === "read" && typeof rawPath === "string" && typeof boundPath === "string"
				? { bound: boundPath, requested: rawPath }
				: undefined,
	};
	invocations.set(input, invocation);
	return invocation;
}

export function createToolBinder(selection: Selection): ToolBinder {
	const invocations = new WeakMap<object, Invocation>();
	const renderCalls = new Map<string, RenderContext>();
	const admit = (name: string, input: object, ctx: ExtensionContext): Invocation => {
		selection.attach(ctx);
		return invocations.get(input) ?? bindInvocation(invocations, name, input, selection.current(ctx));
	};
	const deps: BinderDeps = { admit, renderCalls };

	const wrap = <TParams extends TSchema, TDetails extends WrappedDetails, TState>(
		definition: ToolDefinition<TParams, TDetails, TState>,
	): ToolDefinition<TParams, TDetails | WorkingDetails, TState & RenderState> => {
		const native = definition as ToolDefinition<TParams, TDetails | WorkingDetails, TState>;
		const nativeCall = native.renderCall;
		const nativeResult = native.renderResult;
		const localTargets = native.getLocalEditTargets;
		return {
			...native,
			// Admission already bound the original path. Keep native symlink/.. traversal intact.
			...(localTargets && isMutation(native.name)
				? {
						getLocalEditTargets(params: Static<TParams>) {
							return isRecord(params) && typeof params.path === "string"
								? { paths: [params.path] }
								: localTargets(params);
						},
					}
				: {}),
			async execute(id, value, signal, onUpdate, ctx) {
				return runWrapped<TParams, TDetails, TState>(deps, definition, {
					id,
					value,
					signal,
					onUpdate,
					ctx,
				});
			},
			...(nativeCall === undefined
				? {}
				: {
						renderCall(args, theme, ctx) {
							if (ctx.state.workingDirectory === undefined) {
								renderCalls.set(ctx.toolCallId, ctx);
							}
							const target = ctx.state.workingTarget;
							const bound =
								target !== undefined && typeof args === "object" && args !== null
									? withBoundArgs(args, target, native.name)
									: args;
							return nativeCall(bound, theme, {
								...ctx,
								cwd: ctx.state.workingDirectory ?? ctx.cwd,
								invalidate() {
									invalidatePreview(ctx, native.name);
									ctx.invalidate();
								},
								argsComplete: ctx.argsComplete && Boolean(ctx.state.workingDirectory),
							});
						},
					}),
			...(nativeResult === undefined
				? {}
				: {
						renderResult(result, options, theme, ctx) {
							const working = workingFromDetails(result.details);
							if (working !== undefined) {
								ctx.state.workingDirectory = working.directory;
								ctx.state.workingTarget = working.target;
							}
							renderCalls.delete(ctx.toolCallId);
							const target = ctx.state.workingTarget;
							const bound =
								target !== undefined && typeof ctx.args === "object" && ctx.args !== null
									? withBoundArgs(ctx.args, target, native.name)
									: ctx.args;
							return nativeResult(result, options, theme, {
								...ctx,
								cwd: ctx.state.workingDirectory ?? ctx.cwd,
								args: bound,
							});
						},
					}),
		};
	};

	return { wrap, admit, dispose: () => renderCalls.clear() };
}
