/**
 * `models.*` for code mode scripts, copied from the coding agent's code mode: the model catalog, and classifier and
 * image model calls.
 *
 * The catalog functions are host globals, journaled like any global. `models.classify()` and `models.generateImages()`
 * are paid effects, so each runs as an internal tool (`callers: ["tools"]`, a reserved name, hidden from scripts'
 * tool listings): a nested durable call with its own task, live row, abort, usage accounting, and replay policy. The
 * code mode tool turns a script's call of the global into a call of that tool.
 */
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
	AnyModel,
	ClassifierContext,
	ImagesContext,
	ImagesOptions,
	Models,
	ModelType,
	ModelTypeMap,
	Usage,
} from "@earendil-works/pi-ai";
import { obj, opt, unknown } from "@earendil-works/pi-schema";
import { defineTool } from "../harness/define.ts";
import type { ToolRegistration } from "../harness/types.ts";

/** Reserved names of code mode's internal tools; they are never listed to scripts or the model. */
export const CODEMODE_INTERNAL_PREFIX = "pi.codemode.";
export const CLASSIFY_TOOL = `${CODEMODE_INTERNAL_PREFIX}models.classify`;
export const GENERATE_IMAGES_TOOL = `${CODEMODE_INTERNAL_PREFIX}models.generateImages`;

/** The global a script calls, by internal tool. */
export const MODEL_CALLS: Readonly<Record<string, string>> = {
	"models.classify": CLASSIFY_TOOL,
	"models.generateImages": GENERATE_IMAGES_TOOL,
};

/** Model docs and catalog functions, host globals of the `models` namespace. */
export const CATALOG_GLOBALS = [
	"models.docs",
	"models.getModelsOfType",
	"models.getAvailableOfType",
	"models.getModelOfType",
] as const;

/** `models.classify()` and `models.generateImages()` calls one script may have in flight; the rest wait. */
export const MAX_CONCURRENT_MODEL_CALLS = 4;

const MODEL_TYPES: ReadonlySet<string> = new Set<ModelType>(["chat", "image", "classifier"]);

type TypedModel = "classifier" | "image";

type ModelSummary = {
	readonly type: TypedModel;
	readonly provider: string;
	readonly id: string;
	readonly name: string;
	readonly input: readonly string[];
	readonly output?: readonly string[];
};

/** For hosts whose typed model catalog lists summaries and loads authorized definitions for individual requests. */
export type CodemodeModelCatalog = {
	list(type: TypedModel, provider: string | undefined, context: Context): Promise<readonly ModelSummary[]>;
	model<T extends TypedModel>(
		type: T,
		provider: string,
		id: string,
		context: Context,
	): Promise<ModelTypeMap[T] | undefined>;
};

const MODELS_DOCS = [
	"Use the models available to this conversation. All functions return promises.",
	'- `models.getModelsOfType(type, provider?)`, `models.getAvailableOfType(type, provider?)` (configured auth only), `models.getModelOfType(type, provider, id)`: the catalog; `type` is "chat", "image", or "classifier".',
	'  For example, `const [model] = await models.getAvailableOfType("classifier")` selects the first available classifier.',
	"Some hosts list summaries; use `models.getModelOfType(type, provider, id)` for a full definition.",
	'- `models.classify(model, { state: { ... }, images?: [{ type: "image", data, mimeType }], questions: { <id>: { type: "choice", instructions, criteria: { <label>: <meaning> } } | { type: "score", instructions, criteria: [<lowest level>, ..., <highest level>] } | { type: "bool", instructions, criteria: { true: <meaning>, false: <meaning> } } } })` resolves to `{ answers: { <id>: ... }, stopReason, errorMessage?, usage? }`.',
	'- `models.generateImages(model, { input: [{ type: "text", text: <prompt> }, ...optional { type: "image", data, mimeType }] }, options?)` with optional `{ aspectRatio?, size? }` resolves to `{ output: [image blocks], stopReason, errorMessage?, usage? }`; show each image with `image(block)`.',
	`At most ${MAX_CONCURRENT_MODEL_CALLS} classify/generateImages calls run at once; more wait.`,
].join("\n");

export const MODELS_DESCRIPTION =
	"`models`: model catalog, classifiers and image generation. `await models.docs()` returns usage and signatures.";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A script value in an error message: `undefined`, `a string`, `an array`, or its keys (`{ prompt }`). */
