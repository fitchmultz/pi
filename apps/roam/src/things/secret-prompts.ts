// One office per server facet. Only a live worker call can receive a secret; the office never queues a reply.

import {
	allow,
	type Context,
	type Ctx,
	callerKeyOf,
	constant,
	deny,
	epochNow,
	epochPlus,
	type FacetHost,
	forbidden,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
	type SessionId,
	type WorkspaceId,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { Gives, givesTo, ThingsStore } from "./contract.server.ts";
import { type Caller, NO_WORKSPACE } from "./contract.ts";
import { messages } from "./messages.ts";
import {
	newSecretPromptId,
	type SecretPromptId,
	SecretPromptInbox,
	type SecretPromptOutcome,
	type SecretPromptView,
	SessionSecretPrompts,
} from "./request-contract.ts";
import type { Answer } from "./rules.ts";

type Entry = {
	readonly view: Omit<SecretPromptView, "serverNow">;
	readonly session: SessionId;
	readonly workspace: WorkspaceId;
	readonly recipients: Set<PersonId>;
	readonly visible: Set<PersonId>;
	readonly timer: ReturnType<typeof setTimeout>;
	resolve?: (outcome: SecretPromptOutcome) => void;
};

const NOT_GIVEN = messages.message("notGiven");
const DENIED = deny("things: secret prompt not given", NOT_GIVEN);
const refused = () => forbidden("things: secret prompt not given", { message: NOT_GIVEN });
const present = (answer: Answer | undefined) => answer?.ticks.includes("present") === true;

export class SecretPromptOffice {
	readonly #entries = new Map<SecretPromptId, Entry>();
	readonly #listeners = new Set<(recipients: Set<PersonId>) => void>();

	serve(host: FacetHost<PiRoamPrincipal>): void {
		host.serve(
			SecretPromptInbox,
			(_params, principal, _admitted, self) => {
				if (principal.kind !== "person") {
					throw refused();
				}
				const { person } = principal;
				const store = self.get(ThingsStore, {});
				return {
					prompts: self.follow(async (observer, ctx) => {
						const read = () => {
							const serverNow = epochNow();
							const rows: SecretPromptView[] = [];
							for (const { view, visible } of this.#entries.values()) {
								if (visible.has(person)) {
									rows.push({ ...view, serverNow });
								}
							}
							return rows;
						};
						const notify = (recipients: Set<PersonId>) => {
							if (!recipients.has(person)) {
								return;
							}
							const value = read();
							observer.advance({ kind: "value", value, ops: [["r", value]], retired: false }, ctx);
						};
						this.#listeners.add(notify);
						return { value: read(), detach: () => this.#listeners.delete(notify) };
					}),
					answer: async ({ prompt, answer }, ctx) => {
						await this.#respond(store, person, prompt, { kind: "answered", value: answer.value }, ctx);
						return { status: "answered" };
					},
					decline: async ({ prompt, why }, ctx) => {
						await this.#respond(store, person, prompt, { kind: "declined", why }, ctx);
						return { status: "declined" };
					},
				};
			},
			{ admit: (_params, principal) => constant(principal.kind === "person" ? allow({}) : DENIED) },
		);
		host.serve(
			SessionSecretPrompts,
			({ session }, _principal, _admitted, self) => {
				const store = self.get(ThingsStore, {});
				// Also retire an open whose worker went away before wait arrived.
				self.open(
					async () => session,
					(owner) => {
						for (const entry of this.#entries.values()) {
							if (entry.session === owner) {
								this.#finish(entry, { kind: "closed", why: "worker gone" });
							}
						}
					},
				);
				return {
					open: async ({ workspace = session, to, expiresInMs, ...text }, ctx) => {
						const recipients = new Set(to);
						const known = await store.personNames.ofIds.page({ persons: [...recipients] }, recipients.size, ctx);
						if (known.items.length !== recipients.size) {
							throw refused();
						}
						for (const person of recipients) {
							await checkAccess(store, session, workspace, person, ctx);
						}
						ctx.abortSignal?.throwIfAborted();
						const prompt = newSecretPromptId();
						const view = { prompt, ...text, expiresAt: epochPlus(epochNow(), expiresInMs) };
						const timer = setTimeout(() => this.#finish(entry, { kind: "expired" }), expiresInMs);
						const entry: Entry = { session, workspace, recipients, view, timer, visible: new Set() };
						this.#entries.set(prompt, entry);
						return view;
					},
					wait: async ({ prompt }, ctx) => {
						const entry = this.#entries.get(prompt);
						if (!entry || entry.session !== session || entry.resolve) {
							throw refused();
						}
						const cancel = () => this.#finish(entry, { kind: "closed", why: "worker gone" });
						if (ctx.abortSignal?.aborted === true) {
							cancel();
						}
						ctx.abortSignal?.throwIfAborted();
						const { promise, resolve } = Promise.withResolvers<SecretPromptOutcome>();
						ctx.abortSignal?.addEventListener("abort", cancel, { once: true });
						entry.resolve = resolve;
						const watches = withCancel(ctx);
						try {
							// No prompt is visible until it has a receiver and a live grant to its reader.
							await this.#followAccess(entry, ctx, watches.context);
							return await promise;
						} finally {
							watches.cancel();
							ctx.abortSignal?.removeEventListener("abort", cancel);
							cancel();
						}
					},
					cancel: async ({ prompt }) => {
						const entry = this.#entries.get(prompt);
						if (entry?.session === session) {
							this.#finish(entry, { kind: "closed", why: "cancelled" });
						}
						return null;
					},
				};
			},
			{
				admit: ({ session }, principal, self) => {
					if (session === NO_WORKSPACE || principal.kind !== "worker" || principal.session !== session) {
						return constant(DENIED);
					}
					const gives = givesTo(self, session, { kind: "agent", session });
					return self.derive([gives], ([answers]) => (present(answers[session]) ? allow({}) : DENIED));
				},
			},
		);
	}

	async #followAccess(entry: Entry, ctx: Ctx<PiRoamPrincipal>, lifetime: Context): Promise<void> {
		const { session, workspace, recipients, visible } = entry;
		const follow = async (caller: Caller, update: (answer: Answer | undefined) => void) => {
			const gives = await ctx.get(Gives, { workspace, callerKey: callerKeyOf(caller) });
			const watch = await gives.answers.watch(lifetime);
			watch.start(async (change) => {
				update(change.kind === "value" ? change.value[workspace] : undefined);
			});
			update(watch.value[workspace]);
		};
		// Admission follows the worker in its own session. A different target can revoke it independently.
		if (workspace !== session) {
			await follow({ kind: "agent", session }, (answer) => {
				if (!present(answer)) {
					this.#finish(entry, { kind: "closed", why: "workspace access lost" });
				}
			});
		}
		for (const person of recipients) {
			if (!this.#entries.has(entry.view.prompt)) {
				return;
			}
			await follow({ kind: "person", person }, (answer) => {
				const allowed = answer?.ticks.includes("request") === true;
				if (visible.has(person) === allowed) {
					return;
				}
				if (allowed) {
					visible.add(person);
				} else {
					visible.delete(person);
				}
				for (const notify of this.#listeners) {
					notify(recipients);
				}
			});
		}
	}

	async #respond(
		store: Reference<typeof ThingsStore>,
		person: PersonId,
		prompt: SecretPromptId,
		outcome: SecretPromptOutcome,
		ctx: Context,
	): Promise<void> {
		const entry = this.#entries.get(prompt);
		if (entry?.visible.has(person) !== true) {
			throw refused();
		}
		await checkAccess(store, entry.session, entry.workspace, person, ctx);
		ctx.abortSignal?.throwIfAborted();
		if (epochNow() >= entry.view.expiresAt) {
			this.#finish(entry, { kind: "expired" });
			throw refused();
		}
		if (!entry.visible.has(person) || !this.#finish(entry, outcome)) {
			throw refused();
		}
	}

	#finish(entry: Entry, outcome: SecretPromptOutcome): boolean {
		if (!this.#entries.delete(entry.view.prompt)) {
			return false;
		}
		clearTimeout(entry.timer);
		entry.resolve?.(outcome);
		for (const notify of this.#listeners) {
			notify(entry.recipients);
		}
		return true;
	}
}

// The worker must be present where it asks. A person needs Participant there, the same rung as a Question.
async function checkAccess(
	store: Reference<typeof ThingsStore>,
	session: SessionId,
	workspace: WorkspaceId,
	person: PersonId,
	ctx: Context,
): Promise<void> {
	const here = { workspace, thing: workspace };
	const who = callerKeyOf({ kind: "person", person });
	const worker = callerKeyOf({ kind: "agent", session });
	if (
		(await store.answerOf({ ...here, callerKey: who }, ctx))?.ticks.includes("request") !== true ||
		(await store.answerOf({ ...here, callerKey: worker }, ctx))?.ticks.includes("present") !== true
	) {
		throw refused();
	}
}
