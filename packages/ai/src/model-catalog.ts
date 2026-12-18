import { normalizeGoogleModel } from "./api/google-catalog.ts";
import { normalizeOpenAIModel, tagInheritedOpenAILongContextTiers } from "./api/openai-catalog.ts";
import type {
	Api,
	ClassifierApi,
	ClassifierModel,
	ImageApi,
	ImageModel,
	Model,
	ModelType,
	ProviderId,
} from "./types.ts";
import type { GEMINI_HELIUM_ID } from "./utils/gemini.ts";

export type ModelGroups = Record<string, Record<string, object>>;

type ModelKey<TGroups extends ModelGroups> = {
	[TApi in keyof TGroups]: keyof TGroups[TApi];
}[keyof TGroups] &
	string;

type KeyForType<TGroups extends ModelGroups, TType extends ModelType> = Extract<
	ModelKey<TGroups>,
	`${TType}:${string}`
>;

type ModelId<TKey extends string> = TKey extends `${ModelType}:${infer TModelId}` ? TModelId : never;

type ApiForKey<TGroups extends ModelGroups, TKey extends ModelKey<TGroups>> = {
	[TApi in keyof TGroups]: TKey extends keyof TGroups[TApi] ? TApi : never;
}[keyof TGroups];

type Gemini4To9Digit = "4" | "5" | "6" | "7" | "8" | "9";
type NonZeroDigit = "1" | "2" | "3" | Gemini4To9Digit;
type Digit = "0" | NonZeroDigit;
type IsGemini4OrLaterId<TId extends string> = Lowercase<TId> extends
	| typeof GEMINI_HELIUM_ID
	| `${string}${"-" | "/"}${typeof GEMINI_HELIUM_ID}`
	| `${string}gemini-${Gemini4To9Digit}${string}`
	| `${string}gemini-live-${Gemini4To9Digit}${string}`
	| `${string}gemini-${NonZeroDigit}${Digit}${string}`
	| `${string}gemini-live-${NonZeroDigit}${Digit}${string}`
	? true
	: false;

// Runtime normalization selects Interactions for canonical Google Gemini 4+ chat models.
type ChatCatalogApi<TApi extends Api, TProvider extends ProviderId, TId extends string> = TProvider extends "google"
	? IsGemini4OrLaterId<TId> extends true
		? TApi | "google-interactions"
		: TApi
	: TApi;

export type ChatModelCatalog<TGroups extends ModelGroups, TProvider extends ProviderId> = {
	[TKey in KeyForType<TGroups, "chat"> as ModelId<TKey>]: Model<
		ChatCatalogApi<ApiForKey<TGroups, TKey> & Api, TProvider, ModelId<TKey>>
	> & {
		id: ModelId<TKey>;
		provider: TProvider;
	};
};

export type ImageModelCatalog<TGroups extends ModelGroups, TProvider extends ProviderId> = {
	[TKey in KeyForType<TGroups, "image"> as ModelId<TKey>]: ImageModel<ApiForKey<TGroups, TKey> & ImageApi> & {
		id: ModelId<TKey>;
		provider: TProvider;
	};
};

export type ClassifierModelCatalog<TGroups extends ModelGroups, TProvider extends ProviderId> = {
	[TKey in KeyForType<TGroups, "classifier"> as ModelId<TKey>]: ClassifierModel<
		ApiForKey<TGroups, TKey> & ClassifierApi
	> & {
		id: ModelId<TKey>;
		provider: TProvider;
	};
};

const LAZY_CATALOG_SYMBOL = Symbol.for("pi.ai.lazyCatalog");

interface LazyCatalogGroups {
	readonly [LAZY_CATALOG_SYMBOL]: () => ModelGroups;
}

function getLazyGroupsLoader(groups: ModelGroups): (() => ModelGroups) | undefined {
	const candidate = (groups as Partial<LazyCatalogGroups>)[LAZY_CATALOG_SYMBOL];
	return typeof candidate === "function" ? candidate : undefined;
}

function createLazyRecord<T extends Record<string, object>>(compute: () => T): T {
	let target: T | undefined;
	const resolve = (): T => {
		target ??= compute();
		return target;
	};
	return new Proxy({} as T, {
		get(_t, prop, receiver) {
			return Reflect.get(resolve(), prop, receiver);
		},
		has(_t, prop) {
			return Reflect.has(resolve(), prop);
		},
		ownKeys() {
			return Reflect.ownKeys(resolve());
		},
		getOwnPropertyDescriptor(_t, prop) {
			const desc = Reflect.getOwnPropertyDescriptor(resolve(), prop);
			return desc ? { ...desc, configurable: true } : undefined;
		},
		getPrototypeOf() {
			return Reflect.getPrototypeOf(resolve());
		},
	});
}

function flattenModelCatalog(groups: ModelGroups, type: ModelType): Record<string, object> {
	return Object.fromEntries(
		Object.values(groups)
			.flatMap((models) => Object.values(models))
			.filter((model) => (model as { type?: unknown }).type === type)
			.map((model) => [(model as { id: string }).id, model]),
	);
}

function materializeChatModelCatalog(provider: ProviderId, groups: ModelGroups): Record<string, Model<Api>> {
	const models = flattenModelCatalog(groups, "chat") as Record<string, Model<Api>>;
	if (provider === "google") {
		for (const [id, model] of Object.entries(models)) models[id] = normalizeGoogleModel(model) as Model<Api>;
	} else if (provider === "openai") {
		for (const [id, model] of Object.entries(models)) {
			models[id] = tagInheritedOpenAILongContextTiers(normalizeOpenAIModel(model)) as Model<Api>;
		}
	} else if (provider === "openai-codex") {
		for (const [id, model] of Object.entries(models)) models[id] = normalizeOpenAIModel(model) as Model<Api>;
	}
	return models;
}

export function flattenChatModelCatalog<const TProvider extends ProviderId, const TGroups extends ModelGroups>(
	provider: TProvider,
	groups: TGroups,
): ChatModelCatalog<TGroups, TProvider> {
	const load = getLazyGroupsLoader(groups);
	if (load) {
		return createLazyRecord(() => materializeChatModelCatalog(provider, load())) as ChatModelCatalog<
			TGroups,
			TProvider
		>;
	}
	return materializeChatModelCatalog(provider, groups) as ChatModelCatalog<TGroups, TProvider>;
}

export function flattenImageModelCatalog<const TProvider extends ProviderId, const TGroups extends ModelGroups>(
	_provider: TProvider,
	groups: TGroups,
): ImageModelCatalog<TGroups, TProvider> {
	const load = getLazyGroupsLoader(groups);
	if (load) {
		return createLazyRecord(() => flattenModelCatalog(load(), "image")) as ImageModelCatalog<TGroups, TProvider>;
	}
	return flattenModelCatalog(groups, "image") as ImageModelCatalog<TGroups, TProvider>;
}

export function flattenClassifierModelCatalog<const TProvider extends ProviderId, const TGroups extends ModelGroups>(
	_provider: TProvider,
	groups: TGroups,
): ClassifierModelCatalog<TGroups, TProvider> {
	const load = getLazyGroupsLoader(groups);
	if (load) {
		return createLazyRecord(() => flattenModelCatalog(load(), "classifier")) as ClassifierModelCatalog<
			TGroups,
			TProvider
		>;
	}
	return flattenModelCatalog(groups, "classifier") as ClassifierModelCatalog<TGroups, TProvider>;
}
