import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	backgroundAnsi,
	type Color,
	colorToHex,
	colorToOklch,
	foregroundAnsi,
	getTerminalColorMode,
	indexedColor,
	mixColors,
	parseColor,
	type RgbColor,
	rgbColor,
	styleTextWithAnsi,
	type TerminalColorMode,
	type TerminalColors,
	type TextAttributes,
} from "@earendil-works/pi-tui/primitives";
import chalk from "chalk";
import { getCustomThemesDir, getThemesDir } from "../../config.ts";
import { closeWatcher, watchWithErrorHandler } from "../../utils/fs-watch.ts";
import { stripBom } from "../../utils/text.ts";
import type { SourceInfo } from "../source-info.ts";
import { generateSystemThemeColors, SYSTEM_THEME_NAME, terminalAppearance } from "./system-theme.ts";
import {
	asThemeColor,
	asThemeToken,
	COLOR_VALUE_MAX,
	COLOR_VALUE_MIN,
	createThemeBgRecord,
	createThemeColorRecord,
	createThemeTokenRecord,
	invalidThemeNameError,
	isInvalidThemeName,
	type ResolvedThemeColorValues,
	THEME_BG_NAMES,
	THEME_COLOR_NAMES,
	THEME_TOKEN_NAMES,
	THEME_TOKENS,
	type ThemeBg,
	type ThemeColor,
	type ThemeColorValues,
	type ThemeToken,
	type ThemeTokenDescriptor,
} from "./theme-tokens.ts";

export { SYSTEM_THEME_NAME } from "./system-theme.ts";

// ============================================================================
// Types & Schema
// ============================================================================

/** The schema that validates this shape lives in `theme-schema.ts`; importing the type is free. */
import type { ThemeColorValue as ColorValue, ValidatedThemeJson as ThemeJson } from "./theme-schema.ts";

export type { ValidatedThemeJson as ThemeJson } from "./theme-schema.ts";
export type { ThemeBg, ThemeColor, ThemeToken } from "./theme-tokens.ts";

/**
 * Tokens are only accepted in their own slot, because "" (terminal default) means the default foreground
 * or background depending on the slot. Use `theme.colors[token]` to use a token's color in the other slot.
 */
export interface ThemeStyle extends TextAttributes {
	fg?: ThemeColor | Color;
	bg?: ThemeBg | Color;
}

export type ThemeJsonValidator = (label: string, json: unknown) => ThemeJson;

let themeJsonValidator: ThemeJsonValidator | undefined;

/**
 * Install full theme validation. Without it, documents are accepted as-is, which is what built-in
 * themes already do: validating user-authored JSON needs typebox, and a presentation that only uses
 * built-in themes should not pay ~17 MB of module graph for it.
 */
export function setThemeJsonValidator(validator: ThemeJsonValidator): void {
	themeJsonValidator = validator;
}

// ============================================================================
// Color Utilities
// ============================================================================

