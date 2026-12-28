import { Type } from "typebox";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { DocumentAttachment, JsonInputContent, JsonValue, MediaContent, Tool, ToolCall } from "../src/types.ts";
import { isDocumentAttachment, isVideoContent, validateToolArguments } from "../src/utils/validation.ts";

describe("document attachment validation", () => {
	const document = { type: "document", filename: "station.pdf", mimeType: "application/pdf" } as const;
	const file = { kind: "file", path: "/reports/station.pdf", size: 42, mtimeMs: 123.5 } as const;
	const uri = { kind: "uri", uri: "https://example.org/station.pdf" } as const;

	it("accepts inline, deferred and referenced documents without changing video sources", () => {
		expectTypeOf<DocumentAttachment>().toExtend<MediaContent>();
		expectTypeOf<JsonInputContent<DocumentAttachment> & { note: string }>().toExtend<JsonValue>();
		expect(isDocumentAttachment({ ...document, data: "JVBERg==" })).toBe(true);
		expect(isDocumentAttachment({ ...document, data: "" })).toBe(true);
		for (const source of [file, uri]) {
			expect(isDocumentAttachment({ ...document, source, options: { startPage: 1, endPage: 2 } })).toBe(true);
			expect(isVideoContent({ type: "video", mimeType: "video/mp4", source })).toBe(true);
		}
	});

	it("requires a filename and exactly one document payload", () => {
		const both = { ...document, source: file, data: "JVBERg==" };
		expectTypeOf(both).not.toExtend<DocumentAttachment>();
		expect(isDocumentAttachment(both)).toBe(false);
		expect(isDocumentAttachment(document)).toBe(false);
		expect(isDocumentAttachment({ type: "document", mimeType: "application/pdf", data: "JVBERg==" })).toBe(false);
		expect(isDocumentAttachment({ ...document, source: { kind: "file", path: file.path } })).toBe(false);
		expect(isDocumentAttachment({ ...document, source: { kind: "client", videoId: "clip" } })).toBe(false);
	});

	it("accepts one-based page bounds without coercion", () => {
		for (const options of [{ startPage: 1 }, { endPage: 2 }]) {
			expect(isDocumentAttachment({ ...document, source: file, options })).toBe(true);
		}
		for (const options of [{ startPage: 0 }, { endPage: 1.5 }, { startPage: "1" }, { fps: 2 }]) {
			expect(isDocumentAttachment({ ...document, source: file, options })).toBe(false);
		}
	});

	it("validates local estimation metadata types and bounds", () => {
		const video = { type: "video", mimeType: "video/mp4", data: "AAAA" };
		expect(isVideoContent({ ...video, durationSec: 0 })).toBe(true);
		expect(isVideoContent({ ...video, durationSec: 12.5 })).toBe(true);
		for (const durationSec of ["not-a-number", -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(isVideoContent({ ...video, durationSec })).toBe(false);
		}

		for (const extra of [{ pageCount: 0 }, { resolution: "low" }, { pageCount: 3, resolution: "high" }]) {
			expect(isDocumentAttachment({ ...document, data: "JVBERg==", ...extra })).toBe(true);
		}
		for (const extra of [
			{ pageCount: "many" },
			{ pageCount: -1 },
			{ pageCount: Number.POSITIVE_INFINITY },
			{ resolution: "ultra" },
		]) {
			expect(isDocumentAttachment({ ...document, data: "JVBERg==", ...extra })).toBe(false);
		}
	});
});

function createToolCallWithPlainSchema(
	schema: Tool["parameters"],
	value: unknown,
): {
	tool: Tool;
	toolCall: ToolCall;
} {
	const tool: Tool = {
		name: "echo",
		description: "Echo tool",
		parameters: {
			type: "object",
			properties: {
				value: schema,
			},
			required: ["value"],
		} as Tool["parameters"],
	};

	const toolCall: ToolCall = {
		type: "toolCall",
		id: "tool-1",
		name: "echo",
		arguments: { value: value as JsonValue },
	};

	return { tool, toolCall };
}

describe("validateToolArguments", () => {
	it("still validates when Function constructor is unavailable", () => {
		const originalFunction = globalThis.Function;
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: Type.Object({
				count: Type.Number(),
			}),
		};
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: { count: "42" as unknown as number },
		};

		globalThis.Function = (() => {
			throw new EvalError("Code generation from strings disallowed for this context");
		}) as unknown as FunctionConstructor;

		try {
			expect(validateToolArguments(tool, toolCall)).toEqual({ count: 42 });
		} finally {
			globalThis.Function = originalFunction;
		}
	});

	it("coerces serialized plain JSON schemas like TypeBox schemas", () => {
		const passingCases: Array<{
			schema: Tool["parameters"];
			input: unknown;
			expected: unknown;
		}> = [
			{ schema: { type: "number" } as Tool["parameters"], input: "42", expected: 42 },
			{ schema: { type: "number" } as Tool["parameters"], input: true, expected: 1 },
			{ schema: { type: "number" } as Tool["parameters"], input: null, expected: 0 },
			{ schema: { type: "integer" } as Tool["parameters"], input: "42", expected: 42 },
			{ schema: { type: "boolean" } as Tool["parameters"], input: "true", expected: true },
			{ schema: { type: "boolean" } as Tool["parameters"], input: "false", expected: false },
			{ schema: { type: "boolean" } as Tool["parameters"], input: 1, expected: true },
			{ schema: { type: "boolean" } as Tool["parameters"], input: 0, expected: false },
			// TypeBox's conversion rules come first: null is "null" for a required string.
			{ schema: { type: "string" } as Tool["parameters"], input: null, expected: "null" },
			{ schema: { type: "string" } as Tool["parameters"], input: true, expected: "true" },
			{ schema: { type: "null" } as Tool["parameters"], input: "", expected: null },
			{ schema: { type: "null" } as Tool["parameters"], input: 0, expected: null },
			{ schema: { type: "null" } as Tool["parameters"], input: false, expected: null },
			{
				schema: { type: ["number", "string"] } as Tool["parameters"],
				input: "1",
				expected: "1",
			},
			{
				schema: { type: ["boolean", "number"] } as Tool["parameters"],
				input: "1",
				expected: 1,
			},
			{ schema: { type: "boolean" } as Tool["parameters"], input: "1", expected: true },
			{ schema: { type: "boolean" } as Tool["parameters"], input: "0", expected: false },
			{ schema: { type: "null" } as Tool["parameters"], input: "null", expected: null },
			{ schema: { type: "integer" } as Tool["parameters"], input: "42.1", expected: 42 },
			{ schema: { type: "array", items: { type: "number" } } as Tool["parameters"], input: "7", expected: [7] },
		];

		for (const testCase of passingCases) {
			const { tool, toolCall } = createToolCallWithPlainSchema(testCase.schema, testCase.input);
			expect(validateToolArguments(tool, toolCall)).toEqual({ value: testCase.expected });
		}
	});

	it.each(["anyOf", "oneOf"])("omits optional nulls inside %s objects without erasing nullable values", (keyword) => {
		const { tool, toolCall } = createToolCallWithPlainSchema(
			{
				[keyword]: [
					{ type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
					{ type: "null" },
				],
			} as Tool["parameters"],
			{ value: null },
		);
		expect(validateToolArguments(tool, toolCall)).toEqual({ value: {} });
		toolCall.arguments = { value: null };
		expect(validateToolArguments(tool, toolCall)).toEqual({ value: null });
	});

	it("treats null as omission for optional non-nullable properties", () => {
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: Type.Object({
				path: Type.String(),
				offset: Type.Optional(Type.Number()),
				nullable: Type.Optional(Type.Union([Type.String(), Type.Null()])),
				metadata: Type.Object({ enabled: Type.Optional(Type.Boolean()) }),
			}),
		};
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: { path: "file.txt", offset: null, nullable: null, metadata: { enabled: null } },
		};

		expect(validateToolArguments(tool, toolCall)).toEqual({
			path: "file.txt",
			nullable: null,
			metadata: {},
		});
	});

	it.each(["inline", "$ref"])("PIF-373: normalizes %s singleton and array items identically", (kind) => {
		const item = {
			type: "object",
			properties: {
				path: { type: "string", pattern: "^/" },
				label: { type: "string" },
				active: { type: "boolean" },
				note: { type: ["string", "null"] },
			},
			required: ["path"],
		};
		const input = { path: "/file", label: null, active: null, note: null };
		const { tool, toolCall } = createToolCallWithPlainSchema(
			{
				type: "array",
				$defs: { item },
				items: kind === "inline" ? item : { $ref: "#/properties/value/$defs/item" },
			},
			input,
		);
		for (const value of [input, [input]]) {
			expect(validateToolArguments(tool, { ...toolCall, arguments: { value } })).toEqual({
				value: [{ path: "/file", note: null }],
			});
		}
		toolCall.arguments = { value: { ...input, path: null } };
		expect(() => validateToolArguments(tool, toolCall)).toThrow("value.0.path");
	});

	it("PIF-373: drops optional nulls across allOf members but honors sibling constraints", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema(
			{
				allOf: [
					{ properties: { label: { type: "string" }, note: { type: ["string", "null"] } } },
					{ properties: { flag: { type: "boolean" }, count: { type: "integer" } } },
					{ required: ["label"] },
				],
			},
			{ label: null, flag: null, count: "2", note: null },
		);
		// Required strings keep the documented TypeBox conversion, even when required by another member.
		expect(validateToolArguments(tool, toolCall)).toEqual({ value: { label: "null", count: 2, note: null } });
	});

	it("PIF-373: reconciles allOf constraints at the item before wrapping a singleton", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema(
			{
				type: "array",
				items: {
					properties: { path: { type: "string" }, flag: { type: "boolean" } },
					allOf: [{ required: ["path"] }],
				},
			},
			{},
		);
		const item = { path: null, flag: null };
		for (const value of [item, [item]]) {
			expect(validateToolArguments(tool, { ...toolCall, arguments: { value } })).toEqual({
				value: [{ path: "null" }],
			});
		}
	});

	it("preserves optional nulls whose referenced schema is nullable", () => {
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: {
				type: "object",
				properties: { value: { $ref: "#/$defs/value" } },
				$defs: { value: { anyOf: [{ type: "number" }, { type: "null" }] } },
			} as Tool["parameters"],
		};
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: { value: null },
		};

		expect(validateToolArguments(tool, toolCall)).toEqual({ value: null });
	});

	it("preserves a value that already matches a nullable union arm", () => {
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: Type.Object({
				value: Type.Union([Type.Number(), Type.Null()]),
			}),
		};
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: { value: null },
		};

		expect(validateToolArguments(tool, toolCall)).toEqual({ value: null });
	});

	it("preserves a value that already matches a oneOf nullable union arm", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema(
			{ oneOf: [{ type: "number" }, { type: "null" }] } as Tool["parameters"],
			null,
		);

		expect(validateToolArguments(tool, toolCall)).toEqual({ value: null });
	});

	it("still coerces nullable unions when the original value does not match any arm", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema(
			{ anyOf: [{ type: "number" }, { type: "null" }] } as Tool["parameters"],
			"42",
		);

		expect(validateToolArguments(tool, toolCall)).toEqual({ value: 42 });
	});

	it("accepts null for nullable array schemas with items", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema(
			{ type: ["array", "null"], items: { type: "string" } } as Tool["parameters"],
			null,
		);
		expect(validateToolArguments(tool, toolCall)).toEqual({ value: null });
	});

	it("rejects invalid coercions for serialized plain JSON schemas", () => {
		const failingCases: Array<{
			schema: Tool["parameters"];
			input: unknown;
		}> = [
			{ schema: { type: "boolean" } as Tool["parameters"], input: "yes" },
			{ schema: { type: "number" } as Tool["parameters"], input: "abc" },
			{ schema: { type: "null" } as Tool["parameters"], input: "nil" },
			{ schema: { type: "integer" } as Tool["parameters"], input: "4x" },
		];

		for (const testCase of failingCases) {
			const { tool, toolCall } = createToolCallWithPlainSchema(testCase.schema, testCase.input);
			expect(() => validateToolArguments(tool, toolCall)).toThrow("Validation failed");
		}
	});
	it("lists pi-schema's errors, then the arguments it received", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema({ type: "number" } as Tool["parameters"], "many");
		expect(() => validateToolArguments(tool, toolCall)).toThrow(
			'Validation failed for tool "echo":\n  - value: expected number, got string\n\nReceived arguments:\n{\n  "value": "many"\n}',
		);
	});

	it("keeps the nested field error without repeating a large edit batch", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema(
			Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() })),
			[
				{ oldText: "old", newText: "x".repeat(14_000) },
				{ oldText: "", newText: "new" },
			],
		);
		expect(() => validateToolArguments(tool, toolCall)).toThrow(
			new Error('Validation failed for tool "echo":\n  - value.1.oldText: expected at least 1 characters'),
		);
	});

	it("reports a missing required property at the property", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema({ type: "string" } as Tool["parameters"], "x");
		expect(() => validateToolArguments(tool, { ...toolCall, arguments: {} })).toThrow("  - value: missing");
	});

	it("returns a copy of the arguments, also when nothing is coerced", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema({ type: "string" } as Tool["parameters"], "x");
		const args = validateToolArguments(tool, toolCall);
		expect(args).toEqual({ value: "x" });
		expect(args).not.toBe(toolCall.arguments);
	});

	// #10897
	it("reports malformed arguments JSON instead of validating empty arguments", () => {
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: Type.Object({ value: Type.Optional(Type.String()) }),
		};
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: {},
			argumentsError: "Unexpected token",
		};

		expect(() => validateToolArguments(tool, toolCall)).toThrow(
			'Invalid arguments for tool "echo": Unexpected token',
		);
	});
});
