import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionRunner } from "./runner.ts";

// A settled handler may finish delivering its own batch during reload. Nested
// observers don't inherit that right. Detached tasks retain the scope, so the
// runner clears it when the handler returns or its dialog is cancelled.
export const settledHandler = new AsyncLocalStorage<{ runner?: ExtensionRunner }>();