function describeValue(value: unknown): string {
	if (value === undefined || value === null) return String(value);
	if (Array.isArray(value)) return value.length === 0 ? "an empty array" : "an array";
	if (typeof value === "object") {
		const keys = Object.keys(value);
		if (keys.length === 0) return "{}";
		return `{ ${keys.slice(0, 6).join(", ")}${keys.length > 6 ? ", ..." : ""} }`;
	}
	return typeof value === "string" ? "a string" : `a ${typeof value}`;
}

/** `an image`, `a classifier`. */
function withArticle(word: string): string {
	return `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`;
}

function toModelType(value: unknown): ModelType {
	if (typeof value === "string" && MODEL_TYPES.has(value)) return value as ModelType;
	throw new Error(`Unknown model type ${JSON.stringify(value)}. Use "chat", "image", or "classifier".`);
}

function toProvider(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error("provider must be a string");
	return value;
}

/** Catalog entry for scripts. `headers` is dropped because configured headers can carry credentials. */
function toModelInfo(model: AnyModel | ModelSummary): JsonValue {
	const info: Record<string, unknown> = { ...model };
	delete info.headers;
	return JSON.parse(JSON.stringify(info)) as JsonValue;
}

/** The catalog functions: what a script's call of `name` with `args` (the argument list) resolves to. */
export async function catalogCall(
	name: string,
	args: unknown,
	models: Models,
	context: Context,
	catalog?: CodemodeModelCatalog,
): Promise<JsonValue | undefined> {
	if (name === "models.docs") return MODELS_DOCS;
	const list = Array.isArray(args) ? args : [];
	const [rawType, provider, id] = list;
	if (name === "models.getModelsOfType" || name === "models.getAvailableOfType") {
		const type = toModelType(rawType);
		const selected = toProvider(provider);
		const available = name === "models.getAvailableOfType";
		const options = context.abortSignal === undefined ? {} : { signal: context.abortSignal };
		if (catalog !== undefined && type !== "chat") {
			const rows = await catalog.list(type, selected, context);
			if (!available || rows.length === 0) return rows.map(toModelInfo);
			if (selected !== undefined) {
				return (await models.checkAuth(selected, options)) === undefined ? [] : rows.map(toModelInfo);
			}
			const providers = [...new Set(rows.map((row) => row.provider))];
			const checks = await Promise.allSettled(providers.map((providerId) => models.checkAuth(providerId, options)));
			context.abortSignal?.throwIfAborted();
			const authenticated = new Set(
				providers.filter((_, index) => {
					const check = checks[index];
					return check?.status === "fulfilled" && check.value !== undefined;
				}),
			);
			return rows.filter((row) => authenticated.has(row.provider)).map(toModelInfo);
		}
		const found = available
			? await models.getAvailableOfType(type, selected, options)
			: models.getModelsOfType(type, selected);
		return found.map(toModelInfo);
	}
	if (typeof provider !== "string" || typeof id !== "string") {
		throw new Error(
			`models.getModelOfType(type, provider, id) expects three strings, got (${list.map(describeValue).join(", ")}). The provider and the id are separate arguments, for example models.getModelOfType("classifier", "typesafe", "jev-latest").`,
		);
	}
	const type = toModelType(rawType);
	const model =
		catalog !== undefined && type !== "chat"
			? await catalog.model(type, provider, id, context)
			: models.getModelOfType(type, provider, id);
	return model === undefined ? undefined : toModelInfo(model);
}

const CLASSIFIER_CONTEXT_SHAPE =
	'{ state: { ... }, images?: [{ type: "image", data: <base64>, mimeType }], questions: { <id>: { type: "choice", instructions, criteria: { <label>: <meaning> } } | { type: "score", instructions, criteria: [<lowest level>, ..., <highest level>] } | { type: "bool", instructions, criteria: { true: <meaning>, false: <meaning> } } } }';

