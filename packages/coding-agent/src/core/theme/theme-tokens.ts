export interface ThemeTokenDescriptor {
	slot: "foreground" | "background";
	description: string;
	fallback?: string;
}

export type ThemeTokenDescriptors = Readonly<Record<string, ThemeTokenDescriptor>>;

function defineThemeTokens<const T extends ThemeTokenDescriptors>(tokens: T): T {
	for (const [name, descriptor] of Object.entries(tokens)) {
		if (descriptor.fallback === undefined) {
			continue;
		}
		if (!Object.hasOwn(tokens, descriptor.fallback)) {
			throw new Error(`Theme token ${name} has unknown fallback ${descriptor.fallback}`);
		}
		const fallback = tokens[descriptor.fallback];
		if (fallback.slot !== descriptor.slot) {
			throw new Error(`Theme token ${name} has fallback ${descriptor.fallback} in a different color slot`);
		}
	}
	return tokens;
}

/** Theme token metadata in the same order used by theme files and the published JSON Schema. */
export const THEME_TOKENS = defineThemeTokens({
	accent: { slot: "foreground", description: "Primary accent color (logo, selected items, cursor)" },
	border: { slot: "foreground", description: "Normal borders" },
	borderAccent: { slot: "foreground", description: "Highlighted borders" },
	borderMuted: { slot: "foreground", description: "Subtle borders" },
	success: { slot: "foreground", description: "Success states" },
	error: { slot: "foreground", description: "Error states" },
	warning: { slot: "foreground", description: "Warning states" },
	muted: { slot: "foreground", description: "Secondary/dimmed text" },
	dim: { slot: "foreground", description: "Very dimmed text (more subtle than muted)" },
	text: { slot: "foreground", description: "Default text color (usually empty string)" },
	thinkingText: { slot: "foreground", description: "Thinking block text color" },
	scrollbarTrack: {
		slot: "foreground",
		description: "Fullscreen scrollbar track foreground (falls back to muted when omitted)",
		fallback: "muted",
	},
	scrollbarThumb: {
		slot: "foreground",
		description: "Fullscreen scrollbar thumb foreground (falls back to text when omitted)",
		fallback: "text",
	},
	selectedBg: { slot: "background", description: "Selected item background" },
	searchMatchBg: {
		slot: "background",
		description: "Transcript search match background and current-match text (falls back to selectedBg when omitted)",
		fallback: "selectedBg",
	},
	searchMatchText: {
		slot: "foreground",
		description: "Transcript search match text and current-match background (falls back to text when omitted)",
		fallback: "text",
	},
	userMessageBg: { slot: "background", description: "User message background" },
	userMessageText: { slot: "foreground", description: "User message text color" },
	customMessageBg: { slot: "background", description: "Custom message background (hook-injected messages)" },
	customMessageText: { slot: "foreground", description: "Custom message text color" },
	customMessageLabel: { slot: "foreground", description: "Custom message type label color" },
	toolPendingBg: { slot: "background", description: "Tool execution box (pending state)" },
	toolSuccessBg: { slot: "background", description: "Tool execution box (success state)" },
	toolErrorBg: { slot: "background", description: "Tool execution box (error state)" },
	toolTitle: { slot: "foreground", description: "Tool execution box title color" },
	toolOutput: { slot: "foreground", description: "Tool execution box output text color" },
	mdHeading: { slot: "foreground", description: "Markdown heading text" },
	mdLink: { slot: "foreground", description: "Markdown link text" },
	mdLinkUrl: { slot: "foreground", description: "Markdown link URL" },
	mdCode: { slot: "foreground", description: "Markdown inline code" },
	mdCodeBlock: { slot: "foreground", description: "Markdown code block content" },
	mdCodeBlockBorder: { slot: "foreground", description: "Markdown code block fences" },
	mdQuote: { slot: "foreground", description: "Markdown blockquote text" },
	mdQuoteBorder: { slot: "foreground", description: "Markdown blockquote border" },
	mdHr: { slot: "foreground", description: "Markdown horizontal rule" },
	mdListBullet: { slot: "foreground", description: "Markdown list bullets/numbers" },
	toolDiffAdded: { slot: "foreground", description: "Added lines in tool diffs" },
	toolDiffRemoved: { slot: "foreground", description: "Removed lines in tool diffs" },
	toolDiffContext: { slot: "foreground", description: "Context lines in tool diffs" },
	syntaxComment: { slot: "foreground", description: "Syntax highlighting: comments" },
	syntaxKeyword: { slot: "foreground", description: "Syntax highlighting: keywords" },
	syntaxFunction: { slot: "foreground", description: "Syntax highlighting: function names" },
	syntaxVariable: { slot: "foreground", description: "Syntax highlighting: variable names" },
	syntaxString: { slot: "foreground", description: "Syntax highlighting: string literals" },
	syntaxNumber: { slot: "foreground", description: "Syntax highlighting: number literals" },
	syntaxType: { slot: "foreground", description: "Syntax highlighting: type names" },
	syntaxOperator: { slot: "foreground", description: "Syntax highlighting: operators" },
	syntaxPunctuation: { slot: "foreground", description: "Syntax highlighting: punctuation" },
	thinkingOff: { slot: "foreground", description: "Thinking level border: off" },
	thinkingMinimal: { slot: "foreground", description: "Thinking level border: minimal" },
	thinkingLow: { slot: "foreground", description: "Thinking level border: low" },
	thinkingMedium: { slot: "foreground", description: "Thinking level border: medium" },
	thinkingHigh: { slot: "foreground", description: "Thinking level border: high" },
	thinkingXhigh: { slot: "foreground", description: "Thinking level border: xhigh" },
	thinkingMax: {
		slot: "foreground",
		description: "Thinking level border: max (falls back to thinkingXhigh when omitted)",
		fallback: "thinkingXhigh",
	},
	bashMode: { slot: "foreground", description: "Editor border color in bash mode" },
});

