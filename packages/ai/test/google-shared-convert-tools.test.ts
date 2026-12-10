import type { GenerateContentParameters } from "@google/genai";
import { describe, expect, it } from "vitest";
import { streamSimple as streamSimpleGoogle } from "../src/api/google-generative-ai.ts";
import { streamSimple as streamSimpleInteractions } from "../src/api/google-interactions.ts";
import { projectTranscript } from "../src/api/google-interactions-steps.ts";
import {
	convertTools,
	resolveGoogleFunctionCallingMode,
	supportsGoogleStrictToolSampling,
} from "../src/api/google-shared.ts";
import { streamSimple as streamSimpleVertex } from "../src/api/google-vertex.ts";
import type { GoogleCompat, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

function googleModel(id: string, compat?: GoogleCompat): Model<"google-generative-ai"> {
	return {
		id,
		name: id,
		api: "google-generative-ai",
		provider: "test-google",
		baseUrl: "https://example.invalid/v1beta",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
		...(compat && { compat }),
	};
}

function vertexModel(id: string, compat?: GoogleCompat): Model<"google-vertex"> {
	return {
		...googleModel(id, compat),
		api: "google-vertex",
		provider: "test-vertex",
		baseUrl: "https://example.invalid/v1",
	};
}

/** Builds the request for one strict-preferring tool and returns its function-calling mode. */
async function capturedFunctionCallingMode(
	model: Model<"google-generative-ai"> | Model<"google-vertex">,
): Promise<string | undefined> {
	const tool = makeTool({ type: "object", properties: {} });
	tool.constrainedSampling = { type: "json_schema", strict: "prefer" };
	const context = normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: 0 }], tools: [tool] });
	let payload: GenerateContentParameters | undefined;
	const onPayload = (request: unknown) => {
		payload = request as GenerateContentParameters;
		throw new Error("payload captured");
	};
	const stream =
		model.api === "google-vertex"
			? streamSimpleVertex(model as Model<"google-vertex">, context, { apiKey: "test", onPayload })
			: streamSimpleGoogle(model as Model<"google-generative-ai">, context, { apiKey: "test", onPayload });
	const result = await stream.result();
	expect(result.errorMessage).toContain("payload captured");
	return payload?.config?.toolConfig?.functionCallingConfig?.mode;
}

function makeTool(parameters: Record<string, unknown>): Tool {
	return {
		name: "test_tool",
		description: "A test tool",
		parameters: parameters as Tool["parameters"],
	};
}

