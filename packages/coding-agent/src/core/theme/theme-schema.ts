/**
 * Theme JSON validation, kept out of `theme.ts` on purpose.
 *
 * Validating user-authored theme files needs typebox, which costs ~17 MB of module graph to import.
 * Palette lookup does not, so a presentation that only uses built-in themes should never pay for it.
 * `main.ts` installs this validator before runtime resource loading; other consumers can opt in with
 * `setThemeJsonValidator()`. Built-in themes do not need validation.
 */

import { type Static, type TProperties, Type } from "typebox";
import { Compile } from "typebox/compile";
import {
	COLOR_VALUE_MAX,
	COLOR_VALUE_MIN,
	invalidThemeNameError,
	isInvalidThemeName,
	THEME_TOKENS,
	type ThemeColorValues,
	type ThemeTokenDescriptors,
} from "./theme-tokens.ts";

function colorValue(description?: string) {
	return Type.Union(
		[
			Type.String({
				description:
					"Hex color (#RGB or #RRGGBB), OKLCH or OKHSL color, variable reference, or empty string for terminal default",
			}),
			Type.Integer({
				minimum: COLOR_VALUE_MIN,
				maximum: COLOR_VALUE_MAX,
				description: "256-color palette index (0-255)",
			}),
		],
		description !== undefined && description !== "" ? { description } : {},
	);
}

export const ColorValueSchema = colorValue();

export type ThemeColorValue = Static<typeof ColorValueSchema>;

function themeTokenProperties(tokens: ThemeTokenDescriptors): TProperties {
	const properties: TProperties = {};
	for (const [name, descriptor] of Object.entries(tokens)) {
		const schema = colorValue(descriptor.description);
		properties[name] = descriptor.fallback === undefined ? schema : Type.Optional(schema);
	}
	return properties;
}

const ThemeColorsSchema = Type.Unsafe<ThemeColorValues<ThemeColorValue>>(
	Type.Object(themeTokenProperties(THEME_TOKENS), {
		description:
			"Theme color definitions (scrollbar, thinkingMax, and search highlight colors are optional and use compatible fallbacks)",
		additionalProperties: false,
	}),
);

export const ThemeJsonSchema = Type.Object(
	{
		$schema: Type.Optional(Type.String({ description: "JSON schema reference" })),
		name: Type.String({
			pattern: "^[^/]+$",
			description:
				"Theme name. Must not contain '/' because it is reserved for automatic light/dark theme settings.",
		}),
		appearance: Type.Optional(
			Type.Union([Type.Literal("dark"), Type.Literal("light")], {
				description: "Background the theme is designed for. Detected from the theme colors when omitted.",
			}),
		),
		vars: Type.Optional(
			Type.Record(Type.String(), ColorValueSchema, {
				description: "Reusable color variables",
			}),
		),
		colors: ThemeColorsSchema,
		export: Type.Optional(
			Type.Object(
				{
					pageBg: Type.Optional(colorValue("Page background color")),
					cardBg: Type.Optional(colorValue("Card/container background color")),
					infoBg: Type.Optional(colorValue("Info sections background (system prompt, notices)")),
				},
				{
					description: "Optional colors for HTML export (defaults derived from userMessageBg if not specified)",
					additionalProperties: false,
				},
			),
		),
	},
	{
		title: "Pi Coding Agent Theme",
		description: "Theme schema for Pi coding agent",
		additionalProperties: false,
	},
);

const compiledThemeSchema = Compile(ThemeJsonSchema);

export type ValidatedThemeJson = Static<typeof ThemeJsonSchema>;

function addRequiredProperties(missingColors: Set<string>, params: { requiredProperties?: string[] }): void {
	for (const requiredProperty of params.requiredProperties ?? []) {
		missingColors.add(requiredProperty);
	}
}

function formatThemeValidationError(label: string, errors: ReturnType<typeof compiledThemeSchema.Errors>): string {
	const missingColors = new Set<string>();
	const otherErrors: string[] = [];

	for (const error of errors) {
		if (error.keyword === "required" && error.instancePath === "/colors") {
			addRequiredProperties(missingColors, error.params);
			continue;
		}
		const path = error.instancePath === "" ? "/" : error.instancePath;
		otherErrors.push(`  - ${path}: ${error.message}`);
	}

	let errorMessage = `Invalid theme "${label}":\n`;
	if (missingColors.size > 0) {
		errorMessage += "\nMissing required color tokens:\n";
		errorMessage += Array.from(missingColors)
			.sort()
			.map((color) => `  - ${color}`)
			.join("\n");
		errorMessage += '\n\nPlease add these colors to your theme\'s "colors" object.';
		errorMessage += "\nSee the built-in themes (dark.json, light.json) for reference values.";
	}
	if (otherErrors.length > 0) {
		errorMessage += `\n\nOther errors:\n${otherErrors.join("\n")}`;
	}
	return errorMessage;
}

/** Validate one theme document, throwing a message that names the offending tokens. */
export function validateThemeJson(label: string, json: unknown): ValidatedThemeJson {
	if (isInvalidThemeName(json)) {
		throw invalidThemeNameError(json.name);
	}

	if (!compiledThemeSchema.Check(json)) {
		throw new Error(formatThemeValidationError(label, compiledThemeSchema.Errors(json)));
	}

	return json;
}