function resolveVarRefs(
	value: ColorValue,
	vars: Record<string, ColorValue>,
	visited = new Set<string>(),
): string | number {
	if (typeof value === "number" || value === "" || value.startsWith("#") || /^ok(lch|hsl)\(/i.test(value)) {
		return value;
	}
	if (visited.has(value)) {
		throw new Error(`Circular variable reference detected: ${value}`);
	}
	if (!Object.hasOwn(vars, value)) {
		throw new Error(`Variable reference not found: ${value}`);
	}
	visited.add(value);
	return resolveVarRefs(vars[value], vars, visited);
}

function fallbackTokenFor(token: ThemeToken): ThemeToken {
	const descriptor: ThemeTokenDescriptor = THEME_TOKENS[token];
	if (descriptor.fallback === undefined) {
		throw new Error(`Theme token ${token} has no value`);
	}
	const fallbackToken = asThemeToken(descriptor.fallback);
	if (fallbackToken === undefined) {
		throw new Error(`Theme token ${token} has unresolved fallback ${descriptor.fallback}`);
	}
	return fallbackToken;
}

function resolveThemeColors(
	colors: ThemeColorValues<ColorValue>,
	vars: Record<string, ColorValue> = {},
): ResolvedThemeColorValues<string | number> {
	return createThemeTokenRecord<string | number>((token) => {
		const value = colors[token];
		if (value !== undefined) {
			return resolveVarRefs(value, vars);
		}
		const fallbackToken = fallbackTokenFor(token);
		const fallbackValue = colors[fallbackToken];
		if (fallbackValue === undefined) {
			throw new Error(`Theme token ${token} has unresolved fallback ${fallbackToken}`);
		}
		return resolveVarRefs(fallbackValue, vars);
	});
}

function withThemeTokenFallbacks<Value>(values: ThemeColorValues<Value>): ResolvedThemeColorValues<Value> {
	return createThemeTokenRecord<Value>((token) => {
		const value = values[token];
		if (value !== undefined) {
			return value;
		}
		const fallbackToken = fallbackTokenFor(token);
		const fallbackValue = values[fallbackToken];
		if (fallbackValue === undefined) {
			throw new Error(`Theme token ${token} has unresolved fallback ${fallbackToken}`);
		}
		return fallbackValue;
	});
}

// ============================================================================
// Appearance & Terminal Default Colors
// ============================================================================

/** The background a theme is designed for. */
export type ThemeAppearance = TerminalTheme;

// The terminal's reported colors. Replaced (never mutated) on update, so themes can cache resolved colors
// by identity.
let terminalColors: TerminalColors = {};
// While the terminal color query is in flight, the system theme renders in grayscale.
let terminalColorsPending = false;
// The terminal's last light/dark report (mode 2031). Only used while it has not reported a background.
let terminalColorScheme: TerminalTheme | undefined;

/**
 * Record the terminal's reported colors. Themes use the default colors for tokens set to "" (terminal
 * default); the system theme is generated from all of them. Ends the pending state.
 */
export function setTerminalColors(colors: TerminalColors): void {
	terminalColors = { ...colors };
	terminalColorsPending = false;
}

/** Record the terminal's light/dark report, the fallback for terminals that do not report their background. */
export function setTerminalColorScheme(scheme: TerminalTheme | undefined): void {
	terminalColorScheme = scheme;
}

/** Render the system theme in grayscale until `setTerminalColors()` reports the terminal's colors. */
export function markTerminalColorsPending(): void {
	terminalColorsPending = true;
}

/** Assumed terminal default colors when the terminal does not report them. */
const GUESSED_DEFAULT_COLORS: Record<ThemeAppearance, { foreground: Color; background: Color }> = {
	dark: { foreground: parseColor("#e5e5e7"), background: parseColor("#000000") },
	light: { foreground: parseColor("#000000"), background: parseColor("#ffffff") },
};

function averageLightness(colors: Color[]): number | undefined {
	// Palette colors 0-15 follow the user's terminal palette, so they say nothing about the theme.
	const fixed = colors.filter((color) => color.kind !== "indexed" || color.index >= 16);
	if (fixed.length === 0) {
		return undefined;
	}
	return fixed.reduce((sum, color) => sum + colorToOklch(color).l, 0) / fixed.length;
}

/** Detect the background a theme is designed for from the lightness of its own colors. */
function detectAppearance(foregrounds: Color[], backgrounds: Color[]): ThemeAppearance | undefined {
	const fg = averageLightness(foregrounds);
	const bg = averageLightness(backgrounds);
	if (fg !== undefined && bg !== undefined) {
		return bg < fg ? "dark" : "light";
	}
	if (bg !== undefined) {
		return bg < 0.5 ? "dark" : "light";
	}
	if (fg !== undefined) {
		return fg > 0.5 ? "dark" : "light";
	}
	return undefined;
}

// ============================================================================
// Theme Class
// ============================================================================

export class Theme {
	readonly name?: string;
	readonly sourcePath?: string;
	sourceInfo?: SourceInfo;
	private readonly mode: TerminalColorMode;
	// Precomputed escape sequences keep fg()/bg() on the render hot path to a lookup and concat.
	private readonly fgAnsi = new Map<ThemeColor, string>();
	private readonly bgAnsi = new Map<ThemeBg, string>();
	// Tokens set to "" have no color of their own; `colors` fills them from the terminal defaults.
	private readonly concreteColors: Partial<Record<ThemeToken, Color>> = {};
	private readonly defaultBackgroundTokens = new Set<ThemeToken>();
	// Foreground tokens rendered faint (SGR 2) on top of their color.
	private readonly dimTokens: ReadonlySet<ThemeColor>;
	private readonly ownAppearance: ThemeAppearance | undefined;
	private resolvedColors: { terminal: TerminalColors; colors: Readonly<Record<ThemeToken, Color>> } | undefined;

	constructor(
		fgColors: Pick<ThemeColorValues<string | number>, ThemeColor>,
		bgColors: Pick<ThemeColorValues<string | number>, ThemeBg>,
		mode: TerminalColorMode,
		options: {
			name?: string;
			sourcePath?: string;
			sourceInfo?: SourceInfo;
			appearance?: ThemeAppearance;
			/** Foreground tokens to render faint (SGR 2). */
			dim?: readonly ThemeColor[];
		} = {},
	) {
		this.name = options.name;
		this.sourcePath = options.sourcePath;
		this.sourceInfo = options.sourceInfo;
		this.mode = mode;
		this.dimTokens = new Set(options.dim);
		const { fgColors: foregrounds, bgColors: backgrounds } = splitThemeColors(
			withThemeTokenFallbacks({ ...fgColors, ...bgColors }),
		);
		const concreteForegrounds: Color[] = [];
		const concreteBackgrounds: Color[] = [];
		// Returns the escape sequence for the token's own slot.
		const addToken = (token: ThemeToken, value: string | number, isBackground: boolean): string => {
			if (value === "") {
				if (isBackground) {
					this.defaultBackgroundTokens.add(token);
				}
				return isBackground ? "\x1b[49m" : "\x1b[39m";
			}
			const color = parseColor(value);
			this.concreteColors[token] = color;
			(isBackground ? concreteBackgrounds : concreteForegrounds).push(color);
			return isBackground ? backgroundAnsi(color, mode) : foregroundAnsi(color, mode);
		};
		for (const token of THEME_COLOR_NAMES) {
			this.fgAnsi.set(token, addToken(token, foregrounds[token], false));
		}
		for (const token of THEME_BG_NAMES) {
			this.bgAnsi.set(token, addToken(token, backgrounds[token], true));
		}
		this.ownAppearance = options.appearance ?? detectAppearance(concreteForegrounds, concreteBackgrounds);
	}

	/**
	 * The background the theme is designed for: declared in the theme JSON, detected from its colors,
	 * or, for themes without usable colors, the terminal's appearance.
	 */
	get appearance(): ThemeAppearance {
		return this.ownAppearance ?? getTerminalTheme();
	}

	/**
	 * Concrete colors for all tokens. Tokens set to "" (terminal default) use the terminal's reported
	 * default colors, or a guess based on `appearance` when the terminal did not report them. Faint
	 * tokens are approximated by mixing their color toward the background.
	 */
	get colors(): Readonly<Record<ThemeToken, Color>> {
		const terminal = terminalColors;
		if (this.resolvedColors?.terminal !== terminal) {
			const guess = GUESSED_DEFAULT_COLORS[this.appearance];
			const toColor = (rgb: RgbColor | undefined, fallback: Color) =>
				rgb ? rgbColor(rgb.r, rgb.g, rgb.b) : fallback;
			const foreground = toColor(terminal.foreground, guess.foreground);
			const background = toColor(terminal.background, guess.background);
			const colors = createThemeTokenRecord<Color>((token) => {
				const base =
					this.concreteColors[token] ?? (this.defaultBackgroundTokens.has(token) ? background : foreground);
				const colorToken = asThemeColor(token);
				return colorToken !== undefined && this.dimTokens.has(colorToken) ? mixColors(base, background, 0.4) : base;
			});
			this.resolvedColors = { terminal, colors: Object.freeze(colors) };
		}
		return this.resolvedColors.colors;
	}

	style(text: string, options: ThemeStyle): string {
		const { fg, bg } = options;
		const resolvedOptions = typeof fg === "string" && this.dimTokens.has(fg) ? { ...options, dim: true } : options;
		let fgAnsi: string | undefined;
		if (typeof fg === "string") {
			fgAnsi = this.tokenAnsi(this.fgAnsi, fg);
		} else if (fg !== undefined) {
			fgAnsi = foregroundAnsi(fg, this.mode);
		}
		let bgAnsi: string | undefined;
		if (typeof bg === "string") {
			bgAnsi = this.tokenAnsi(this.bgAnsi, bg);
		} else if (bg !== undefined) {
			bgAnsi = backgroundAnsi(bg, this.mode);
		}
		return styleTextWithAnsi(text, fgAnsi, bgAnsi, resolvedOptions);
	}

	fg(color: ThemeColor, text: string): string {
		const ansi = this.tokenAnsi(this.fgAnsi, color);
		if (this.dimTokens.has(color)) {
			return `${ansi}\x1b[2m${text}\x1b[22;39m`;
		}
		return `${ansi}${text}\x1b[39m`;
	}

	bg(color: ThemeBg, text: string): string {
		const ansi = this.tokenAnsi(this.bgAnsi, color);
		return `${ansi}${text}\x1b[49m`;
	}

	private tokenAnsi<T extends ThemeToken>(ansi: Map<T, string>, token: T): string {
		const value = ansi.get(token);
		if (value === undefined) {
			throw new Error(`Unknown theme color: ${token}`);
		}
		return value;
	}

	bold(text: string): string {
		return chalk.bold(text);
	}

	italic(text: string): string {
		return chalk.italic(text);
	}

	underline(text: string): string {
		return chalk.underline(text);
	}

	inverse(text: string): string {
		return chalk.inverse(text);
	}

	strikethrough(text: string): string {
		return chalk.strikethrough(text);
	}

	/** Opening escape sequence for a foreground token. Faint tokens include SGR 2, which `\x1b[22m` closes. */
	getFgAnsi(color: ThemeColor): string {
		const ansi = this.tokenAnsi(this.fgAnsi, color);
		return this.dimTokens.has(color) ? `${ansi}\x1b[2m` : ansi;
	}

	getBgAnsi(color: ThemeBg): string {
		return this.tokenAnsi(this.bgAnsi, color);
	}

	getColorMode(): TerminalColorMode {
		return this.mode;
	}

	getThinkingBorderColor(level: ThinkingLevel): (str: string) => string {
		// Map thinking levels to dedicated theme colors
		switch (level) {
			case "off":
				return (str: string) => this.fg("thinkingOff", str);
			case "minimal":
				return (str: string) => this.fg("thinkingMinimal", str);
			case "low":
				return (str: string) => this.fg("thinkingLow", str);
			case "medium":
				return (str: string) => this.fg("thinkingMedium", str);
			case "high":
				return (str: string) => this.fg("thinkingHigh", str);
			case "xhigh":
				return (str: string) => this.fg("thinkingXhigh", str);
			case "max":
				return (str: string) => this.fg("thinkingMax", str);
			default:
				return (str: string) => this.fg("thinkingOff", str);
		}
	}

	getBashModeBorderColor(): (str: string) => string {
		return (str: string) => this.fg("bashMode", str);
	}
}

// ============================================================================
// Theme Loading
// ============================================================================

let BUILTIN_THEMES: Record<string, ThemeJson> | undefined;

function getBuiltinThemes(): Record<string, ThemeJson> {
	if (!BUILTIN_THEMES) {
		const themesDir = getThemesDir();
		const darkPath = path.join(themesDir, "dark.json");
		const lightPath = path.join(themesDir, "light.json");
		BUILTIN_THEMES = {
			dark: parseThemeJsonContent(darkPath, fs.readFileSync(darkPath, "utf-8")),
			light: parseThemeJsonContent(lightPath, fs.readFileSync(lightPath, "utf-8")),
		};
	}
	return BUILTIN_THEMES;
}

export function getAvailableThemes(): string[] {
	return getAvailableThemesWithPaths().map(({ name }) => name);
}

export interface ThemeInfo {
	name: string;
	path: string | undefined;
}

export function getAvailableThemesWithPaths(): ThemeInfo[] {
	const themesDir = getThemesDir();
	const result: ThemeInfo[] = [];
	const seen = new Set<string>();
	const addTheme = (themeInfo: ThemeInfo) => {
		if (seen.has(themeInfo.name)) {
			return;
		}
		seen.add(themeInfo.name);
		result.push(themeInfo);
	};

	// Built-in themes. The system theme is generated, so it has no file.
	addTheme({ name: SYSTEM_THEME_NAME, path: undefined });
	for (const name of Object.keys(getBuiltinThemes())) {
		addTheme({ name, path: path.join(themesDir, `${name}.json`) });
	}

	// Custom themes
	for (const themeInfo of getCustomThemeInfos()) {
		addTheme(themeInfo);
	}

	for (const [name, theme] of registeredThemes.entries()) {
		addTheme({ name, path: theme.sourcePath });
	}

	// The system theme comes first: it is the default and adapts to every terminal.
	return result.sort((a, b) => {
		if (a.name === SYSTEM_THEME_NAME) {
			return -1;
		}
		if (b.name === SYSTEM_THEME_NAME) {
			return 1;
		}
		return a.name.localeCompare(b.name);
	});
}

function getCustomThemeInfos(): ThemeInfo[] {
	const customThemesDir = getCustomThemesDir();
	const result: ThemeInfo[] = [];
	if (!fs.existsSync(customThemesDir)) {
		return result;
	}

	for (const file of fs.readdirSync(customThemesDir)) {
		if (!file.endsWith(".json")) {
			continue;
		}
		const themePath = path.join(customThemesDir, file);
		try {
			const customTheme = loadThemeFromPath(themePath);
			if (customTheme.name !== undefined && customTheme.name !== "") {
				result.push({ name: customTheme.name, path: themePath });
			}
		} catch {
			// Invalid themes are ignored here; the resource loader reports them
			// during normal startup/reload.
		}
	}
	return result;
}

function assertThemeNameIsValid(name: string): void {
	if (name.includes("/")) {
		throw invalidThemeNameError(name);
	}
}

interface ThemeExportSection {
	pageBg?: ColorValue;
	cardBg?: ColorValue;
	infoBg?: ColorValue;
}

interface ParsedThemeJson {
	$schema?: string;
	name: string;
	appearance?: ThemeAppearance;
	vars?: Record<string, ColorValue>;
	colors: ThemeColorValues<ColorValue>;
	export?: ThemeExportSection;
}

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

function parseAppearance(label: string, json: Record<string, unknown>): ThemeAppearance | undefined {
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
function parseThemeJsonShape(label: string, json: unknown): ParsedThemeJson {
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

function parseThemeJsonContent(label: string, content: string): ThemeJson {
	let json: unknown;
	try {
		json = JSON.parse(stripBom(content));
	} catch (error) {
		throw new Error(`Failed to parse theme ${label}: ${String(error)}`, { cause: error });
	}
	return parseThemeJson(label, json);
}

function loadThemeJson(name: string): ThemeJson {
	const builtinThemes = getBuiltinThemes();
	if (Object.hasOwn(builtinThemes, name)) {
		return builtinThemes[name];
	}
	const registeredTheme = registeredThemes.get(name);
	if (registeredTheme?.sourcePath !== undefined && registeredTheme.sourcePath !== "") {
		const content = fs.readFileSync(registeredTheme.sourcePath, "utf-8");
		return parseThemeJsonContent(registeredTheme.sourcePath, content);
	}
	if (registeredTheme) {
		throw new Error(`Theme "${name}" does not have a source path for export`);
	}
	const customThemesDir = getCustomThemesDir();
	const themePath = path.join(customThemesDir, `${name}.json`);
	if (!fs.existsSync(themePath)) {
		throw new Error(`Theme not found: ${name}`);
	}
	const content = fs.readFileSync(themePath, "utf-8");
	return parseThemeJsonContent(name, content);
}

function splitThemeColors(colors: ResolvedThemeColorValues<string | number>): {
	fgColors: Record<ThemeColor, string | number>;
	bgColors: Record<ThemeBg, string | number>;
} {
	return {
		fgColors: createThemeColorRecord((token) => colors[token]),
		bgColors: createThemeBgRecord((token) => colors[token]),
	};
}

function createTheme(themeJson: ThemeJson, mode?: TerminalColorMode, sourcePath?: string): Theme {
	const colorMode = mode ?? getTerminalColorMode();
	const resolvedColors = resolveThemeColors(themeJson.colors, themeJson.vars);
	const { fgColors, bgColors } = splitThemeColors(resolvedColors);
	return new Theme(fgColors, bgColors, colorMode, {
		name: themeJson.name,
		sourcePath,
		appearance: themeJson.appearance,
	});
}

/** Generate the system theme from the terminal's reported colors (grayscale while they are pending). */
function createSystemTheme(mode?: TerminalColorMode): Theme {
	const generated = generateSystemThemeColors({
		...terminalColors,
		saturation: terminalColorsPending ? 0 : 1,
		appearanceHint: getTerminalTheme(),
	});
	const { fgColors, bgColors } = splitThemeColors(withThemeTokenFallbacks(generated.colors));
	return new Theme(fgColors, bgColors, mode ?? getTerminalColorMode(), {
		name: SYSTEM_THEME_NAME,
		appearance: generated.appearance,
		dim: generated.dim,
	});
}

export function loadThemeFromPath(themePath: string, mode?: TerminalColorMode): Theme {
	const content = fs.readFileSync(themePath, "utf-8");
	const themeJson = parseThemeJsonContent(themePath, content);
	return createTheme(themeJson, mode, themePath);
}

function loadTheme(name: string, mode?: TerminalColorMode): Theme {
	// The system theme name is reserved: it takes precedence over custom themes of the same name.
	if (name === SYSTEM_THEME_NAME) {
		return createSystemTheme(mode);
	}
	const registeredTheme = registeredThemes.get(name);
	if (registeredTheme) {
		return registeredTheme;
	}
	const themeJson = loadThemeJson(name);
	return createTheme(themeJson, mode);
}

export function getThemeByName(name: string): Theme | undefined {
	try {
		return loadTheme(name);
	} catch {
		return undefined;
	}
}

export type TerminalTheme = "dark" | "light";

export function parseAutoThemeSetting(
	themeSetting: string | undefined,
): { lightTheme: string; darkTheme: string } | undefined {
	if (themeSetting === undefined || themeSetting === "") {
		return undefined;
	}
	const slashIndex = themeSetting.indexOf("/");
	if (slashIndex === -1 || themeSetting.indexOf("/", slashIndex + 1) !== -1) {
		return undefined;
	}

	const lightTheme = themeSetting.slice(0, slashIndex).trim();
	const darkTheme = themeSetting.slice(slashIndex + 1).trim();
	if (lightTheme === "" || darkTheme === "") {
		return undefined;
	}
	return { lightTheme, darkTheme };
}

export function resolveThemeSetting(
	themeSetting: string | undefined,
	terminalTheme: TerminalTheme,
): string | undefined {
	const autoTheme = parseAutoThemeSetting(themeSetting);
	if (autoTheme) {
		return terminalTheme === "light" ? autoTheme.lightTheme : autoTheme.darkTheme;
	}
	if (themeSetting?.includes("/") === true) {
		return undefined;
	}
	if (typeof themeSetting === "string") {
		return themeSetting;
	}
	return undefined;
}

/**
 * Dark or light from the `COLORFGBG` environment variable some terminals set, or undefined without a
 * usable background index. The value is `fg;bg` or `fg;xpm;bg` (rxvt), where a field is an ANSI color
 * index or `default` when the color is not in the palette. The index refers to the terminal's own palette,
 * whose colors are unknown here, so it is classified by index like Vim does: 0-6 and 8 (bright black, e.g.
 * Solarized Dark's background) are dark, 7 and 9-15 are light.
 */
export function detectColorFgBgTheme(env: NodeJS.ProcessEnv = process.env): TerminalTheme | undefined {
	const bg = env.COLORFGBG?.split(";").at(-1)?.trim();
	if (bg === undefined || bg === "" || !/^\d{1,2}$/.test(bg)) {
		return undefined;
	}
	const index = Number(bg);
	if (index > 15) {
		return undefined;
	}
	return index <= 6 || index === 8 ? "dark" : "light";
}

/**
 * Whether the terminal is dark or light. The background it renders decides, classified the same way the
 * system theme does. Without a reported background: the terminal's light/dark report, then COLORFGBG,
 * then dark.
 */
export function detectTerminalTheme(
	colors: TerminalColors = {},
	reportedScheme?: TerminalTheme,
	env: NodeJS.ProcessEnv = process.env,
): TerminalTheme {
	const { background, foreground } = colors;
	if (background) {
		return terminalAppearance(background, foreground);
	}
	return reportedScheme ?? detectColorFgBgTheme(env) ?? "dark";
}

/** Whether the terminal is dark or light, from everything it reported so far. See `detectTerminalTheme()`. */
export function getTerminalTheme(): TerminalTheme {
	return detectTerminalTheme(terminalColors, terminalColorScheme);
}

// ============================================================================
// Global Theme Instance
// ============================================================================

// Use globalThis to share theme across module loaders (node + jiti in dev mode)
const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");
const THEME_KEY_OLD = Symbol.for("@mariozechner/pi-coding-agent:theme");

const EMPTY_THEME_TARGET = new Theme(
	createThemeColorRecord(() => ""),
	createThemeBgRecord(() => ""),
	"truecolor",
);

// Export theme as a getter that reads from globalThis
// This ensures all module instances (node, jiti) see the same theme
export const theme: Theme = new Proxy(EMPTY_THEME_TARGET, {
	get(_target, prop) {
		const t = getGlobalTheme();
		if (t === undefined) {
			throw new Error("Theme not initialized. Call initTheme() first.");
		}
		const value: unknown = Reflect.get(t, prop);
		return value;
	},
});

/** The theme instance behind the `theme` proxy, whose own identity never changes. */
export function getGlobalTheme(): Theme | undefined {
	return (globalThis as Record<symbol, Theme | undefined>)[THEME_KEY];
}

function setGlobalTheme(t: Theme): void {
	(globalThis as Record<symbol, Theme>)[THEME_KEY] = t;
	(globalThis as Record<symbol, Theme>)[THEME_KEY_OLD] = t;
}

const IN_MEMORY_THEME_NAME = "<in-memory>";

let currentThemeName: string | undefined;
let themeWatcher: fs.FSWatcher | undefined;
let themeReloadTimer: NodeJS.Timeout | undefined;
let onThemeChangeCallback: (() => void) | undefined;
const registeredThemes = new Map<string, Theme>();

export function setRegisteredThemes(themes: Theme[]): void {
	registeredThemes.clear();
	for (const entry of themes) {
		if (entry.name !== undefined && entry.name !== "") {
			assertThemeNameIsValid(entry.name);
			registeredThemes.set(entry.name, entry);
		}
	}
}

export function initTheme(themeName?: string, enableWatcher: boolean = false): void {
	const name = themeName ?? SYSTEM_THEME_NAME;
	currentThemeName = name;
	try {
		setGlobalTheme(loadTheme(name));
		if (enableWatcher) {
			startThemeWatcher();
		}
	} catch {
		// Theme is invalid - fall back to the system theme silently
		currentThemeName = SYSTEM_THEME_NAME;
		setGlobalTheme(loadTheme(SYSTEM_THEME_NAME));
		stopThemeWatcher();
	}
}

export function setTheme(name: string, enableWatcher: boolean = false): { success: boolean; error?: string } {
	currentThemeName = name;
	try {
		setGlobalTheme(loadTheme(name));
		if (enableWatcher) {
			startThemeWatcher();
		}
		if (onThemeChangeCallback) {
			onThemeChangeCallback();
		}
		return { success: true };
	} catch (error) {
		// Theme is invalid - fall back to the system theme
		currentThemeName = SYSTEM_THEME_NAME;
		setGlobalTheme(loadTheme(SYSTEM_THEME_NAME));
		stopThemeWatcher();
		return {
			success: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function setThemeInstance(themeInstance: Theme): void {
	setGlobalTheme(themeInstance);
	currentThemeName = IN_MEMORY_THEME_NAME;
	stopThemeWatcher(); // Can't watch a direct instance
	if (onThemeChangeCallback) {
		onThemeChangeCallback();
	}
}

export function onThemeChange(callback: () => void): void {
	onThemeChangeCallback = callback;
}

function startThemeWatcher(): void {
	stopThemeWatcher();

	// Only watch if it's a custom theme (not built-in)
	if (
		currentThemeName === undefined ||
		currentThemeName === "" ||
		currentThemeName === "dark" ||
		currentThemeName === "light" ||
		currentThemeName === SYSTEM_THEME_NAME
	) {
		return;
	}

	const customThemesDir = getCustomThemesDir();
	const watchedThemeName = currentThemeName;
	const watchedFileName = `${watchedThemeName}.json`;
	const themeFile = path.join(customThemesDir, watchedFileName);

	// Only watch if the file exists
	if (!fs.existsSync(themeFile)) {
		return;
	}

	const scheduleReload = () => {
		if (themeReloadTimer) {
			clearTimeout(themeReloadTimer);
		}
		themeReloadTimer = setTimeout(() => {
			themeReloadTimer = undefined;

			// Ignore stale timers after switching themes or stopping the watcher
			if (currentThemeName !== watchedThemeName) {
				return;
			}

			// Keep the last successfully loaded theme active if the file is temporarily missing
			if (!fs.existsSync(themeFile)) {
				return;
			}

			try {
				// Reload the theme from disk and refresh the registry cache
				const reloadedTheme = loadThemeFromPath(themeFile);
				registeredThemes.set(watchedThemeName, reloadedTheme);
				setGlobalTheme(reloadedTheme);
				// Notify callback (to invalidate UI)
				if (onThemeChangeCallback) {
					onThemeChangeCallback();
				}
			} catch {
				// Ignore errors (file might be in invalid state while being edited)
			}
		}, 100);
	};

	themeWatcher =
		watchWithErrorHandler(
			customThemesDir,
			(_eventType, filename) => {
				if (currentThemeName !== watchedThemeName) {
					return;
				}
				if (filename !== null && filename !== "" && filename !== watchedFileName) {
					return;
				}
				scheduleReload();
			},
			() => {
				closeWatcher(themeWatcher);
				themeWatcher = undefined;
			},
		) ?? undefined;
}

export function stopThemeWatcher(): void {
	if (themeReloadTimer) {
		clearTimeout(themeReloadTimer);
		themeReloadTimer = undefined;
	}
	closeWatcher(themeWatcher);
	themeWatcher = undefined;
}

// ============================================================================
// HTML Export Helpers
// ============================================================================

function resolveThemeForExport(themeName?: string): Theme {
	const name = themeName ?? currentThemeName ?? SYSTEM_THEME_NAME;
	if (name === IN_MEMORY_THEME_NAME) {
		const activeTheme = getGlobalTheme();
		if (activeTheme !== undefined) {
			return activeTheme;
		}
	}
	return loadTheme(name);
}

/**
 * Get resolved theme colors as CSS-compatible hex strings.
 * Used by HTML export to generate CSS custom properties.
 */
export function getResolvedThemeColors(themeName?: string): Record<string, string> {
	const colors = resolveThemeForExport(themeName).colors;
	return Object.fromEntries(Object.entries(colors).map(([token, color]) => [token, colorToHex(color)]));
}

/**
 * Check if a theme is a "light" theme (for CSS that needs light/dark variants).
 */
export function isLightTheme(themeName?: string): boolean {
	return resolveThemeForExport(themeName).appearance === "light";
}

/**
 * Get explicit export colors from theme JSON, if specified.
 * Returns undefined for each color that isn't explicitly set.
 */
export function getThemeExportColors(themeName?: string): {
	pageBg?: string;
	cardBg?: string;
	infoBg?: string;
} {
	const name = themeName ?? currentThemeName ?? SYSTEM_THEME_NAME;
	if (name === SYSTEM_THEME_NAME || name === IN_MEMORY_THEME_NAME) {
		return {};
	}
	try {
		const themeJson = loadThemeJson(name);
		const exportSection = themeJson.export;
		if (!exportSection) {
			return {};
		}

		const vars = themeJson.vars ?? {};
		// Export colors end up in CSS, which understands hex and oklch() values directly but not okhsl().
		const resolve = (value: ColorValue | undefined): string | undefined => {
			if (value === undefined) {
				return undefined;
			}
			const resolved = resolveVarRefs(value, vars);
			if (typeof resolved === "number") {
				return colorToHex(indexedColor(resolved));
			}
			if (resolved === "") {
				return undefined;
			}
			if (/^okhsl\(/i.test(resolved)) {
				return colorToHex(parseColor(resolved));
			}
			return resolved;
		};

		return {
			pageBg: resolve(exportSection.pageBg),
			cardBg: resolve(exportSection.cardBg),
			infoBg: resolve(exportSection.infoBg),
		};
	} catch {
		return {};
	}
}
