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
	ReadToolDetails,
} from "../../core/tools/index.ts";
import { firstLocalCandidate, type PathCandidate, readCandidates } from "../../core/tools/path-utils.ts";
import { type DelegatedExecution, mutationDelegate } from "./mutation-delegate.ts";
import { assertAvailable, isRecord, placeToolPath, searchTarget } from "./native-paths.ts";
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
	| EditToolDetails
	| FindToolDetails
	| GrepToolDetails
	| LsToolDetails
	| ReadToolDetails
	| WorkingDetails
	| undefined;

export interface Invocation {
	cwd: string;
	edit?: { bound: string; candidates: PathCandidate[] };
}

type BaseRenderContext = Parameters<NonNullable<ToolDefinition<TSchema, unknown, RenderState>["renderCall"]>>[2];
export type RenderContext = Omit<BaseRenderContext, "args"> & { args: unknown };

interface MutationDelegation {
	delegatedPath: string;
	target: string;
}

interface Prepared {
	delegatedPath: string | undefined;
	delegatedExecute: DelegatedExecution["execute"] | undefined;
}

export interface ToolBinder {
	wrap: <TParams extends TSchema, TState>(
		definition: ToolDefinition<TParams, unknown, TState>,
	) => ToolDefinition<TParams, unknown, TState & RenderState>;
	/** Admit a call, binding its path arguments once and fixing the directory for its execution. */
	admit: (name: string, input: object, ctx: ExtensionContext) => Invocation;
	dispose: () => void;
}

