// A private answer goes straight to a waiting worker. No request form, draft, or address owns it.

import { Button, Field, Form, Input, Stack, Text } from "@earendil-works/elanor-react";
import {
	type Context,
	epochNow,
	epochPlus,
	SecretPromptInbox,
	type SecretPromptView,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	type Owned,
	PageConnection,
	SheetFrame,
	useAction,
	useHeld,
	useMessages,
	useNarrowViewport,
	useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { page } from "./page-messages.ts";
import styles from "./request-card.module.css";
import { RequestActions, ResponseError } from "./request-card.tsx";

/** Show one prompt at a time. A disconnect, expiry, or another person's answer unmounts the field. */
export function SecretPrompts(): ReactElement | null {
	const hold = useHeld(SecretPromptInbox, {}, ["prompts"]);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const connection = useRegistry(PageConnection);
	return (
		<SecretPromptQueue
			prompts={connection === undefined || connection === "connected" ? held?.data.prompts : undefined}
			owner={held}
			respond={async (prompt, value, ctx) => {
				if (value === undefined) {
					await held?.plain.decline({ prompt }, ctx);
				} else {
					await held?.plain.answer({ prompt, answer: { value } }, ctx);
				}
			}}
		/>
	);
}

type PromptText = Omit<SecretPromptView, "prompt">;
type LocalResponse = "answered" | "declined";

/** Advance without waiting for the inbox update. Keep only IDs and outcomes across a reconnect. */
export function SecretPromptQueue<Id extends string>({
	prompts,
	owner,
	respond,
}: {
	readonly prompts: readonly (PromptText & { readonly prompt: Id })[] | undefined;
	readonly owner?: Owned;
	readonly respond: (id: Id, value: string | undefined, context: Context) => Promise<unknown>;
}): ReactElement | null {
	const [responses, setResponses] = useState<ReadonlyMap<Id, LocalResponse>>(() => new Map());
	const [, redraw] = useState(0);
	// Anchor each snapshot once. Typing, retrying, and timer redraws must not extend a prompt's lifetime.
	const local = useMemo(() => {
		const receivedAt = epochNow();
		return prompts?.map((view) => ({
			...view,
			expiresAt: epochPlus(receivedAt, Math.max(0, view.expiresAt - view.serverNow)),
		}));
	}, [prompts]);
	const now = Date.now();
	const active = local?.filter(({ expiresAt }) => expiresAt > now);
	const deadline = active?.reduce((end, { expiresAt }) => Math.min(end, expiresAt), Infinity);
	useEffect(() => {
		if (deadline === undefined || deadline === Infinity) {
			return;
		}
		const timer = setTimeout(() => redraw((n) => n + 1), Math.max(0, deadline - Date.now()));
		return () => clearTimeout(timer);
	}, [deadline]);
	if (!active) {
		return null;
	}
	const outstanding = new Map<Id, LocalResponse>();
	for (const { prompt } of active) {
		const response = responses.get(prompt);
		if (response !== undefined) {
			outstanding.set(prompt, response);
		}
	}
	if (outstanding.size !== responses.size) {
		setResponses(outstanding);
	}
	const first = active.find(({ prompt }) => !responses.has(prompt));
	return (
		<>
			{Array.from(outstanding, ([prompt, response]) =>
				response === "declined" ? (
					<Decline key={prompt} owner={owner} send={(ctx) => respond(prompt, undefined, ctx)} />
				) : null,
			)}
			{first && (
				<SecretPromptSheet
					key={first.prompt}
					view={first}
					owner={owner}
					finish={(response) => setResponses((before) => new Map(before).set(first.prompt, response))}
					respond={(value, ctx) => respond(first.prompt, value, ctx)}
				/>
			)}
		</>
	);
}

/** Only a decline can retry. Removal or disconnect stops it; reconnect starts it again if still offered. */
function Decline({ owner, send }: { readonly owner?: Owned; readonly send: (ctx: Context) => Promise<unknown> }): null {
	const action = useAction(owner);
	const deliver = useEffectEvent((signal: AbortSignal) => action.run((ctx) => send(withAbortSignal(signal, ctx))));
	useEffect(() => {
		const controller = new AbortController();
		let retry: ReturnType<typeof setTimeout> | undefined;
		let delay = 1000;
		const scheduleRetry = () => {
			if (!controller.signal.aborted) {
				retry = setTimeout(attempt, delay);
				delay *= 2;
			}
		};
		function attempt() {
			if (controller.signal.aborted) {
				return;
			}
			deliver(controller.signal)
				.then((result) => {
					if (result.kind !== "done") {
						scheduleRetry();
					}
				})
				.catch(scheduleRetry);
		}
		queueMicrotask(attempt);
		return () => {
			controller.abort();
			clearTimeout(retry);
		};
	}, []);
	return null;
}

function SecretPromptSheet({
	view,
	owner,
	finish,
	respond,
}: {
	readonly view: PromptText;
	readonly owner?: Owned;
	readonly finish: (response: LocalResponse) => void;
	readonly respond: (value: string, context: Context) => Promise<unknown>;
}): ReactElement | null {
	const { t } = useMessages(page);
	const narrow = useNarrowViewport();
	const action = useAction(owner);
	const { pending } = action;
	const [failed, setFailed] = useState(false);
	const [empty, setEmpty] = useState(true);
	// Keep the value in the field alone, never in a rendered value attribute or a React update.
	const input = useRef<HTMLInputElement>(null);
	const sending = useRef<AbortController | null>(null);
	const attach = useCallback((field: HTMLInputElement | null) => {
		if (input.current) {
			input.current.value = "";
			sending.current?.abort();
		}
		input.current = field;
	}, []);
	const fail = () => {
		setFailed(true);
	};
	// A transport error can quote its input. Do not hand its text to the action's error state or page reports.
	const deliver = async (value: string, ctx: Context) => {
		try {
			await respond(value, ctx);
			return true;
		} catch {
			return false;
		}
	};
	const submit = async () => {
		const value = input.current?.value ?? "";
		if (pending || sending.current || value === "") {
			return;
		}
		setFailed(false);
		const controller = new AbortController();
		sending.current = controller;
		try {
			const result = await action.run((ctx) => deliver(value, withAbortSignal(controller.signal, ctx)));
			if (controller.signal.aborted) {
				return;
			}
			if (result.kind !== "done" || !result.value) {
				fail();
			} else if (input.current) {
				input.current.value = "";
				finish("answered");
			}
		} finally {
			sending.current = null;
		}
	};
	const cancel = async () => {
		if (input.current) {
			input.current.value = "";
		}
		sending.current?.abort();
		finish("declined");
	};
	return (
		<SheetFrame
			title={view.title}
			onClose={() => {
				cancel().catch(fail);
			}}
		>
			<Form
				onFormSubmit={() => {
					submit().catch(fail);
				}}
			>
				<Stack align="stretch" gap="medium">
					{view.description !== "" && <Text className={styles.words}>{view.description}</Text>}
					<Field.Root>
						<Field.Label>{t("questionAnswer")}</Field.Label>
						<Input
							ref={attach}
							type="password"
							autoComplete="off"
							autoFocus={!narrow}
							enterKeyHint="go"
							inputMode={view.inputMode}
							maxLength={4096}
							required
							disabled={pending}
							onValueChange={(value) => {
								setEmpty(value === "");
								setFailed(false);
							}}
						/>
						<Field.Description className={styles.reason}>
							{t("linkExpires")} {t("linkExpiresAt", view.expiresAt)}
						</Field.Description>
					</Field.Root>
					{failed && <ResponseError />}
					<RequestActions pending={false} decline={cancel}>
						<Button disabled={empty || pending} pending={pending} type="submit">
							{t(pending ? "questionSubmitting" : "questionSubmit")}
						</Button>
					</RequestActions>
				</Stack>
			</Form>
		</SheetFrame>
	);
}
