// The worker's HTTP idle dispatcher (`httpIdleFetch`, `../worker.ts`): its own module so a release bundle keeps
// undici (and its node:http) in a lazy chunk, out of the worker's eager outputs.

import { type Dispatcher, getGlobalDispatcher } from "undici";

/** The process dispatcher with `timeoutMs` applied to headers and bodies, composed without owning a pool. */
export function createHttpIdleDispatcher(timeoutMs: number): Dispatcher {
	return getGlobalDispatcher().compose(
		(dispatch) => (options, handler) =>
			dispatch({ ...options, headersTimeout: timeoutMs, bodyTimeout: timeoutMs }, handler),
	);
}