export type ThemeToken = keyof typeof THEME_TOKENS;
export type ThemeColor = {
	[K in ThemeToken]: (typeof THEME_TOKENS)[K]["slot"] extends "foreground" ? K : never;
}[ThemeToken];
export type ThemeBg = Exclude<ThemeToken, ThemeColor>;

type OptionalToken = {
	[K in ThemeToken]: (typeof THEME_TOKENS)[K] extends { fallback: string } ? K : never;
}[ThemeToken];

type RequiredToken = Exclude<ThemeToken, OptionalToken>;

export type ThemeColorValues<Value> = {
	[K in RequiredToken]: Value;
} & {
	[K in OptionalToken]?: Value;
};

export type ResolvedThemeColorValues<Value> = Record<ThemeToken, Value>;

export function isThemeToken(key: string): key is ThemeToken {
	return Object.hasOwn(THEME_TOKENS, key);
}

export function isThemeColor(token: ThemeToken): token is ThemeColor {
	return THEME_TOKENS[token].slot === "foreground";
}

export function isThemeBg(token: ThemeToken): token is ThemeBg {
	return THEME_TOKENS[token].slot === "background";
}

export const THEME_TOKEN_NAMES: readonly ThemeToken[] = Object.keys(THEME_TOKENS).filter(isThemeToken);
export const THEME_COLOR_NAMES: readonly ThemeColor[] = THEME_TOKEN_NAMES.filter(isThemeColor);
export const THEME_BG_NAMES: readonly ThemeBg[] = THEME_TOKEN_NAMES.filter(isThemeBg);

export function asThemeToken(token: string): ThemeToken | undefined {
	return isThemeToken(token) ? token : undefined;
}

export function asThemeColor(token: string): ThemeColor | undefined {
	return isThemeToken(token) && isThemeColor(token) ? token : undefined;
}

export function asThemeBg(token: string): ThemeBg | undefined {
	return isThemeToken(token) && isThemeBg(token) ? token : undefined;
}

function hasAllKeys<Key extends string, Value>(
	keys: readonly Key[],
	record: Partial<Record<Key, Value>>,
): record is Record<Key, Value> {
	return keys.every((key) => Object.hasOwn(record, key));
}

function buildRecord<Key extends string, Value>(keys: readonly Key[], build: (key: Key) => Value): Record<Key, Value> {
	const record: Partial<Record<Key, Value>> = {};
	for (const key of keys) {
		Object.defineProperty(record, key, { value: build(key), enumerable: true, writable: true, configurable: true });
	}
	if (!hasAllKeys(keys, record)) {
		throw new Error("Incomplete theme token record");
	}
	return record;
}

export function createThemeColorRecord<Value>(build: (token: ThemeColor) => Value): Record<ThemeColor, Value> {
	return buildRecord(THEME_COLOR_NAMES, build);
}

export function createThemeBgRecord<Value>(build: (token: ThemeBg) => Value): Record<ThemeBg, Value> {
	return buildRecord(THEME_BG_NAMES, build);
}

export function createThemeTokenRecord<Value>(build: (token: ThemeToken) => Value): ResolvedThemeColorValues<Value> {
	return buildRecord(THEME_TOKEN_NAMES, build);
}

export const COLOR_VALUE_MIN = 0;
export const COLOR_VALUE_MAX = 255;

export function isInvalidThemeName(json: unknown): json is { name: string } {
	return (
		typeof json === "object" &&
		json !== null &&
		"name" in json &&
		typeof json.name === "string" &&
		json.name.includes("/")
	);
}

export function invalidThemeNameError(name: string): Error {
	return new Error(
		`Invalid theme name "${name}": theme names cannot contain "/" because it is reserved for automatic light/dark theme settings.`,
	);
}
