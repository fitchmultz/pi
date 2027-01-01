// The probe's worker facet: `TranscriptProbe`, writing the main conversation as Durable would through the session's
// open harness (`writes.ts`), and its model, which answers only once its run is aborted or `letAnswer` lets it.

import { allow, awaitWithContext, constant, defineFacet, type Provider, until } from "@earendil-works/pi-roam/v1";
import {
	defineExtension,
	fauxAssistantMessage,
	fauxProvider,
	type SimpleStreamOptions,
} from "@earendil-works/pi-roam/v1/worker";
import {
	HarnessPlugins,
	type OpenHarness,
	SessionHarness,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { PROBE_PROVIDER, ProbeProvider, ProbeSteering, TranscriptProbe } from "./contract.ts";
import { probeClock, probeWrites, RunOutcome } from "./writes.ts";

export default defineFacet((host, self) => {
	// Its model's code: a faux provider whose answer waits until its run is aborted (a test's Stop) or the probe's
	// `letAnswer` lets it ("released").
	const waiting: (() => void)[] = [];
	let released = 0;
	let steering: SimpleStreamOptions["steering"];
	let restoreSteer: (() => void) | undefined;
	const waitingAnswer = (_context: unknown, options: { signal?: AbortSignal } | undefined) =>
		new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => {
			if (released > 0) {
				released--;
				resolve(fauxAssistantMessage("released"));
				return;
			}
			const answer = () => resolve(fauxAssistantMessage("released"));
			waiting.push(answer);
			const stop = () => {
				// A stopped request takes no release.
				const at = waiting.indexOf(answer);
				if (at !== -1) waiting.splice(at, 1);
				resolve(fauxAssistantMessage("stopped"));
			};
			options?.signal?.addEventListener("abort", stop, { once: true });
		});
	thingHarness(self, ProbeProvider);
	self.contribute(HarnessPlugins, [defineExtension({ name: "transcript-probe.outcomes", tasks: [RunOutcome] })]);
	self.contribute(ModelProviderCode, [
		{
			kind: ProbeProvider.name,
			load: async (): Promise<Provider> => {
				const faux = fauxProvider({ provider: PROBE_PROVIDER, models: [{ id: "m1" }] });
				return {
					...faux.provider,
					streamSimple: (model, context, options) => {
						steering = options?.steering;
						faux.setResponses([waitingAnswer]);
						return faux.provider.streamSimple(model, context, options);
					},
				};
			},
		},
	]);
	// One clock for every probe object of the worker (each test's writer call holds one anew): two messages never share
	// a time, as two responses never do (the transcript tells a streaming answer from its committed entry by its time).
	const now = probeClock();
	host.serve(
		TranscriptProbe,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const open = async (ctx: Parameters<typeof until>[2]): Promise<OpenHarness> =>
				(await until(harness, (value) => value !== undefined, ctx))!;
			return {
				...probeWrites(async (ctx) => (await open(ctx)).durable, now),
				letAnswer: async () => {
					const answer = waiting.shift();
					if (answer === undefined) released++;
					else answer();
					return null;
				},
			};
		},
		{ admit: () => constant(allow({})) },
	);
	host.serve(
		ProbeSteering,
		() => ({
			reserve: async (ctx) => {
				if (steering === undefined) throw new Error("The model has no live steering request");
				const { signal } = steering;
				if (!signal.aborted) {
					const ready = Promise.withResolvers<void>();
					const queued = () => ready.resolve();
					signal.addEventListener("abort", queued, { once: true });
					try {
						await awaitWithContext(ready.promise, ctx);
					} finally {
						signal.removeEventListener("abort", queued);
					}
				}
				await steering.offer((_input, restore) => {
					restoreSteer = restore;
					return true;
				});
				if (restoreSteer === undefined) throw new Error("The model did not receive a steering offer");
				return null;
			},
			releaseOffer: async () => {
				if (restoreSteer === undefined) throw new Error("The model has no offer to release");
				restoreSteer();
				restoreSteer = undefined;
				return null;
			},
		}),
		{ admit: () => constant(allow({})) },
	);
});