describe("google-shared convertTools", () => {
	it("strips JSON Schema meta keys from parameters when useParameters=true", () => {
		const tools = [
			makeTool({
				$schema: "http://json-schema.org/draft-07/schema#",
				$id: "urn:bash-tool",
				$comment: "A bash tool for demonstration",
				$defs: {
					commandDef: { type: "string" },
				},
				definitions: {
					legacyDef: { type: "number" },
				},
				type: "object",
				properties: {
					command: { type: "string" },
				},
				required: ["command"],
			}),
		];

		const result = convertTools(tools, true);
		const decl = result?.[0]?.functionDeclarations?.[0];

		expect(decl).toBeDefined();
		expect(decl?.parameters).toEqual({
			type: "object",
			properties: {
				command: { type: "string" },
			},
			required: ["command"],
		});
		expect(decl?.parameters).not.toHaveProperty("$schema");
		expect(decl?.parameters).not.toHaveProperty("$id");
		expect(decl?.parameters).not.toHaveProperty("$comment");
		expect(decl?.parameters).not.toHaveProperty("$defs");
		expect(decl?.parameters).not.toHaveProperty("definitions");
	});

	it("recursively strips nested JSON Schema meta keys", () => {
		const tools = [
			makeTool({
				$schema: "http://json-schema.org/draft-07/schema#",
				type: "object",
				properties: {
					deep: {
						$schema: "http://json-schema.org/draft-07/schema#",
						$id: "urn:nested",
						type: "string",
					},
				},
			}),
		];

		const result = convertTools(tools, true);
		const decl = result?.[0]?.functionDeclarations?.[0];

		expect(decl).toBeDefined();
		expect(decl?.parameters).toEqual({
			type: "object",
			properties: {
				deep: {
					type: "string",
				},
			},
		});
	});

	it("preserves $ref while stripping meta keys", () => {
		const tools = [
			makeTool({
				$schema: "http://json-schema.org/draft-07/schema#",
				type: "object",
				properties: {
					refProp: {
						$ref: "#/$defs/someDef",
						type: "string",
					},
				},
			}),
		];

		const result = convertTools(tools, true);
		const decl = result?.[0]?.functionDeclarations?.[0];

		expect(decl).toBeDefined();
		expect(decl?.parameters).toEqual({
			type: "object",
			properties: {
				refProp: {
					$ref: "#/$defs/someDef",
					type: "string",
				},
			},
		});
	});

	it("does not mutate the original Tool.parameters object", () => {
		const originalParameters = {
			$schema: "http://json-schema.org/draft-07/schema#",
			type: "object",
			properties: {
				command: { type: "string" },
			},
			required: ["command"],
		};
		const tools = [makeTool(originalParameters)];

		convertTools(tools, true);

		expect(originalParameters).toEqual({
			$schema: "http://json-schema.org/draft-07/schema#",
			type: "object",
			properties: {
				command: { type: "string" },
			},
			required: ["command"],
		});
	});

	it("preserves $schema in parametersJsonSchema when useParameters=false", () => {
		const tools = [
			makeTool({
				$schema: "http://json-schema.org/draft-07/schema#",
				type: "object",
				properties: {
					command: { type: "string" },
				},
				required: ["command"],
			}),
		];

		const result = convertTools(tools, false);
		const decl = result?.[0]?.functionDeclarations?.[0];

		expect(decl).toBeDefined();
		expect(decl?.parametersJsonSchema).toEqual({
			$schema: "http://json-schema.org/draft-07/schema#",
			type: "object",
			properties: {
				command: { type: "string" },
			},
			required: ["command"],
		});
	});

	it("handles tools without $schema gracefully", () => {
		const tools = [
			makeTool({
				type: "object",
				properties: {
					path: { type: "string" },
				},
				required: ["path"],
			}),
		];

		const result = convertTools(tools, true);
		const decl = result?.[0]?.functionDeclarations?.[0];

		expect(decl).toBeDefined();
		expect(decl?.parameters).toEqual({
			type: "object",
			properties: {
				path: { type: "string" },
			},
			required: ["path"],
		});
	});

	it("uses validated function calling for strict tools on Gemini 3", () => {
		const tool = makeTool({ type: "object", properties: {} });
		tool.constrainedSampling = { type: "json_schema", strict: "require" };

		expect(supportsGoogleStrictToolSampling(googleModel("gemini-3.1-pro-preview"))).toBe(true);
		expect(supportsGoogleStrictToolSampling(googleModel("gemini-2.5-pro"))).toBe(false);
		expect(resolveGoogleFunctionCallingMode([tool], undefined, true)).toBe("VALIDATED");
		expect(() => resolveGoogleFunctionCallingMode([tool], undefined, false)).toThrow(
			'Tool "test_tool" requires JSON-schema constrained sampling',
		);
	});

	it.each(["GenerateContent", "Interactions"])(
		"preserves optional properties on strict %s tool declarations instead of forcing required nullable unions",
		(api) => {
			const parameters = {
				type: "object",
				properties: {
					files: {
						type: "array",
						minItems: 1,
						items: {
							type: "object",
							properties: {
								path: { type: "string", minLength: 1 },
								edits: {
									type: "array",
									minItems: 1,
									items: {
										type: "object",
										properties: {
											oldText: { type: "string", minLength: 1 },
											newText: { type: "string" },
											endText: { type: "string", minLength: 1 },
											all: { type: "boolean" },
											insert: { type: "string", enum: ["before", "after"] },
										},
										required: ["oldText", "newText"],
									},
								},
							},
							required: ["path", "edits"],
						},
					},
					preview: { type: "boolean" },
				},
				required: ["files"],
			};
			const tool: Tool = {
				...makeTool(parameters),
				name: "replace_text",
				constrainedSampling: { type: "json_schema", strict: "prefer" },
			};
			const model = { ...googleModel("gemini-4-carbon"), api: "google-interactions" } as const;
			const projected =
				api === "Interactions"
					? projectTranscript(
							model,
							normalizeContext({ tools: [tool], messages: [{ role: "user", content: "Hi", timestamp: 0 }] }),
							{ supportsStrictMode: true, disablePreferred: false, applyClaudeLimits: false },
						).tools?.[0]
					: convertTools([tool])?.[0]?.functionDeclarations?.[0];

			const schema =
				api === "Interactions"
					? projected && "parameters" in projected
						? projected.parameters
						: undefined
					: projected && "parametersJsonSchema" in projected
						? projected.parametersJsonSchema
						: undefined;

			expect(schema).toEqual({
				type: "object",
				additionalProperties: false,
				required: ["files"],
				properties: {
					files: {
						type: "array",
						minItems: 1,
						items: {
							type: "object",
							additionalProperties: false,
							required: ["path", "edits"],
							properties: {
								path: { type: "string", minLength: 1 },
								edits: {
									type: "array",
									minItems: 1,
									items: {
										type: "object",
										additionalProperties: false,
										required: ["oldText", "newText"],
										properties: {
											oldText: { type: "string", minLength: 1 },
											newText: { type: "string" },
											endText: { type: "string", minLength: 1 },
											all: { type: "boolean" },
											insert: { type: "string", enum: ["before", "after"] },
										},
									},
								},
							},
						},
					},
					preview: { type: "boolean" },
				},
			});
		},
	);

	it.each(["GenerateContent", "Interactions"])(
		"omits counted array bounds from all %s declarations without changing host schemas",
		(api) => {
			const files = {
				type: "object",
				properties: {
					files: {
						type: "array",
						maxItems: 64,
						minItems: 1,
						items: {
							type: "array",
							maxItems: 100,
							minItems: 2,
							items: { type: "string" },
						},
					},
					maxItems: { type: "integer" },
					minItems: { type: "integer" },
				},
				required: ["files", "maxItems", "minItems"],
			};
			const search = {
				type: "object",
				properties: { includeDomains: { type: "array", maxItems: 1200, items: { type: "string" } } },
			};
			const tools = [
				{
					...makeTool(files),
					name: "replace_text",
					constrainedSampling: { type: "json_schema", strict: "prefer" },
				},
				{ ...makeTool(search), name: "agent_browser_web_search" },
			] satisfies Tool[];
			const original = structuredClone(tools.map((tool) => tool.parameters));
			const model = { ...googleModel("gemini-4-hydrogen"), api: "google-interactions" } as const;
			const projected =
				api === "Interactions"
					? projectTranscript(
							model,
							normalizeContext({ tools, messages: [{ role: "user", content: "Hi", timestamp: 0 }] }),
							{ supportsStrictMode: true, disablePreferred: false, applyClaudeLimits: false },
						).tools?.map((declaration) => (declaration.type === "function" ? declaration.parameters : undefined))
					: convertTools(tools)?.[0]?.functionDeclarations.map((declaration) => declaration.parametersJsonSchema);

			expect(projected).toEqual([
				{
					type: "object",
					properties: {
						files: { type: "array", minItems: 1, items: { type: "array", items: { type: "string" } } },
						maxItems: { type: "integer" },
						minItems: { type: "integer" },
					},
					required: ["files", "maxItems", "minItems"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: { includeDomains: { type: "array", items: { type: "string" } } },
				},
			]);
			expect(tools.map((tool) => tool.parameters)).toEqual(original);
		},
	);

	describe.each(["GenerateContent", "Interactions"])("%s strict bounds admission", (api) => {
		it.each([
			{ strict: "require", bounds: { maxItems: 64 }, rejected: "maxItems" },
			{ strict: "require", bounds: { minItems: 2 }, rejected: "minItems" },
			{ strict: "require", bounds: { minItems: 1 }, rejected: undefined },
			{ strict: "prefer", bounds: { maxItems: 64, minItems: 2 }, rejected: undefined },
		] as const)(
			"handles strict: $strict with $bounds before sending the request",
			async ({ strict, bounds, rejected }) => {
				const tool = makeTool({
					type: "object",
					properties: {
						items: {
							type: "array",
							items: { type: "array", items: { type: "string" }, ...bounds },
						},
						maxItems: { type: "integer" },
						minItems: { type: "integer" },
					},
					required: ["items", "maxItems", "minItems"],
				});
				tool.constrainedSampling = { type: "json_schema", strict };
				const context = normalizeContext({
					tools: [tool],
					messages: [{ role: "user", content: "Hi", timestamp: 0 }],
				});
				const model = googleModel("gemini-4-hydrogen");
				let payload: unknown;
				const options = {
					apiKey: "test",
					onPayload(request: unknown) {
						payload = request;
						throw new Error("payload captured");
					},
				};
				const stream =
					api === "Interactions"
						? streamSimpleInteractions({ ...model, api: "google-interactions" }, context, options)
						: streamSimpleGoogle(model, context, options);
				const result = await stream.result();
				if (rejected) {
					expect(payload).toBeUndefined();
					expect(result.errorMessage).toContain('Tool "test_tool" requires JSON-schema constrained sampling');
					expect(result.errorMessage).toContain(rejected);
				} else {
					expect(result.errorMessage).toBe("payload captured");
					expect(payload).toMatchObject(
						api === "Interactions"
							? { generation_config: { tool_choice: "validated" } }
							: { config: { toolConfig: { functionCallingConfig: { mode: "VALIDATED" } } } },
					);
				}
			},
		);
	});

	// #12321
	it("detects prefixed Gemini 3+ IDs and lets compat.supportsStrictMode override the detection", () => {
		expect(supportsGoogleStrictToolSampling(googleModel("randomprefix-gemini-4-argon"))).toBe(true);
		expect(supportsGoogleStrictToolSampling(googleModel("vendor-gemini-2.5-pro"))).toBe(false);
		expect(supportsGoogleStrictToolSampling(googleModel("argon-latest"))).toBe(false);
		expect(supportsGoogleStrictToolSampling(googleModel("argon-latest", { supportsStrictMode: true }))).toBe(true);
		expect(
			supportsGoogleStrictToolSampling(googleModel("gemini-3.1-pro-preview", { supportsStrictMode: false })),
		).toBe(false);
	});

	// #12321
	it("sends VALIDATED for prefixed Gemini 3+ IDs and for compat.supportsStrictMode", async () => {
		for (const makeModel of [googleModel, vertexModel]) {
			expect(await capturedFunctionCallingMode(makeModel("randomprefix-gemini-4-argon"))).toBe("VALIDATED");
			expect(await capturedFunctionCallingMode(makeModel("argon-latest"))).toBeUndefined();
			expect(await capturedFunctionCallingMode(makeModel("argon-latest", { supportsStrictMode: true }))).toBe(
				"VALIDATED",
			);
		}
	});

	it("returns undefined for empty tool list", () => {
		expect(convertTools([])).toBeUndefined();
		expect(convertTools([], true)).toBeUndefined();
	});
});

// Regression coverage for #11308.
describe("google-shared convertTools const handling", () => {
	it.each(["default", "examples", "enum", "const", "x-custom"])("preserves literal data under %s", (key) => {
		const literal = { const: "literal-data", minItems: 2, maxItems: 1200, properties: { nested: { const: 1 } } };
		const parameters = {
			type: "object",
			properties: { value: { type: "object", [key]: key === "enum" || key === "examples" ? [literal] : literal } },
		};
		const original = structuredClone(parameters);

		expect(convertTools([makeTool(parameters)])?.[0]?.functionDeclarations?.[0]?.parametersJsonSchema).toEqual(
			original,
		);
		expect(parameters).toEqual(original);
	});

	it.each(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"])(
		"preserves names while rewriting schemas in %s",
		(key) => {
			const parameters = {
				type: "object",
				[key]: {
					["__proto__"]: { const: "x" },
					const: { const: "y" },
					properties: { const: "z" },
				},
			};
			const original = structuredClone(parameters);
			const expected = {
				type: "object",
				[key]: {
					["__proto__"]: { enum: ["x"] },
					const: { enum: ["y"] },
					properties: { enum: ["z"] },
				},
			};

			const result = convertTools([makeTool(parameters)])?.[0]?.functionDeclarations?.[0]?.parametersJsonSchema;
			expect(result).toEqual(expected);
			expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
			expect(parameters).toEqual(original);
		},
	);

	it("rewrites only schema-bearing keywords", () => {
		const parameters = {
			type: "object",
			additionalProperties: { const: "x" },
			unevaluatedProperties: false,
			propertyNames: { const: "name" },
			// biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword, not a thenable.
			allOf: [{ if: { const: "x" }, then: { const: "y" }, else: { not: { const: "z" } } }],
			properties: {
				list: {
					type: "array",
					items: [{ const: 1 }],
					prefixItems: [{ const: 2 }],
					additionalItems: { const: 3 },
					contains: { const: 4 },
					unevaluatedItems: { const: 5 },
				},
			},
			dependencies: { list: ["other"] },
		};

		expect(convertTools([makeTool(parameters)])?.[0]?.functionDeclarations?.[0]?.parametersJsonSchema).toEqual({
			type: "object",
			additionalProperties: { enum: ["x"] },
			unevaluatedProperties: false,
			propertyNames: { enum: ["name"] },
			// biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword, not a thenable.
			allOf: [{ if: { enum: ["x"] }, then: { enum: ["y"] }, else: { not: { enum: ["z"] } } }],
			properties: {
				list: {
					type: "array",
					items: [{ enum: [1] }],
					prefixItems: [{ enum: [2] }],
					additionalItems: { enum: [3] },
					contains: { enum: [4] },
					unevaluatedItems: { enum: [5] },
				},
			},
			dependencies: { list: ["other"] },
		});
	});

	it("rewrites string and number const values to single-value enums in parametersJsonSchema", () => {
		const parameters = {
			type: "object",
			properties: {
				origin: { type: "string", const: "zq-src-7" },
				mode: {
					anyOf: [
						{ type: "string", const: "a" },
						{ type: "string", const: "b" },
					],
				},
				level: { oneOf: [{ const: 1 }, { const: 2 }] },
				flag: { type: "boolean", const: true },
				list: { type: "array", items: { const: "x" } },
				const: { type: "string" },
			},
			required: ["origin"],
		};
		const tools = [makeTool(parameters)];

		const result = convertTools(tools);
		const decl = result?.[0]?.functionDeclarations?.[0];

		expect(decl?.parametersJsonSchema).toEqual({
			type: "object",
			properties: {
				origin: { type: "string", enum: ["zq-src-7"] },
				mode: {
					anyOf: [
						{ type: "string", enum: ["a"] },
						{ type: "string", enum: ["b"] },
					],
				},
				level: { oneOf: [{ enum: [1] }, { enum: [2] }] },
				flag: { type: "boolean", const: true },
				list: { type: "array", items: { enum: ["x"] } },
				const: { type: "string" },
			},
			required: ["origin"],
		});
		expect(parameters.properties.origin).toEqual({ type: "string", const: "zq-src-7" });
	});
});
