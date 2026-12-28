// The session's chat models beyond those its settings name, for other plugins' tools (`ChatModels`, `contract.worker.ts`),
// fetched one by one for a call (`ModelsInUse.chat`) and called through the harness's `Models` like any chat model.

import type { ChatModelAccess } from "./contract.worker.ts";
import type { ModelsInUse } from "./models-in-use.ts";

/** `ChatModels`' value over `inUse` (see `ChatModelAccess`). */
export function chatModelAccess(inUse: ModelsInUse): ChatModelAccess {
	return {
		model: (provider, model, context) => inUse.chat(provider, model, context),
	};
}
