// Built-in browser Web Speech API dictation control for the composer's dedicated voice slot (`composer.tsx`).
// Gracefully renders nothing when `SpeechRecognition` / `webkitSpeechRecognition` is absent in the browser.
// Inserts finalized spoken segments cleanly into the composer draft, surfaces actionable recognition errors,
// and cleans up deterministically on unmount or submission.

import { Composer, IconButton } from "@earendil-works/elanor-react";
import { MicIcon, MicOffIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import type { MessageChip } from "./chips.tsx";
import styles from "./composer.module.css";
import { messages } from "./messages.ts";
import { useTouch } from "./touch.ts";

/** Minimal typed surface of a Web Speech API recognition result alternative. */
type SpeechAlternativeLike = { readonly transcript?: string };

/** Minimal typed surface of a Web Speech API recognition result list item. */
type SpeechResultLike = {
	readonly isFinal: boolean;
	readonly 0?: SpeechAlternativeLike;
};

/** Minimal typed surface of a Web Speech API `result` event. */
type SpeechResultEventLike = Event & {
	readonly resultIndex?: number;
	readonly results?: ArrayLike<SpeechResultLike | undefined>;
};

/** Minimal typed surface of a Web Speech API `error` event. */
type SpeechErrorEventLike = Event & {
	readonly error?: string;
};

/** Minimal typed surface of a Web Speech API `SpeechRecognition` instance. */
type SpeechRecognitionLike = EventTarget & {
	continuous: boolean;
	interimResults: boolean;
	lang: string;
	readonly start: () => void;
	readonly stop: () => void;
	readonly abort: () => void;
};

/** Constructor shape for `SpeechRecognition` / `webkitSpeechRecognition`. */
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/** Maximum wait for the browser's Web Speech API to emit `end` after `stop()` before forcing `abort()`. */
const DRAIN_TIMEOUT_MS = 2500;

/** Active recognition instance along with its listener teardown controller and optional drain timer. */
type ActiveRecognition = {
	readonly recognition: SpeechRecognitionLike;
	readonly controller: AbortController;
	drainTimer: ReturnType<typeof setTimeout> | undefined;
};

/** Narrowing check for a browser speech-recognition constructor exposed on `window`. */
function isSpeechRecognitionCtor(value: unknown): value is SpeechRecognitionCtor {
	return typeof value === "function";
}

/** Returns the browser's Web Speech API constructor when supported, or `undefined` when unavailable. */
function speechRecognitionCtor(): SpeechRecognitionCtor | undefined {
	if (typeof window === "undefined") {
		return undefined;
	}
	const standard: unknown = Reflect.get(window, "SpeechRecognition");
	if (isSpeechRecognitionCtor(standard)) {
		return standard;
	}
	const prefixed: unknown = Reflect.get(window, "webkitSpeechRecognition");
	if (isSpeechRecognitionCtor(prefixed)) {
		return prefixed;
	}
	return undefined;
}

/** Best BCP-47 language tag for browser speech recognition. */
function dictationLanguage(): string {
	const docLang = document.documentElement.lang.trim();
	if (docLang !== "") {
		return docLang;
	}
	const navLang = navigator.language.trim();
	if (navLang !== "") {
		return navLang;
	}
	return "en-US";
}

/** Extracts finalized spoken text from a Web Speech API `result` event, or `undefined` when empty. */
function finalTranscript(event: SpeechResultEventLike): string | undefined {
	const results = event.results;
	if (results === undefined) {
		return undefined;
	}
	const startIndex = event.resultIndex ?? 0;
	const chunks: string[] = [];
	for (let index = startIndex; index < results.length; index++) {
		const result = results[index];
		if (result === undefined || !result.isFinal) {
			continue;
		}
		const transcript = result[0]?.transcript?.trim();
		if (transcript !== undefined && transcript !== "") {
			chunks.push(transcript);
		}
	}
	return chunks.length === 0 ? undefined : chunks.join(" ");
}

/** Returns whether keyboard focus currently lives inside the prompt editor of the composer containing `button`. */
function isFocusInPrompt(button: HTMLButtonElement | null): boolean {
	const prompt = button?.closest("[data-composer]")?.querySelector("[data-message]");
	const focused = document.activeElement;
	return prompt !== null && prompt !== undefined && focused !== null && prompt.contains(focused);
}

/** Maps a Web Speech API error code to a message key, or `undefined` for quiet/expected endings. */
function dictationErrorKey(
	code: string | undefined,
): "dictateDenied" | "dictateNoMic" | "dictateNetwork" | "dictateFailed" | undefined {
	if (code === "aborted" || code === "no-speech") {
		return undefined;
	}
	if (code === "not-allowed" || code === "service-not-allowed") {
		return "dictateDenied";
	}
	if (code === "audio-capture") {
		return "dictateNoMic";
	}
	if (code === "network") {
		return "dictateNetwork";
	}
	return "dictateFailed";
}

/**
 * Dictation toggle button wired to the browser's Web Speech API.
 * Omitted cleanly when the browser has no `SpeechRecognition` implementation.
 * Cancels cleanly when `submitCount` increments (draft submitted), surfaces actionable errors via `onError`,
 * and waits for `end` while draining on Stop so the browser can flush the final spoken phrase into the draft.
 */
export function DictateButton({
	onError,
	submitCount,
}: {
	readonly onError?: (message: string | undefined) => void;
	readonly submitCount: number;
}): ReactElement | null {
	const { t } = useMessages(messages);
	const actions = Composer.useActions<MessageChip>();
	const touch = useTouch();
	const [phase, setPhase] = useState<"idle" | "listening" | "draining">("idle");
	const buttonRef = useRef<HTMLButtonElement>(null);
	const activeRef = useRef<ActiveRecognition | null>(null);
	const lastSubmitRef = useRef(submitCount);
	const ctor = speechRecognitionCtor();

	const abortRecognition = useCallback(() => {
		const active = activeRef.current;
		activeRef.current = null;
		if (active === null) {
			return;
		}
		if (active.drainTimer !== undefined) {
			clearTimeout(active.drainTimer);
			active.drainTimer = undefined;
		}
		active.controller.abort();
		try {
			active.recognition.abort();
		} catch {
			// Ignore teardown errors on already-ended instances.
		}
		setPhase("idle");
	}, []);

	const stopRecognition = useCallback(() => {
		const active = activeRef.current;
		if (active === null) {
			return;
		}
		setPhase("draining");
		// Keep `result` and `end` listeners attached briefly so the browser can flush the final spoken phrase,
		// with a safety timer so a browser that fails to emit `end` never deadlocks the button.
		active.drainTimer = setTimeout(() => {
			if (activeRef.current === active) {
				abortRecognition();
			}
		}, DRAIN_TIMEOUT_MS);
		try {
			active.recognition.stop();
		} catch {
			abortRecognition();
		}
	}, [abortRecognition]);

	useEffect(() => abortRecognition, [abortRecognition]);

	// Submitting a draft cancels active/draining dictation so speech from the submitted turn never spills into the next draft.
	useEffect(() => {
		if (submitCount === lastSubmitRef.current) {
			return;
		}
		lastSubmitRef.current = submitCount;
		onError?.(undefined);
		abortRecognition();
	}, [submitCount, abortRecognition, onError]);

	const toggle = useCallback(() => {
		if (phase === "draining") {
			// A second press while draining forces immediate abort instead of leaving the user stuck waiting on `end`.
			abortRecognition();
			return;
		}
		if (phase === "listening") {
			stopRecognition();
			return;
		}
		const Recognition = speechRecognitionCtor();
		if (Recognition === undefined) {
			return;
		}
		onError?.(undefined);
		const recognition = new Recognition();
		const controller = new AbortController();
		const active: ActiveRecognition = { recognition, controller, drainTimer: undefined };
		recognition.continuous = true;
		recognition.interimResults = false;
		recognition.lang = dictationLanguage();

		const onResult = (event: SpeechResultEventLike): void => {
			const spoken = finalTranscript(event);
			if (spoken === undefined) {
				return;
			}
			actions.insert(spoken, { space: true });
			// Preserve caret focus only when the prompt editor already owns focus; never steal focus from buttons or other panes.
			if (!touch && isFocusInPrompt(buttonRef.current)) {
				actions.focus({ at: "caret" });
			}
		};

		const finish = (): void => {
			if (activeRef.current === active) {
				if (active.drainTimer !== undefined) {
					clearTimeout(active.drainTimer);
					active.drainTimer = undefined;
				}
				active.controller.abort();
				activeRef.current = null;
				setPhase("idle");
			}
		};

		const handleError = (event: SpeechErrorEventLike): void => {
			if (activeRef.current === active) {
				const key = dictationErrorKey(event.error);
				if (key !== undefined) {
					onError?.(t(key));
				}
			}
			finish();
		};

		recognition.addEventListener("result", onResult, { signal: controller.signal });
		recognition.addEventListener("error", handleError, { signal: controller.signal });
		recognition.addEventListener("end", finish, { signal: controller.signal });

		activeRef.current = active;
		try {
			recognition.start();
			setPhase("listening");
		} catch {
			controller.abort();
			activeRef.current = null;
			setPhase("idle");
			onError?.(t("dictateFailed"));
		}
	}, [abortRecognition, actions, onError, phase, stopRecognition, t, touch]);

	if (ctor === undefined) {
		return null;
	}
	const active = phase !== "idle";
	return (
		<IconButton
			aria-label={active ? t("dictateStop") : t("dictate")}
			aria-pressed={active}
			className={styles.dictate}
			data-composer-dictate=""
			data-listening={active ? "" : undefined}
			density="default"
			hierarchy="tertiary"
			onClick={toggle}
			ref={buttonRef}
			semantic={active ? "negative" : "neutral"}
			title={active ? t("dictateListening") : t("dictate")}
			type="button"
		>
			{active ? <MicOffIcon /> : <MicIcon />}
		</IconButton>
	);
}
