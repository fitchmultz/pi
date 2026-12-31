import { randomUUID } from "node:crypto";
import { type Api, type AssistantMessage, isContextOverflow, type Model } from "@earendil-works/pi-ai/compat";
import type { EventBus } from "./event-bus.ts";

type FailureCause = "rate-limit" | "timeout" | "transport" | "auth" | "context" | "other";
export type RunRetryOutcome = "recovered" | "failed" | "cancelled";
type RunResult = { reason: "completed" | "aborted" } | { reason: "failed" | "preparation-failed"; cause: FailureCause };

type Transition =
	| { kind: "start" }
	| { kind: "suspend" | "resume"; reason: "retry" | "compaction"; cause?: FailureCause }
	| { kind: "recovery"; reason: "retry"; outcome: RunRetryOutcome }
	| ({ kind: "settle" } & RunResult);

function failureCause(message?: string, code?: string): FailureCause {
	const detail = `${code ?? ""} ${message ?? ""}`;
	if (/\b429\b|rate[ _-]?limit|too[ _-]many[ _-]requests|throttl/i.test(detail)) {
		return "rate-limit";
	}
	if (/\b(?:408|504|524|etimedout)\b|time[ _-]?out|timed out|deadline[ _-]exceeded/i.test(detail)) {
		return "timeout";
	}
	if (/\b(?:401|403)\b|unauthori[sz]ed|authentication|(?:invalid|missing|no)[ _-]api[ _-]key/i.test(detail)) {
		return "auth";
	}
	if (
		/network[ _-]?error|fetch failed|connection (?:refused|closed|reset)|\b(?:econnrefused|econnreset|enotfound|epipe)\b|stream[ _-]read[ _-]error/i.test(
			detail,
		)
	) {
		return "transport";
	}
	return "other";
}

/** Per-run metadata only. Dispatch may not participate in native control flow. */
export class RunLifecycle {
	private readonly runId = randomUUID();
	private readonly started = performance.now();
	private readonly bus: EventBus;
	private readonly sessionId: string;
	private readonly selection?: { provider: string; model: string };
	private result: RunResult = { reason: "completed" };
	private settled = false;

	constructor(bus: EventBus, sessionId: string, model: Model<Api> | undefined) {
		this.bus = bus;
		this.sessionId = sessionId;
		if (model) {
			this.selection = { provider: model.provider, model: model.id };
		}
	}

	recordAssistantResult(message: AssistantMessage): void {
		try {
			this.result =
				message.stopReason === "error"
					? {
							reason: "failed",
							cause: isContextOverflow(message)
								? "context"
								: failureCause(message.errorMessage, message.rawStopReason),
						}
					: { reason: message.stopReason === "aborted" ? "aborted" : "completed" };
		} catch {
			// Provider output can be extension-supplied. Observation never owns message handling.
		}
	}

	recordError(error: unknown, preparation: boolean): void {
		let cause: FailureCause = "other";
		try {
			const detail = error instanceof Error ? error.message : error;
			if (typeof detail === "string") {
				cause = failureCause(detail);
			}
		} catch {
			// A thrown value can expose a getter for its message.
		}
		this.result = {
			reason: preparation ? "preparation-failed" : "failed",
			cause,
		};
	}

	suspendRetry(): void {
		this.emit({
			kind: "suspend",
			reason: "retry",
			...(this.result.reason === "failed" ? { cause: this.result.cause } : {}),
		});
	}

	settle(aborted: boolean): void {
		this.emit({
			kind: "settle",
			...(aborted ? { reason: "aborted" } : this.result),
		});
	}

	emit(transition: Transition): void {
		if (this.settled) {
			return;
		}
		this.settled = transition.kind === "settle";
		try {
			this.bus.emit(
				"pi:run-lifecycle",
				Object.freeze({
					version: 1,
					sessionId: this.sessionId,
					runId: this.runId,
					at: Date.now(),
					...(transition.kind === "start" ? this.selection : undefined),
					elapsedMs: transition.kind === "start" ? 0 : performance.now() - this.started,
					...transition,
				}),
			);
		} catch {
			// SDK hosts can supply a custom bus. Reporting failures must not affect the run.
		}
	}
}
