import { registerSessionResourceCleanup } from "../session-resources.ts";
import type { Tool } from "../types.ts";
import {
	prefersJsonSchemaStrictSampling,
	requiresJsonSchemaStrictSampling,
	resolveStrictJsonSchema,
	type UnsupportedStrictSchemaKeywordCheck,
} from "./constrained-sampling.ts";

interface StrictToolBudget {
	tools: number;
	unionParameters: number;
}

/** Planned strict schemas and request-wide budget admission for one provider request. */
export interface StrictToolPlan {
	/**
	 * Admit one sent tool definition in declaration order. Returns its strict schema when sent strict,
	 * or `undefined` when sent non-strict.
	 */
	admit: (tool: Tool) => Tool["parameters"] | undefined;
	/**
	 * Reserve the strict budget share of an earlier summarized definition without marking the outgoing
	 * request as carrying relaxable `strict: "prefer"` definitions.
	 */
	consume: (tool: Tool) => void;
	/** True when at least one sent definition used `strict: "prefer"` and can be relaxed on retry. */
	readonly hasPreferredStrictTools: boolean;
}

export interface PlanStrictToolsOptions {
	supportsStrictMode: boolean;
	disablePreferred: boolean;
	/** Apply Claude's 20-tool / 16-union request-wide limits. Defaults to `true`. */
	applyClaudeLimits?: boolean;
	/** Keep optional properties optional instead of rewriting them to required nullable unions. */
	preserveOptionalProperties?: boolean;
	isUnsupportedKeyword?: UnsupportedStrictSchemaKeywordCheck;
}

/**
 * Claude's limits on the strict tools of one request, on the Anthropic API and on Bedrock:
 * https://platform.claude.com/docs/en/build-with-claude/structured-outputs#schema-complexity-limits
 * `unionParameters` counts the parameters with an `anyOf` or a type array over all strict tools; a strict schema
 * turns an optional parameter into one. The third documented limit, 24 optional parameters, cannot bind: a strict
 * schema requires every property.
 */
const CLAUDE_STRICT_TOOL_LIMITS: Readonly<StrictToolBudget> = { tools: 20, unionParameters: 16 };

/**
 * Plans strict JSON-schema sampling across one request's tool definitions, building each candidate
 * strict schema at most once. When `applyClaudeLimits` is enabled (default), tools with
 * `strict: "require"` reserve their share up front so `strict: "prefer"` tools cannot crowd them out;
 * throws when the required tools alone exceed Claude's limits.
 */
export function planStrictTools(tools: readonly Tool[], options: PlanStrictToolsOptions): StrictToolPlan {
	const schemas = new Map<Tool, Tool["parameters"] | null>();
	const getStrictSchema = (tool: Tool): Tool["parameters"] | undefined => {
		const cached = schemas.get(tool);
		if (cached !== undefined) {
			return cached ?? undefined;
		}
		if (options.disablePreferred && prefersJsonSchemaStrictSampling(tool)) {
			schemas.set(tool, null);
			return undefined;
		}
		const schema = resolveStrictJsonSchema(tool, options.supportsStrictMode, options.isUnsupportedKeyword, {
			preserveOptionalProperties: options.preserveOptionalProperties,
		});
		schemas.set(tool, schema ?? null);
		return schema;
	};

	const budget = options.applyClaudeLimits === false ? undefined : { ...CLAUDE_STRICT_TOOL_LIMITS };
	function takeStrictSchemaShare(schema: unknown): boolean {
		if (!budget) {
			return true;
		}
		const unionParameters = countUnionParameters(schema);
		if (budget.tools === 0 || unionParameters > budget.unionParameters) {
			return false;
		}
		budget.tools--;
		budget.unionParameters -= unionParameters;
		return true;
	}
	if (budget) {
		for (const tool of tools) {
			if (!requiresJsonSchemaStrictSampling(tool)) {
				continue;
			}
			const schema = getStrictSchema(tool);
			if (schema && !takeStrictSchemaShare(schema)) {
				throw new Error(
					`Tool "${tool.name}" requires strict sampling, but the tools that require it exceed Claude's limits of ${CLAUDE_STRICT_TOOL_LIMITS.tools} strict tools and ${CLAUDE_STRICT_TOOL_LIMITS.unionParameters} union-typed parameters per request.`,
				);
			}
		}
	}

	const tryTake = (tool: Tool): Tool["parameters"] | undefined => {
		const schema = getStrictSchema(tool);
		if (!schema) {
			return undefined;
		}
		if (budget && !requiresJsonSchemaStrictSampling(tool) && !takeStrictSchemaShare(schema)) {
			return undefined;
		}
		return schema;
	};

	let hasPreferredStrictTools = false;
	return {
		admit: (tool) => {
			const schema = tryTake(tool);
			if (schema && prefersJsonSchemaStrictSampling(tool)) {
				hasPreferredStrictTools = true;
			}
			return schema;
		},
		consume: (tool) => {
			tryTake(tool);
		},
		get hasPreferredStrictTools() {
			return hasPreferredStrictTools;
		},
	};
}

function isSchemaObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnionParameter(child: unknown): boolean {
	return isSchemaObject(child) && (Array.isArray(child.anyOf) || Array.isArray(child.type));
}

/** Counts the parameters Claude counts as unions: properties and array items with an `anyOf` or a type array, at any depth. */
function countUnionParameters(schema: unknown): number {
	if (!isSchemaObject(schema)) {
		return 0;
	}
	const children = isSchemaObject(schema.properties) ? Object.values(schema.properties) : [];
	if (schema.items !== undefined) {
		children.push(schema.items);
	}
	let count = 0;
	for (const child of children) {
		if (isUnionParameter(child)) {
			count++;
		}
		count += countUnionParameters(child);
	}
	for (const variant of Array.isArray(schema.anyOf) ? schema.anyOf : []) {
		count += countUnionParameters(variant);
	}
	return count;
}

export interface StrictToolLimitSessionTracker {
	markExceeded: (sessionId: string | undefined) => void;
	hasExceeded: (sessionId: string | undefined) => boolean;
}

const MAX_SESSIONS_OVER_STRICT_TOOL_LIMITS = 10_000;

/**
 * Creates a bounded, session-cleaned tracker of sessions whose strict tools were rejected by a
 * provider. Each provider family keeps its own tracker so a rejection on one provider never
 * disables strict tools on another.
 *
 * Entries are normally freed by `cleanupSessionResources(sessionId)` when a session ends. The cap
 * bounds memory for library users that never call it; a dropped session just pays one more rejection.
 */
export function createStrictToolLimitSessionTracker(): StrictToolLimitSessionTracker {
	const sessions = new Set<string>();
	registerSessionResourceCleanup((sessionId) => {
		if (sessionId === undefined) {
			sessions.clear();
		} else {
			sessions.delete(sessionId);
		}
	});
	return {
		markExceeded: (sessionId) => {
			if (sessionId === undefined || sessionId === "") {
				return;
			}
			sessions.add(sessionId);
			if (sessions.size > MAX_SESSIONS_OVER_STRICT_TOOL_LIMITS) {
				const oldest = sessions.values().next().value;
				if (oldest !== undefined) {
					sessions.delete(oldest);
				}
			}
		},
		hasExceeded: (sessionId) => sessionId !== undefined && sessionId !== "" && sessions.has(sessionId),
	};
}