/** Check a script's classifier context, so mistakes fail with the expected shape instead of a provider error. */
function checkClassifierContext(context: unknown): ClassifierContext {
	const fail = (problem: string) =>
		new Error(`models.classify() ${problem}. Expected context: ${CLASSIFIER_CONTEXT_SHAPE}.`);
	if (!isRecord(context)) throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	if (!isRecord(context.state)) throw fail(`context.state must be an object, got ${describeValue(context.state)}`);
	const { images } = context;
	if (images !== undefined) {
		if (!Array.isArray(images)) throw fail(`context.images must be an array, got ${describeValue(images)}`);
		images.forEach((image: unknown, index) => {
			if (
				!isRecord(image) ||
				image.type !== "image" ||
				typeof image.data !== "string" ||
				typeof image.mimeType !== "string"
			) {
				throw fail(`context.images[${index}] must be an image block, got ${describeValue(image)}`);
			}
		});
	}
	const { questions } = context;
	if (!isRecord(questions) || Object.keys(questions).length === 0) {
		throw fail(`context.questions must map question IDs to questions, got ${describeValue(questions)}`);
	}
	const isStrings = (values: unknown[]) => values.length > 0 && values.every((value) => typeof value === "string");
	for (const [id, question] of Object.entries(questions)) {
		const at = `context.questions.${id}`;
		if (!isRecord(question)) throw fail(`${at} must be a question object, got ${describeValue(question)}`);
		if (typeof question.instructions !== "string") throw fail(`${at}.instructions must be a string`);
		const { criteria } = question;
		if (question.type === "choice") {
			if (!isRecord(criteria) || !isStrings(Object.values(criteria))) {
				throw fail(`${at} is a "choice" question, so criteria must map each label to its meaning`);
			}
		} else if (question.type === "score") {
			if (!Array.isArray(criteria) || !isStrings(criteria)) {
				throw fail(`${at} is a "score" question, so criteria must list the levels as strings, lowest first`);
			}
		} else if (question.type === "bool") {
			if (!isRecord(criteria) || typeof criteria.true !== "string" || typeof criteria.false !== "string") {
				throw fail(`${at} is a "bool" question, so criteria must be { true: string, false: string }`);
			}
		} else {
			throw fail(`${at}.type must be "choice", "score", or "bool", got ${JSON.stringify(question.type)}`);
		}
	}
	return context as unknown as ClassifierContext;
}

/** Check a script's image context, so mistakes such as `{ prompt }` fail with the expected shape. */
function checkImagesContext(context: unknown): ImagesContext {
	const fail = (problem: string) =>
		new Error(
			`models.generateImages() ${problem}. Expected context: { input: [{ type: "text", text: <prompt> }, ...optional { type: "image", data: <base64>, mimeType } references] }.`,
		);
	if (!isRecord(context)) throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	const { input } = context;
	if (!Array.isArray(input) || input.length === 0) {
		throw fail(`context.input must be a non-empty array of blocks, got ${describeValue(input)}`);
	}
	input.forEach((block: unknown, index) => {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") return;
		if (
			isRecord(block) &&
			block.type === "image" &&
			typeof block.data === "string" &&
			typeof block.mimeType === "string"
		)
			return;
		throw fail(`context.input[${index}] must be a text or image block, got ${describeValue(block)}`);
	});
	return context as unknown as ImagesContext;
}

type CodemodeImagesOptions = Pick<ImagesOptions, "aspectRatio" | "size">;

const IMAGES_OPTION_KEYS = new Set(["aspectRatio", "size"]);

/** Validate optional generation options from a script; unknown keys throw, so typos and request fields such as `apiKey` never pass silently. */
function checkImagesOptions(options: unknown): CodemodeImagesOptions | undefined {
	if (options === undefined || options === null) return undefined;
	const fail = (problem: string) =>
		new Error(`models.generateImages() ${problem}. Expected options: { aspectRatio?, size? }.`);
	if (!isRecord(options)) {
		throw fail(`expects an options object as its third argument, got ${describeValue(options)}`);
	}
	const unknownKey = Object.keys(options).find((key) => !IMAGES_OPTION_KEYS.has(key));
	if (unknownKey !== undefined) throw fail(`does not accept options.${unknownKey}`);
	const checked: CodemodeImagesOptions = {};
	if (options.aspectRatio !== undefined) {
		if (typeof options.aspectRatio !== "string" || options.aspectRatio.trim().length === 0) {
			throw fail(`options.aspectRatio must be a non-empty string, got ${describeValue(options.aspectRatio)}`);
		}
		checked.aspectRatio = options.aspectRatio.trim();
	}
	if (options.size !== undefined) {
		if (typeof options.size !== "string" || options.size.trim().length === 0) {
			throw fail(`options.size must be a non-empty string, got ${describeValue(options.size)}`);
		}
		checked.size = options.size.trim();
	}
	return Object.keys(checked).length > 0 ? checked : undefined;
}

