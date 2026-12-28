// The providers plugin on a session's worker (`worker.ts`; target §6, §7), built and loaded as a worker loads it: each
// built-in kind and the compatible kind registered (no part of its own) with its request code (`ModelProviderCode`); the interface's one part
// gives a provider per held model provider with Use whose kind has request code, under its thing's id (none without
// Use, none for a kind without code), the interface's namespace with its models, config and configure tools (the same
// tool objects for every give),
// prompt cache warming's hooks (the same for every give), `again`, `effect` and `ready`.

import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Context,
	BACKGROUND_CONTEXT as context,
	contribute,
	defineFacet,
	obj,
	type PiRoamPrincipal,
	type PluginFacet,
	str,
	until,
	type WorkspaceId,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import {
	callAnswer,
	ids,
	type TestedPlugin,
	testModelProvider,
	testPlugin,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { defineExtension } from "@earendil-works/pi-roam/v1/worker";
import {
	defineTool,
	HarnessPlugins,
	type HeldThing,
	InterfaceHarnessParts,
	interfaceSlot,
	type KnownSettings,
	SessionHarness,
	type SessionObjects,
	SessionSettings,
	ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { FauxModelProvider, fauxServer } from "../../../test/faux-model-provider.ts";
import { serveHarnessParts } from "../../../test/harness-parts.ts";
import { SENDER } from "../../../test/harness-world.ts";
import { builtInModelProviders, CompatibleKind, type ModelId, ModelProvider, type ProviderId } from "../contract.ts";
import { ChatModels, ModelProviderCode } from "../contract.worker.ts";
import { own } from "./own-ids.ts";
import { providersServer } from "./server-world.ts";
import { workerWorld } from "./worker-world.ts";

/** The providers plugin's root. */
const ROOT = fileURLToPath(new URL("../", import.meta.url));

/**
 * What the harness plugin gives the worker's other plugins: the kinds' parts' registries, the session's settings and
 * harness (none).
 */
const STUBS: readonly PluginFacet<PiRoamPrincipal>[] = [
	{
		name: "pi.harness",
		facet: defineFacet((host) => {
			serveHarnessParts(host);
			host.serve(SessionSettings, { compose: () => null });
			host.serve(SessionHarness, { compose: () => undefined });
		}),
	},
];

let tested: TestedPlugin<PiRoamPrincipal>;

before(async () => {
	tested = await testPlugin(ROOT, { kind: "worker", session: ids.session("s1"), stubs: STUBS }, context);
});

after(() => tested.close(context));

/** The session's objects: the part reads them only in its effect, which these cases never run. */
const OBJECTS = {} as SessionObjects;

/** A held model provider of `kind` (the part reads its id, kind, grant and its provider's name). */
const held = (thing: string, kind: string, granted: readonly string[]): HeldThing =>
	({
		thing,
		workspace: "s1",
		depth: 0,
		kind,
		implements: ModelProvider.name,
		ref: { info: { value: { providerName: "Anthropic" } } },
		granted: new Set(granted),
	}) as unknown as HeldThing;

describe("the providers plugin on a worker", () => {
	it("registers each built-in kind and the compatible kind with no part of its own, and its request code", async () => {
		const names = [...builtInModelProviders().map(({ name }) => name), CompatibleKind.name];
		const kinds = (await tested.host.registry(ThingHarnessParts, context)).value;
		assert.deepEqual(
			[...kinds.values()].map(({ value }) => [value.kind, value.part]),
			names.map((name) => [name, undefined]),
		);
		const code = (await tested.host.registry(ModelProviderCode, context)).value;
		assert.deepEqual([...code.keys()], names);
	});

	it("serves ChatModels, refusing a call while no session's models are held", async () => {
		const chat = (await tested.host.registry(ChatModels, context)).value;
		assert.equal(typeof chat?.model, "function");
		await assert.rejects(chat!.model(ids.thing("p", ModelProvider), own.model("m"), context), {
			code: "pi.providers.loading",
		});
	});

	it("gives a provider per held model provider with Use whose kind has request code, under its thing's id", async () => {
		const parts = (await tested.host.registry(InterfaceHarnessParts, context)).value.get(ModelProvider.name);
		assert.equal(parts?.length, 1);
		const part = parts![0]!.value.part;
		const things = [
			held("with-use", "pi.providers.anthropic", ["use"]),
			held("without-use", "pi.providers.anthropic", []),
			held("no-code", "other.kind", ["use"]),
		];
		// The interface's part takes the things held as the interface: these stand in for them.
		const first = part(things as never, OBJECTS);
		assert.deepEqual(
			first.providers?.map(({ id }) => id),
			["with-use"],
		);
		assert.equal(
			first.description,
			"The models this session's agents may use, with each one's provider and id; a model provider's " +
				"configuration (`config`, `configure`: Admin).",
		);
		assert.deepEqual(
			first.tools?.map(({ name }) => name),
			[
				"pi__providers__model_provider__models",
				"pi__providers__model_provider__config",
				"pi__providers__model_provider__configure",
			],
		);
		assert.ok(first.again !== undefined && first.effect !== undefined && first.ready !== undefined);
		assert.equal(first.hooks?.length, 2, "prompt cache warming's hooks: the generation's and the compaction's");
		const second = part(things as never, OBJECTS);
		assert.equal(second.tools, first.tools);
		assert.equal(second.hooks, first.hooks);
		assert.equal(second.providers?.[0], first.providers?.[0]);
	});
});

/** The interface part's slot: where the sessions plugin's holding lists the model providers for this plugin's part. */
const PROVIDERS_SLOT = interfaceSlot(ModelProvider.name, "pi.providers");

/** Settings choosing `model` of `provider`. */
const choosing = (provider: ProviderId, model: ModelId): KnownSettings => ({
	model: { provider, model, thinking: "off" },
	location: null,
	conversations: new Map(),
	known: true,
	ended: false,
	main: ids.conversation("1"),
});

/** Holds the test model provider `thing` on `w`, live, as the session's worker. */
async function holdFaux(
	w: Awaited<ReturnType<typeof workerWorld>>,
	workspace: WorkspaceId,
	thing: ProviderId,
	holdContext: Context,
): Promise<HeldThing> {
	const ref = w.host.hold(FauxModelProvider.contract, { workspace, thing }, holdContext);
	await until(ref.state, (state) => state.kind === "live", within("the test model provider's hold", context));
	return {
		thing,
		workspace,
		depth: 0,
		kind: FauxModelProvider.name,
		implements: ModelProvider.name,
		ref: ref as unknown as HeldThing["ref"],
		granted: ref.granted,
	};
}

/** Holds the configured compatible endpoint `thing` on `w`, live, as the session's worker. */
async function holdConfigured(
	w: Awaited<ReturnType<typeof workerWorld>>,
	workspace: WorkspaceId,
	thing: ProviderId,
	holdContext: Context,
): Promise<HeldThing> {
	const ref = w.host.hold(CompatibleKind.contract, { workspace, thing }, holdContext);
	await until(ref.state, (state) => state.kind === "live", within("the compatible endpoint's hold", context));
	return {
		thing,
		workspace,
		depth: 0,
		kind: CompatibleKind.name,
		implements: ModelProvider.name,
		ref: ref as unknown as HeldThing["ref"],
		granted: ref.granted,
	};
}

/** A worker plugin whose direct tool resolves `model` of `provider` through `ChatModels`, then completes it on `api.models`. */
function chatProbeFacet(provider: ProviderId, model: ModelId): PluginFacet<PiRoamPrincipal> {
	return {
		name: "test.chat-probe",
		facet: defineFacet((host) => {
			contribute(host, "test.chat-probe", (object) => {
				const chat = object.registry(ChatModels);
				object.contribute(HarnessPlugins, [
					defineExtension({
						name: "test.chat-probe",
						tools: [
							defineTool({
								name: "chat_probe__complete",
								direct: true,
								description: "Resolves an unselected chat model through ChatModels and completes it on Models.",
								parameters: obj({}),
								structuredOutputSchema: obj({ stopReason: str(), text: str() }),
								execute: async (_args, api, apiContext) => {
									const access = chat.value;
									if (access === undefined) throw new Error("chat probe: ChatModels is not served");
									const resolved = await access.model(provider, model, apiContext);
									const answer = await api.models.completeSimple(resolved, {
										messages: [{ role: "user", content: "hello", timestamp: 0 }],
									});
									const text = answer.content
										.flatMap((part) => (part.type === "text" ? [part.text] : []))
										.join("");
									const result = { stopReason: answer.stopReason, text };
									return {
										output: [{ type: "text", text: JSON.stringify(result) }],
										structuredOutput: result,
									};
								},
							}),
						],
					}),
				]);
			});
		}),
	};
}

describe("a worker plugin resolving an unselected chat model", () => {
	it("calls ChatModels and completes through the harness's Models against a configured provider whose raw authorize({}) is refused", async () => {
		const seen: { url: string | undefined; headers: IncomingHttpHeaders }[] = [];
		const bodies: string[] = [];
		const stub = createServer((request, response) => {
			let body = "";
			request.setEncoding("utf8");
			request.on("data", (chunk: string) => {
				body += chunk;
			});
			request.on("end", () => {
				seen.push({ url: request.url, headers: request.headers });
				bodies.push(body);
				response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				response.write(
					`data: ${JSON.stringify({
						id: "chatcmpl-probe",
						object: "chat.completion.chunk",
						created: 0,
						model: "unselected",
						choices: [
							{
								index: 0,
								delta: { role: "assistant", content: "probe answer" },
								finish_reason: null,
							},
						],
					})}\n\n`,
				);
				response.write(
					`data: ${JSON.stringify({
						id: "chatcmpl-probe",
						object: "chat.completion.chunk",
						created: 0,
						model: "unselected",
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1 },
					})}\n\n`,
				);
				response.end("data: [DONE]\n\n");
			});
		});
		await new Promise<void>((resolve, reject) => {
			stub.once("error", reject);
			stub.listen(0, "127.0.0.1", resolve);
		});
		const { port } = stub.address() as AddressInfo;
		const s = await providersServer([], [{ name: "pi.test-model-provider", facet: fauxServer }]);
		let worker: Awaited<ReturnType<typeof workerWorld>> | undefined;
		try {
			const ann = await s.person("Ann");
			const session = await s.session("probe");
			const target = own.model("unselected");
			const attempt = await s.signIn(ann, flowOf(CompatibleKind), "api_key", "sk-configured");
			const made = await s.things.make(
				{
					kind: CompatibleKind.name,
					name: "Configured endpoint",
					workspace: session,
					input: {
						connection: { api: "openai-completions", baseUrl: `http://127.0.0.1:${port}/v1` },
						attempt,
					},
					by: { kind: "person", person: ann.person },
				},
				context,
			);
			const configured = ids.thing(made, ModelProvider);
			await s.host.root(
				async (ctx) => {
					const ref = await ctx.get(
						CompatibleKind.contract,
						{ workspace: session, thing: configured },
						{ readyTimeout: 2000 },
					);
					await ref.setModel!({ model: target, definition: { id: target, reasoning: false } }, ctx);
				},
				context,
				{ principal: ann },
			);
			await s.host.root(
				async (ctx) => {
					const ref = await ctx.get(
						CompatibleKind.contract,
						{ workspace: session, thing: configured },
						{ readyTimeout: 2000 },
					);
					await assert.rejects(ref.authorize!({}, ctx), { code: "pi.providers.needs-model" });
				},
				context,
				{ principal: { kind: "worker", session } },
			);
			const selected = await testModelProvider(
				s,
				{
					workspace: session,
					by: ann,
					script: [callAnswer("chat_probe__complete", {}), "done"],
				},
				context,
			);
			worker = await workerWorld(s.host, session, context, [chatProbeFacet(configured, target)]);
			const { context: holds } = withCancel(context);
			const fauxHeld = await holdFaux(worker, session, selected, holds);
			const configuredHeld = await holdConfigured(worker, session, configured, holds);
			worker.hold({
				things: new Map([
					[FauxModelProvider.name, [fauxHeld]],
					[CompatibleKind.name, [configuredHeld]],
					[PROVIDERS_SLOT, [fauxHeld, configuredHeld]],
				]),
			});
			worker.settle(choosing(selected, own.model("faux-1")));
			const harness = await worker.harness(context);
			const id = await harness.submit(undefined, { text: "probe", requestId: "r1", author: SENDER }, context);
			const settled = await (await harness.durable.submission(id, context))!.wait(
				within("the probe's turn", context),
			);
			assert.equal(settled.status, "done");
			const root = (await harness.durable.root(context))!;
			const page = await root.entries({}, 50, undefined, context);
			const resultText = page.items
				.flatMap(({ model }) => model ?? [])
				.filter((message) => message.role === "toolResult")
				.map((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""))
				.at(0);
			assert.ok(resultText, "the probe's tool result is in the transcript");
			assert.deepEqual(JSON.parse(resultText), { stopReason: "stop", text: "probe answer" });
			assert.equal(seen.length, 1);
			assert.equal(seen[0]!.url, "/v1/chat/completions");
			assert.match(seen[0]!.headers.authorization ?? "", /sk-configured/);
			assert.equal((JSON.parse(bodies[0]!) as { model?: string }).model, target);
		} finally {
			await worker?.close(context);
			await s.close();
			stub.closeAllConnections();
			await new Promise<void>((resolve, reject) => {
				stub.close((error) => (error ? reject(error) : resolve()));
			});
		}
	});
});
