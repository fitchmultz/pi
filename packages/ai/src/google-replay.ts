import type { GoogleInteractionsThreadAnchor } from "./api/google-interactions-thread.ts";
import type { Step } from "./google-step.d.ts";

export type ModelStep = Exclude<Step, { type: "user_input" | "function_result" | "system_input" }>;

export interface GoogleInteractionsReplay {
	/** Verify Pi has not edited the portable content before reusing signed steps. */
	contentHash: string;
	steps: ModelStep[];
	/** Prefix anchor persisted on completed turns so restarted/resumed sessions can continue via previous_interaction_id. */
	thread?: GoogleInteractionsThreadAnchor;
}