/**
 * Resolve the script's model by provider and id only, so a script-supplied baseUrl or headers never receive the
 * credentials, with errors that say what to do.
 */
async function resolveModel<TType extends TypedModel>(
	name: string,
	type: TType,
	model: unknown,
	models: Models,
	context: Context,
	catalog?: CodemodeModelCatalog,
): Promise<ModelTypeMap[TType]> {
	const listHint = `List the ${type} models you can use with models.getAvailableOfType("${type}").`;
	if (!isRecord(model) || typeof model.provider !== "string" || typeof model.id !== "string") {
		const undefinedHint =
			model === undefined || model === null
				? " models.getModelOfType() returns undefined for an unknown provider or id."
				: "";
		throw new Error(
			`${name}() expects ${withArticle(type)} model as its first argument, got ${describeValue(model)}.${undefinedHint} ${listHint}`,
		);
	}
	const { provider, id } = model;
	const resolved =
		catalog === undefined
			? models.getModelOfType(type, provider, id)
			: await catalog.model(type, provider, id, context);
	if (resolved !== undefined) return resolved;
	const actualType = [...MODEL_TYPES].find(
		(other) => other !== type && models.getModelOfType(other as ModelType, provider, id) !== undefined,
	);
	throw new Error(
		actualType
			? `"${provider}/${id}" is ${withArticle(actualType)} model, not ${withArticle(type)} model. ${listHint}`
			: `Unknown ${type} model "${provider}/${id}". ${listHint}`,
	);
}

const ModelCallParameters = obj({ model: unknown(), context: unknown(), options: opt(unknown()) }, { open: true });

/** The result of a model call as the tool returns it: the whole result for the script, usage counted by the Harness. */
function modelResult(
	label: string,
	result: { stopReason: string; errorMessage?: string; usage?: Usage },
	value: unknown,
) {
	const ok = result.stopReason === "stop";
	return {
		output: [
			{
				type: "text" as const,
				text: ok ? `${label} done` : `${label} ${result.stopReason}: ${result.errorMessage ?? ""}`,
			},
		],
		structuredOutput: JSON.parse(JSON.stringify(value)) as JsonValue,
		...(ok ? {} : { isError: true }),
		...(result.usage === undefined ? {} : { usage: result.usage }),
	};
}

/** The internal tools behind `models.classify()` and `models.generateImages()`. */
export function createModelTools(modelCatalog?: () => CodemodeModelCatalog | undefined): ToolRegistration[] {
	const classify = defineTool({
		name: CLASSIFY_TOOL,
		description: "models.classify() of code mode scripts.",
		parameters: ModelCallParameters,
		structuredOutputSchema: unknown(),
		callers: ["tools"],
		execute: async (args, api, context) => {
			const checked = checkClassifierContext(args.context);
			const model = await resolveModel(
				"models.classify",
				"classifier",
				args.model,
				api.models,
				context,
				modelCatalog?.(),
			);
			const result = await api.models.classify(model, checked, {
				telemetry: context.telemetry,
				...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
			});
			return modelResult(`classify ${model.provider}/${model.id}`, result, result);
		},
	});
	const generateImages = defineTool({
		name: GENERATE_IMAGES_TOOL,
		description: "models.generateImages() of code mode scripts.",
		parameters: ModelCallParameters,
		structuredOutputSchema: unknown(),
		callers: ["tools"],
		execute: async (args, api, context) => {
			const checked = checkImagesContext(args.context);
			const options = checkImagesOptions(args.options);
			const model = await resolveModel(
				"models.generateImages",
				"image",
				args.model,
				api.models,
				context,
				modelCatalog?.(),
			);
			const result = await api.models.generateImages(model, checked, {
				...(options ?? {}),
				telemetry: context.telemetry,
				...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
			});
			return modelResult(`generateImages ${model.provider}/${model.id}`, result, result);
		},
	});
	return [classify as unknown as ToolRegistration, generateImages as unknown as ToolRegistration];
}
