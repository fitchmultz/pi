import { arr, compile, obj, opt, recursive, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { createMcpResultSchema } from "../src/index.ts";

describe("createMcpResultSchema", () => {
	it("declares the CallToolResult, with any structured content without an output schema", () => {
		const schema = createMcpResultSchema(undefined) as {
			properties: Record<string, unknown>;
			required: string[];
			additionalProperties: boolean;
		};
		expect(Object.keys(schema.properties)).toEqual(["content", "structuredContent", "isError"]);
		expect(schema.properties.structuredContent).toEqual({});
		expect(schema.required).toEqual(["content"]);
		expect(schema.additionalProperties).toBe(true);
	});

	it("moves the output schema's local references below structuredContent, keeping data and remote references", () => {
		const hit = { type: "object", properties: { id: { type: "string" } } };
		const schema = createMcpResultSchema({
			type: "object",
			properties: {
				hits: { type: "array", items: { $ref: "#/$defs/Hit" } },
				children: { type: "array", items: { $ref: "#" } },
				// A property named like a keyword: its value is a schema.
				default: { $ref: "#/definitions/Hit" },
				remote: { $ref: "https://example.com/schema.json" },
			},
			$defs: { Hit: { ...hit, default: { $ref: "#/stays" } } },
			definitions: { Hit: hit },
		}) as { properties: { structuredContent: Record<string, Record<string, Record<string, unknown>>> } };
		const moved = schema.properties.structuredContent;
		const at = "#/properties/structuredContent";
		expect(moved.properties.hits).toEqual({ type: "array", items: { $ref: `${at}/$defs/Hit` } });
		expect(moved.properties.children).toEqual({ type: "array", items: { $ref: at } });
		expect(moved.properties.default).toEqual({ $ref: `${at}/definitions/Hit` });
		expect(moved.properties.remote).toEqual({ $ref: "https://example.com/schema.json" });
		expect(moved.$defs.Hit.default).toEqual({ $ref: "#/stays" });
	});

	it("hoists root document $id, rewrites root-resource $refs, and preserves nested $id boundaries", () => {
		const serverSchema = {
			$id: "https://example.com/schemas/query-output.json",
			type: "object",
			$defs: {
				Row: {
					type: "object",
					properties: {
						id: { type: "number" },
						$id: { type: "string" },
					},
					required: ["id"],
				},
				EmbeddedResource: {
					$id: "nested/embedded.json",
					type: "object",
					$defs: {
						Row: {
							type: "object",
							properties: { label: { type: "string", minLength: 2 } },
							required: ["label"],
						},
					},
					properties: {
						localRow: { $ref: "#/$defs/Row" },
						localSelf: { $ref: "#" },
						rootRow: { $ref: "../query-output.json#/$defs/Row" },
					},
					required: ["localRow"],
				},
			},
			properties: {
				rows: { type: "array", items: { $ref: "#/$defs/Row" } },
				byDocUri: { $ref: "https://example.com/schemas/query-output.json#/$defs/Row" },
				selfRoot: { $ref: "#" },
				selfByUri: { $ref: "https://example.com/schemas/query-output.json" },
				embeddedRel: { $ref: "nested/embedded.json" },
				embeddedAbs: { $ref: "https://example.com/schemas/nested/embedded.json" },
				literalDefault: {
					type: "object",
					default: { $id: "https://example.com/literal", $ref: "#/should-stay-literal" },
				},
			},
			required: ["rows", "embeddedRel", "embeddedAbs"],
		};

		const schema = createMcpResultSchema(serverSchema);
		const validator = compile(schema);
		expect(schema).toHaveProperty("$id", "https://example.com/schemas/query-output.json");
		expect(schema).not.toHaveProperty(["properties", "structuredContent", "$id"]);
		expect(schema).toMatchObject({
			properties: {
				structuredContent: {
					$defs: {
						EmbeddedResource: {
							$id: "nested/embedded.json",
							properties: {
								localRow: { $ref: "#/$defs/Row" },
								localSelf: { $ref: "#" },
							},
						},
					},
				},
			},
		});

		expect(
			validator.check({
				content: [{ type: "text", text: "ok" }],
				structuredContent: {
					rows: [{ id: 1, $id: "row-1" }],
					byDocUri: { id: 2 },
					embeddedRel: { localRow: { label: "ok" }, rootRow: { id: 3 } },
					embeddedAbs: {
						localRow: { label: "nested" },
						localSelf: { localRow: { label: "inner" } },
					},
				},
			}),
		).toBe(true);
		expect(
			validator.check({
				content: [{ type: "text", text: "bad" }],
				structuredContent: {
					rows: [{ id: "wrong-type" }],
					embeddedRel: { localRow: { label: "ok" } },
					embeddedAbs: { localRow: { label: "ok" } },
				},
			}),
		).toBe(false);
		expect(
			validator.check({
				content: [{ type: "text", text: "bad" }],
				structuredContent: {
					rows: [{ id: 1 }],
					embeddedRel: { localRow: { id: 1 } },
					embeddedAbs: { localRow: { label: "ok" } },
				},
			}),
		).toBe(false);
	});

	it("supports recursive root $id schemas and fragment $id anchors", () => {
		interface Tree {
			readonly name: string;
			readonly children?: readonly Tree[];
		}
		const treeSchema = recursive<Tree>("Tree", (tree) => obj({ name: str(), children: opt(arr(tree)) }));
		const treeValidator = compile(createMcpResultSchema(treeSchema));
		expect(
			treeValidator.check({
				content: [{ type: "text", text: "ok" }],
				structuredContent: { name: "root", children: [{ name: "leaf" }] },
			}),
		).toBe(true);
		expect(
			treeValidator.check({
				content: [{ type: "text", text: "bad" }],
				structuredContent: { name: "root", children: [{ name: 42 }] },
			}),
		).toBe(false);

		const anchorValidator = compile(
			createMcpResultSchema({
				$id: "#RootPayload",
				type: "object",
				definitions: {
					Tag: { $id: "#TagAnchor", type: "string", minLength: 2 },
					Count: { type: "number" },
				},
				properties: {
					tag: { $ref: "#TagAnchor" },
					count: { $ref: "#/definitions/Count" },
					again: { $ref: "#RootPayload" },
				},
				required: ["tag", "count"],
			}),
		);
		expect(
			anchorValidator.check({
				content: [{ type: "text", text: "ok" }],
				structuredContent: { tag: "ab", count: 3, again: { tag: "cd", count: 4 } },
			}),
		).toBe(true);
		expect(
			anchorValidator.check({
				content: [{ type: "text", text: "bad" }],
				structuredContent: { tag: "x", count: 3 },
			}),
		).toBe(false);

		for (const malformed of [
			{ $id: "#tag%2", type: "object", properties: { a: { type: "string" } }, required: ["a"] },
			{ $id: "https://x.test/s.json#%ZZ", type: "object", properties: { a: { type: "string" } }, required: ["a"] },
			{
				type: "object",
				definitions: { Bad: { $id: "#nested%2", type: "string" } },
				properties: { a: { type: "string" } },
				required: ["a"],
			},
		]) {
			const validator = compile(createMcpResultSchema(malformed));
			expect(validator.check({ content: [], structuredContent: { a: "ok" } })).toBe(true);
			expect(validator.check({ content: [], structuredContent: { a: 123 } })).toBe(false);
		}
	});
});