interface BinderDeps {
	admit: (name: string, input: object, ctx: ExtensionContext) => Invocation;
	renderCalls: Map<string, RenderContext>;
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

function isCwdProp(prop: string | symbol): prop is "cwd" | "executionCwd" {
	return prop === "cwd" || prop === "executionCwd";
}

function withExecutionCwd(ctx: ExtensionToolContext, cwd: string): ExtensionToolContext {
	const own = new Map<string | symbol, unknown>([
		["cwd", cwd],
		["executionCwd", cwd],
	]);
	return new Proxy(ctx, {
		get(target, prop, receiver): unknown {
			if (own.has(prop)) {
				return own.get(prop);
			}
			return Reflect.get(target, prop, receiver);
		},
		has(target, prop): boolean {
			return own.has(prop) || Reflect.has(target, prop);
		},
		getOwnPropertyDescriptor(_target, prop): PropertyDescriptor | undefined {
			if (!own.has(prop)) {
				return undefined;
			}
			return {
				value: own.get(prop),
				enumerable: true,
				writable: !isCwdProp(prop),
				configurable: true,
			};
		},
		ownKeys(): Array<string | symbol> {
			return [...own.keys()];
		},
		getPrototypeOf(): object {
			return ctx;
		},
		set(target, prop, value: unknown): boolean {
			if (isCwdProp(prop)) {
				return false;
			}
			if (!own.has(prop)) {
				const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
				if (descriptor !== undefined && descriptor.set === undefined && descriptor.writable !== true) {
					return false;
				}
			}
			own.set(prop, value);
			return true;
		},
		defineProperty(_target, prop, attributes): boolean {
			if (isCwdProp(prop)) {
				return false;
			}
			if (attributes.get !== undefined || attributes.set !== undefined || attributes.configurable === false) {
				return false;
			}
			const nextValue: unknown = Object.hasOwn(attributes, "value") ? attributes.value : own.get(prop);
			own.set(prop, nextValue);
			return true;
		},
	});
}

interface Admitted {
	cwd: string;
	path?: string;
	editCandidates?: PathCandidate[];
}

function admitInvocation(deps: BinderDeps, name: string, call: { value: object; ctx: ExtensionToolContext }): Admitted {
	const { value, ctx } = call;
	if (!isRecord(value)) {
		throw new Error("Expected tool arguments");
	}
	const { cwd, edit } = deps.admit(name, value, ctx);
	if (!PATH_TOOLS.has(name) || typeof value.path !== "string") {
		return { cwd };
	}
	const path = placeToolPath(value.path, cwd);
	if (name !== "edit") {
		return { cwd, path };
	}
	// A policy hook may have rewritten the argument after admission.
	const editCandidates = edit?.bound === value.path ? edit.candidates : readCandidates(value.path, cwd, placeToolPath);
	return { cwd, path, editCandidates };
}

async function prepareExecution(
	definition: { name: string },
	admitted: Admitted,
	showTarget: (shown?: string) => void,
	signal: AbortSignal | undefined,
): Promise<Prepared> {
	const { cwd, path, editCandidates } = admitted;
	if (path === undefined) {
		showTarget();
		return { delegatedPath: undefined, delegatedExecute: undefined };
	}
	if (isMutation(definition.name)) {
		const delegated = mutationDelegate({ cwd, path, editCandidates, showTarget, signal });
		return { delegatedPath: delegated.delegatedPath, delegatedExecute: delegated.execute };
	}
	const target = await searchTarget(path);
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

async function executeWithErrorRewrite<TParams extends TSchema, TState>(
	definition: ToolDefinition<TParams, unknown, TState>,
	prepared: Prepared,
	call: {
		id: string;
		value: Static<TParams>;
		signal: AbortSignal | undefined;
		onUpdate: AgentToolUpdateCallback<unknown> | undefined;
		executionContext: ExtensionToolContext;
	},
	rewriteTarget: () => string | undefined,
): Promise<AgentToolResult<unknown>> {
	const { delegatedPath, delegatedExecute } = prepared;
	const input = delegatedPath === undefined ? call.value : { ...call.value, path: delegatedPath };
	try {
		return delegatedExecute === undefined
			? await definition.execute(call.id, input, call.signal, call.onUpdate, call.executionContext)
			: await delegatedExecute(call.id, call.value, call.signal, call.executionContext);
	} catch (error) {
		const displayTarget = rewriteTarget();
		if (error instanceof Error && delegatedPath !== undefined && displayTarget !== undefined) {
			error.message = error.message.replaceAll(delegatedPath, () => displayTarget);
		}
		throw error;
	}
}

async function runWrapped<TParams extends TSchema, TState>(
	deps: BinderDeps,
	definition: ToolDefinition<TParams, unknown, TState>,
	call: {
		id: string;
		value: Static<TParams>;
		signal: AbortSignal | undefined;
		onUpdate: AgentToolUpdateCallback<unknown> | undefined;
		ctx: ExtensionToolContext;
	},
): Promise<AgentToolResult<unknown>> {
	const { id, signal, onUpdate, ctx } = call;
	const admitted = admitInvocation(deps, definition.name, call);
	const { cwd, path } = admitted;
	const display = targetDisplay(deps, id, cwd);
	try {
		signal?.throwIfAborted();
		const prepared = await prepareExecution(definition, admitted, display.show, signal);
		const delegatedPath = prepared.delegatedPath;
		signal?.throwIfAborted();
		// Delegate the canonical name only after native traversal has resolved symlinks and dot segments.
		const executionContext = withExecutionCwd(ctx, cwd);
		const native = await executeWithErrorRewrite(
			definition,
			prepared,
			{ id, value: call.value, signal, onUpdate, executionContext },
			() => (path === undefined ? undefined : (display.cell.current ?? path)),
		);
		const delegation =
			isMutation(definition.name) && delegatedPath !== undefined && display.cell.current !== undefined
				? { delegatedPath, target: display.cell.current }
				: undefined;
		const working: WorkingDetails = {
			workingDirectory: cwd,
			...(path !== undefined ? { workingPath: path, workingTarget: display.cell.current } : {}),
		};
		return withWorkingDetails(native, working, delegation);
	} finally {
		deps.renderCalls.delete(id);
	}
}

function withWorkingDetails(
	result: AgentToolResult<unknown>,
	working: WorkingDetails,
	delegation: MutationDelegation | undefined,
): AgentToolResult<unknown> {
	const details: unknown = result.details;
	const rewritten = delegation && rewriteMutation(result, details, delegation);
	const base: Record<string, unknown> = isRecord(details) ? { ...details } : {};
	if (rewritten?.patch !== undefined) {
		base.patch = rewritten.patch;
	}
	return {
		...result,
		content: rewritten?.content ?? result.content,
		details: { ...base, ...working },
	};
}

function rewriteMutation(
	result: AgentToolResult<unknown>,
	details: unknown,
	delegation: MutationDelegation,
): { content: AgentToolResult<unknown>["content"]; patch: string | undefined } {
	const content = result.content.map((block) => rewrittenBlock(block, delegation.delegatedPath, delegation.target));
	const patch = isRecord(details) && typeof details.patch === "string" ? details.patch : undefined;
	const header = `--- ${delegation.delegatedPath}\n+++ ${delegation.delegatedPath}\n`;
	if (patch?.startsWith(header) === true) {
		return {
			content,
			patch: `--- ${delegation.target}\n+++ ${delegation.target}\n${patch.slice(header.length)}`,
		};
	}
	return { content, patch: undefined };
}

function resolveBoundPath(
	name: string,
	raw: unknown,
	cwd: string,
): { path: string; edit?: { bound: string; candidates: PathCandidate[] } } | undefined {
	if (DEFAULT_PATH_TOOLS.has(name) && (raw === undefined || raw === "")) {
		return { path: cwd };
	}
	if (typeof raw !== "string" || raw === "") {
		return undefined;
	}
	if (name === "write") {
		return { path: placeToolPath(raw, cwd) };
	}
	const candidates = readCandidates(raw, cwd, placeToolPath);
	const bound = firstLocalCandidate(candidates).absolutePath;
	return name === "edit" ? { path: bound, edit: { bound, candidates } } : { path: bound };
}

function bindInvocation(
	invocations: WeakMap<object, Invocation>,
	name: string,
	input: object,
	cwd: string,
): Invocation {
	const invocation: Invocation = { cwd };
	if (PATH_TOOLS.has(name) && isRecord(input)) {
		const resolved = resolveBoundPath(name, input.path, cwd);
		if (resolved !== undefined) {
			input.path = resolved.path;
			if (resolved.edit !== undefined) {
				invocation.edit = resolved.edit;
			}
		}
	}
	invocations.set(input, invocation);
	return invocation;
}

function resolveMutationTargetPaths(
	name: string,
	rawPath: string,
	invocation: Invocation | undefined,
	selection: Selection,
): { paths: readonly string[] } {
	const ctx = selection.context();
	const cwd = invocation?.cwd ?? (ctx === undefined ? process.cwd() : selection.current(ctx));
	if (name === "write") {
		return { paths: [placeToolPath(rawPath, cwd)] };
	}
	if (name === "edit" && (invocation === undefined || invocation.edit?.bound !== rawPath)) {
		const candidates = readCandidates(rawPath, cwd, placeToolPath);
		return { paths: [firstLocalCandidate(candidates).absolutePath] };
	}
	return { paths: [rawPath] };
}

export function createToolBinder(selection: Selection): ToolBinder {
	const invocations = new WeakMap<object, Invocation>();
	const renderCalls = new Map<string, RenderContext>();
	const admit = (name: string, input: object, ctx: ExtensionContext): Invocation => {
		selection.attach(ctx);
		const invocation = invocations.get(input);
		const cwd = invocation?.cwd ?? selection.current(ctx);
		// A later tool_call hook can remove an already-bound directory before execution.
		assertAvailable(cwd);
		return invocation ?? bindInvocation(invocations, name, input, cwd);
	};
	const deps: BinderDeps = { admit, renderCalls };

	const wrap = <TParams extends TSchema, TState>(
		definition: ToolDefinition<TParams, unknown, TState>,
	): ToolDefinition<TParams, unknown, TState & RenderState> => {
		const nativeCall = definition.renderCall;
		const nativeResult = definition.renderResult;
		return {
			...definition,
			// Admission already bound the original path. Keep native symlink/.. traversal intact.
			...(definition.getLocalEditTargets !== undefined && isMutation(definition.name)
				? {
						getLocalEditTargets(params: Static<TParams>) {
							const args: unknown = params;
							if (!isRecord(args) || typeof args.path !== "string") {
								return definition.getLocalEditTargets?.(params) ?? { paths: [] };
							}
							return resolveMutationTargetPaths(definition.name, args.path, invocations.get(args), selection);
						},
					}
				: {}),
			async execute(id, value, signal, onUpdate, ctx) {
				return runWrapped<TParams, TState>(deps, definition, {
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
									? withBoundArgs(args, target, definition.name)
									: args;
							return nativeCall(bound, theme, {
								...ctx,
								cwd: ctx.state.workingDirectory ?? ctx.cwd,
								invalidate() {
									invalidatePreview(ctx, definition.name);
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
								const { state } = ctx;
								state.workingDirectory = working.directory;
								state.workingTarget = working.target;
							}
							renderCalls.delete(ctx.toolCallId);
							const target = ctx.state.workingTarget;
							const bound =
								target !== undefined && typeof ctx.args === "object" && ctx.args !== null
									? withBoundArgs(ctx.args, target, definition.name)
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
