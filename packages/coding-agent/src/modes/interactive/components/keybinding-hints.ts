import type { Keybinding } from "@earendil-works/pi-tui";
import { formatKeyText, keyText } from "../../../core/key-text.ts";
import { theme } from "../../../core/theme/theme.ts";

export { formatKeyText, type KeyTextFormatOptions, keyDisplayText, keyText } from "../../../core/key-text.ts";

export function keyHint(keybinding: Keybinding, description: string): string {
	return theme.fg("dim", keyText(keybinding)) + theme.fg("muted", ` ${description}`);
}

export function rawKeyHint(key: string, description: string): string {
	return theme.fg("dim", formatKeyText(key)) + theme.fg("muted", ` ${description}`);
}
