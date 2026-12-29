// The thinking levels of a chosen model as the model picker and the menu show them: whether there is one to show
// (`levelsShown`), which it offers (`offeredLevels`), and which one a choice's level runs at (`levelRunAt`); and a choice
// as other plugins' texts name it (`shownChoice`, in the providers' page contract).

import { type ModelChoice, THINKING_LEVELS, type ThinkingLevel } from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "./contract.ts";
import { modelLabelIn } from "./model-label.ts";
import { type OfferedModel, offeredModel } from "./model-offer.ts";

/** Persistent reasoning replaces the fixed effort, without losing the choice's saved level. */
export type ThinkingChoice = ThinkingLevel | "persistent";

function supportsPersistent(chosen: OfferedModel | undefined): boolean {
	return chosen?.model.reasoning === true && (chosen.model.persistent?.clocks.length ?? 0) > 0;
}

export function thinkingChoices(chosen: OfferedModel | undefined): readonly ThinkingChoice[] {
	const levels = offeredLevels(chosen);
	return supportsPersistent(chosen) ? [...levels, "persistent"] : levels;
}

/** Only inherit from a worker report for this model. An explicit pick wins even before its report arrives. */
export function displayedChoice(
	value: ModelChoice | null,
	applied: ModelChoice | null | undefined,
): ModelChoice | null {
	if (
		value === null ||
		value.persistence !== undefined ||
		applied?.persistence !== "persistent" ||
		applied.provider !== value.provider ||
		applied.model !== value.model
	)
		return value;
	return { ...value, persistence: "persistent" };
}

export function currentThinking(choice: ModelChoice, chosen: OfferedModel | undefined): ThinkingChoice {
	return choice.persistence === "persistent" && supportsPersistent(chosen)
		? "persistent"
		: levelRunAt(choice.thinking, chosen);
}

/** Re-selecting the shown effort opts out of an inherited persistent default on capable models. */
export function chooseThinking(
	choice: ModelChoice,
	next: ThinkingChoice,
	chosen: OfferedModel | undefined,
): ModelChoice {
	const inherited = choice.persistence === undefined && supportsPersistent(chosen);
	if (!inherited && next === currentThinking(choice, chosen)) return choice;
	if (next === "persistent") return { ...choice, persistence: "persistent" };
	return inherited || choice.persistence === "persistent"
		? { ...choice, thinking: next, persistence: "standard" }
		: { ...choice, thinking: next };
}

/** Whether a choice has a thinking level to show: its model reasons, or is not offered (nothing says it doesn't). */
export function levelsShown(chosen: OfferedModel | undefined): boolean {
	return chosen === undefined || chosen.model.reasoning;
}

/** The levels `chosen` runs at; every one for a model not offered (or while the models load: nothing says which). */
export function offeredLevels(chosen: OfferedModel | undefined): readonly ThinkingLevel[] {
	return chosen === undefined ? THINKING_LEVELS : chosen.model.thinkingLevels;
}

/**
 * The level a choice of `level` runs at on `chosen`: `level` where it offers it, else the next higher one it offers,
 * else its highest. A copy of the rule of pi-ai's `clampThinkingLevel`, which takes a whole model definition where the
 * page has only the levels; a test holds the two together.
 */
export function levelRunAt(level: ThinkingLevel, chosen: OfferedModel | undefined): ThinkingLevel {
	const levels = offeredLevels(chosen);
	const asked = THINKING_LEVELS.indexOf(level);
	return levels.find((each) => THINKING_LEVELS.indexOf(each) >= asked) ?? levels.at(-1) ?? "off";
}

/**
 * `choice` as a text names it: its model's label among `models` (its id while they load, `undefined`, and for a model not
 * offered; its id in parentheses beside its name when another of its provider shares the name) and the thinking level
 * it runs at, as the model picker shows it. What is saved stays the choice.
 */
export function shownChoice(
	models: readonly ProviderRows[] | undefined,
	choice: ModelChoice,
): { readonly name: string; readonly thinking: ThinkingChoice } {
	const chosen = offeredModel(models, choice);
	return {
		name: chosen === undefined ? choice.model : modelLabelIn(models, choice.provider, chosen.model),
		thinking: currentThinking(choice, chosen),
	};
}
