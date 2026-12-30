// A private answer goes straight to a waiting worker. No request form, draft, or address owns it.

import { Button, Field, Form, IconButton, Input, Separator, Stack, Text } from "@earendil-works/elanor-react";
import {
	type Context,
	epochNow,
	epochPlus,
	PI_WORKSPACE,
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
	useSheet,
	VisibilityIcon,
	VisibilityOffIcon,
} from "@earendil-works/pi-roam/v1/web";
import {
	type ReactElement,
	useCallback,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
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
	const [tickNow, setTickNow] = useState<number>(() => epochNow());
	// Anchor each snapshot once. Typing, retrying, and timer redraws must not extend a prompt's lifetime.
	const snapshot = useMemo(() => {
		const receivedAt = epochNow();
		return {
			receivedAt,
			items: prompts?.map((view) => ({
				...view,
				expiresAt: epochPlus(receivedAt, Math.max(0, view.expiresAt - view.serverNow)),
			})),
		};
	}, [prompts]);
	const now = Math.max(tickNow, snapshot.receivedAt);
	const active = snapshot.items?.filter(({ expiresAt }) => expiresAt > now);
	const first = active?.find(({ prompt }) => !responses.has(prompt));
	const seconds = first ? Math.ceil((first.expiresAt - now) / 1000) : 0;
	// Wake at the displayed second's boundary or an earlier expiry elsewhere in the queue.
	const tick = first ? first.expiresAt - (seconds - 1) * 1000 : now + 2_147_483_647;
	const deadline =
		active && active.length > 0 ? active.reduce((end, { expiresAt }) => Math.min(end, expiresAt), tick) : undefined;
	useEffect(() => {
		if (deadline === undefined) {
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const wake = () => {
			const currentNow = Date.now();
			if (currentNow < deadline) {
				timer = setTimeout(wake, deadline - currentNow);
				return;
			}
			setTickNow(currentNow);
		};
		timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
		return () => clearTimeout(timer);
	}, [deadline]);
	const { t } = useMessages(page);
	const sheet = useSheet();
	const current = first?.prompt;
	const finish = (response: LocalResponse) => {
		if (current !== undefined) {
			setResponses((before) => new Map(before).set(current, response));
		}
	};
	// One history entry serves the queue. An ignored or failed open also calls ended, but showed no field.
	const open = sheet.isOpen("secret");
	const shownRef = useRef<Id | undefined>(undefined);
	useLayoutEffect(() => {
		shownRef.current = open ? current : shownRef.current;
	}, [open, current]);
	const ended = useEffectEvent(() => {
		const dismissed = shownRef.current;
		shownRef.current = undefined;
		if (dismissed !== undefined && dismissed === current) {
			finish("declined");
		}
	});
	const waiting = first !== undefined;
	useLayoutEffect(() => {
		if (!waiting) {
			return;
		}
		const opener = document.activeElement;
		return () => {
			queueMicrotask(() => {
				if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body) {
					opener.focus({ preventScroll: true });
				}
			});
		};
	}, [waiting]);
	useEffect(() => {
		if (current === undefined) {
			sheet.close();
		} else if (!open && seconds > 0) {
			// If the browser refused this open, try again on the next countdown tick.
			sheet.open("secret", { ended });
		}
	}, [sheet, current, open, seconds]);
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
	return (
		<>
			{Array.from(outstanding, ([prompt, response]) =>
				response === "declined" ? (
					<Decline key={prompt} owner={owner} send={(ctx) => respond(prompt, undefined, ctx)} />
				) : null,
			)}
			{first && open && (
				<SheetFrame title={t("secretTitle")} onClose={() => finish("declined")}>
					<SecretPromptForm
						key={first.prompt}
						view={first}
						seconds={seconds}
						count={active.length - outstanding.size}
						owner={owner}
						finish={finish}
						respond={(value, ctx) => respond(first.prompt, value, ctx)}
					/>
				</SheetFrame>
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
				delay = Math.min(delay * 2, 2_147_483_647);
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

function SecretPromptForm({
	view,
	seconds,
	count,
	owner,
	finish,
	respond,
}: {
	readonly view: PromptText;
	readonly seconds: number;
	readonly count: number;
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
	const [visible, setVisible] = useState(false);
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
		input.current?.focus();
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
		<Form
			onFormSubmit={() => {
				submit().catch(fail);
			}}
		>
			<Stack align="stretch" gap="medium">
				<Stack align="stretch" gap="small">
					<Text className={styles.words}>
						<strong>{view.title}</strong>
					</Text>
					{view.description !== "" && <Text className={styles.words}>{view.description}</Text>}
				</Stack>
				<Separator />
				<Stack align="stretch" gap="xxSmall">
					<Text className={styles.label}>{t("secretSession", view.sessionName)}</Text>
					<Text className={styles.reason}>
						{t("secretWorkspace", view.workspaceName)}
						{view.workspace !== PI_WORKSPACE && (
							<>
								{" "}
								· <bdi>{view.workspace}</bdi>
							</>
						)}
					</Text>
				</Stack>
				<Field.Root>
					<Field.Label>{t("questionAnswer")}</Field.Label>
					<Stack direction="row" align="center" gap="small">
						<Input
							ref={attach}
							type={visible ? "text" : "password"}
							autoComplete="off"
							autoCapitalize="none"
							autoCorrect="off"
							spellCheck={false}
							autoFocus={!narrow}
							enterKeyHint="go"
							inputMode={view.inputMode}
							required={!pending}
							readOnly={pending}
							onKeyDown={(event) => {
								if (
									event.key === "Enter" &&
									(event.metaKey || event.ctrlKey) &&
									!event.nativeEvent.isComposing
								) {
									event.preventDefault();
									event.currentTarget.form?.requestSubmit();
								}
							}}
							onValueChange={(value) => {
								setEmpty(value === "");
								setFailed(false);
							}}
						/>
						<IconButton
							type="button"
							hierarchy="tertiary"
							aria-label={t(visible ? "secretHide" : "secretShow")}
							onClick={() => setVisible(!visible)}
						>
							{visible ? <VisibilityOffIcon /> : <VisibilityIcon />}
						</IconButton>
					</Stack>
					<Field.Description className={styles.reason}>
						<span
							role="timer"
							style={seconds <= 10 ? { color: "var(--semantic-color-text-negative)" } : undefined}
						>
							{t("secretExpires", seconds)}
						</span>
						{count > 1 && (
							<>
								{" "}
								· <span>{t("secretQueue", count)}</span>
							</>
						)}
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
	);
}
