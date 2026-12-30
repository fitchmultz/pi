import { stripBom } from "../../utils/text.ts";
import type { ThemeColorValue as ColorValue, ValidatedThemeJson as ThemeJson } from "./theme-schema.ts";
import {
	COLOR_VALUE_MAX,
	COLOR_VALUE_MIN,
	invalidThemeNameError,
	isInvalidThemeName,
	THEME_TOKEN_NAMES,
	THEME_TOKENS,
	type ThemeColorValues,
	type ThemeTokenDescriptor,
} from "./theme-tokens.ts";

export type ThemeJsonValidator = (label: string, json: unknown) => ThemeJson;

let themeJsonValidator: ThemeJsonValidator | undefined;

/**
 * Install full theme validation. Without it, built-in themes and other documents use the lightweight
 * parser below, which keeps typebox out of presentations that do not need it.
 */
export function setThemeJsonValidator(validator: ThemeJsonValidator): void {
	themeJsonValidator = validator;
}

type ThemeExportSection = NonNullable<ThemeJson["export"]>;

const ALLOWED_TOP_LEVEL_KEYS = new Set(["$schema", "name", "appearance", "vars", "colors", "export"]);
const ALLOWED_EXPORT_KEYS = new Set(["pageBg", "cardBg", "infoBg"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isColorValue(value: unknown): value is ColorValue {
	return (
		typeof value === "string" ||
		(typeof value === "number" && Number.isInteger(value) && value >= COLOR_VALUE_MIN && value <= COLOR_VALUE_MAX)
	);
}

function assertAllowedKeys(
	label: string,
	section: string,
	value: Record<string, unknown>,
	allowed: ReadonlySet<string>,
): void {
	for (const key of Object.keys(value)) {
		if (!allowed.has(key)) {
			throw new Error(`Invalid theme "${label}": unexpected property "${section}${key}".`);
		}
	}
}

function defineDataProperty<T>(target: Record<string, T>, key: string, value: T): void {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function parseVarsSection(label: string, value: unknown): Record<string, ColorValue> {
	if (!isPlainObject(value)) {
		throw new Error(`Invalid theme "${label}": expected "vars" to be an object.`);
	}
	const result: Record<string, ColorValue> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (!isColorValue(entry)) {
			throw new Error(`Invalid theme "${label}": expected "vars.${key}" to be a string or 0-255 integer.`);
		}
		defineDataProperty(result, key, entry);
	}
	return result;
}

function parseOptionalExportColor(
	label: string,
	value: Record<string, unknown>,
	key: "pageBg" | "cardBg" | "infoBg",
): ColorValue | undefined {
	if (!Object.hasOwn(value, key) || value[key] === undefined) {
		return undefined;
	}
	const entry = value[key];
	if (!isColorValue(entry)) {
		throw new Error(`Invalid theme "${label}": expected "export.${key}" to be a string or 0-255 integer.`);
	}
	return entry;
}

function parseExportSection(label: string, value: unknown): ThemeExportSection {
	if (!isPlainObject(value)) {
		throw new Error(`Invalid theme "${label}": expected "export" to be an object.`);
	}
	assertAllowedKeys(label, "export.", value, ALLOWED_EXPORT_KEYS);
	const pageBg = parseOptionalExportColor(label, value, "pageBg");
	const cardBg = parseOptionalExportColor(label, value, "cardBg");
	const infoBg = parseOptionalExportColor(label, value, "infoBg");
	return {
		...(pageBg !== undefined ? { pageBg } : {}),
		...(cardBg !== undefined ? { cardBg } : {}),
		...(infoBg !== undefined ? { infoBg } : {}),
	};
}

function parseThemeColorsObject(label: string, value: unknown): ThemeColorValues<ColorValue> {
	if (!isPlainObject(value)) {
		throw new Error(`Invalid theme "${label}": expected "colors" to be an object.`);
	}
	const allowed = new Set<string>(THEME_TOKEN_NAMES);
	assertAllowedKeys(label, "colors.", value, allowed);
	const colors: Partial<Record<(typeof THEME_TOKEN_NAMES)[number], ColorValue>> = {};
	for (const token of THEME_TOKEN_NAMES) {
		const descriptor: ThemeTokenDescriptor = THEME_TOKENS[token];
		if (!Object.hasOwn(value, token) || value[token] === undefined) {
			if (descriptor.fallback === undefined) {
				throw new Error(`Invalid theme "${label}": missing required color token "${token}".`);
			}
			continue;
		}
		const entry = value[token];
		if (!isColorValue(entry)) {
			throw new Error(`Invalid theme "${label}": expected "colors.${token}" to be a string or 0-255 integer.`);
		}
		defineDataProperty(colors, token, entry);
	}
	if (!hasRequiredThemeColors(colors)) {
		throw new Error(`Invalid theme "${label}": missing required color tokens.`);
	}
	return colors;
}

function hasRequiredThemeColors(
	colors: Partial<Record<(typeof THEME_TOKEN_NAMES)[number], ColorValue>>,
): colors is ThemeColorValues<ColorValue> {
	return THEME_TOKEN_NAMES.every((token) => {
		const descriptor: ThemeTokenDescriptor = THEME_TOKENS[token];
		return descriptor.fallback !== undefined || Object.hasOwn(colors, token);
	});
}

function parseAppearance(label: string, json: Record<string, unknown>): ThemeJson["appearance"] {
	if (!Object.hasOwn(json, "appearance") || json.appearance === undefined) {
		return undefined;
	}
	if (json.appearance === "dark" || json.appearance === "light") {
		return json.appearance;
	}
	throw new Error(`Invalid theme "${label}": expected "appearance" to be "dark" or "light".`);
}

function parseSchemaField(label: string, json: Record<string, unknown>): string | undefined {
	if (!Object.hasOwn(json, "$schema") || json.$schema === undefined) {
		return undefined;
	}
	if (typeof json.$schema === "string") {
		return json.$schema;
	}
	throw new Error(`Invalid theme "${label}": expected "$schema" to be a string.`);
}

/**
 * Zero-typebox boundary parser paired with `theme-schema.ts` so presentations that only load
 * built-in themes avoid importing `typebox` (~17 MB module graph). Shares `THEME_TOKENS` and
 * `COLOR_VALUE_MIN`/`COLOR_VALUE_MAX` and matches `ThemeJsonSchema` (including top-level
 * `additionalProperties: false`) when `setThemeJsonValidator()` has not been installed.
 */
function parseThemeJsonShape(label: string, json: unknown): ThemeJson {
	if (isInvalidThemeName(json)) {
		throw invalidThemeNameError(json.name);
	}
	if (!isPlainObject(json) || !Object.hasOwn(json, "colors")) {
		throw new Error(`Invalid theme "${label}": expected an object with a "colors" map.`);
	}
	assertAllowedKeys(label, "", json, ALLOWED_TOP_LEVEL_KEYS);
	if (typeof json.name !== "string" || json.name === "") {
		throw new Error(`Invalid theme "${label}": expected a non-empty string "name".`);
	}
	const schema = parseSchemaField(label, json);
	const appearance = parseAppearance(label, json);
	return {
		...(schema !== undefined ? { $schema: schema } : {}),
		name: json.name,
		...(appearance !== undefined ? { appearance } : {}),
		...(json.vars !== undefined ? { vars: parseVarsSection(label, json.vars) } : {}),
		colors: parseThemeColorsObject(label, json.colors),
		...(json.export !== undefined ? { export: parseExportSection(label, json.export) } : {}),
	};
}

function parseThemeJson(label: string, json: unknown): ThemeJson {
	if (themeJsonValidator) {
		return themeJsonValidator(label, json);
	}
	return parseThemeJsonShape(label, json);
}

export function parseThemeJsonContent(label: string, content: string): ThemeJson {
	let json: unknown;
	try {
		json = JSON.parse(stripBom(content));
	} catch (error) {
		throw new Error(`Failed to parse theme ${label}: ${String(error)}`, { cause: error });
	}
	return parseThemeJson(label, json);
}
