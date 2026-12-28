// models.json on a test server (`models-file.ts`, `models-keeper.ts`, `provider-setup.ts`): the Pi's own file (in the
// test server's config folder, its data directory) read by the base's reader and kept by the keeper. An entry named as
// a built-in provider is kept as a provider of that kind under its derived id, made by the machine's owner with no
// sign-in: its setup is the entry, its account the catalog composed with it (the address over every model, an
// override), its key the file's (shown as from the file, never its text), its configuration read only. An entry of
// another name is a compatible endpoint with its models, its key a literal or a variable of the login shell. The
// administrator's entry wins over the Pi's of the same name. An entry turned invalid is pending: its models gone, no
// request; valid again, it is the same thing. A comment-only edit moves no revision. Removed, the thing goes; added
// again, it has the same id. The keeper reports every generation, so `pi-roam config check` completes, an empty file
// included; a report shows only that an entry is set. One server for the Pi's file (each case writes it whole), one
// for the administrator's.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
	configReportLines,
	BACKGROUND_CONTEXT as context,
	namedThing,
	type PiRoamPrincipal,
	type Reference,
	type ThingId,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import { keyedThingId, ServerRuntime, Things, thingIdFor } from "@earendil-works/pi-roam/v1/server";
import { owner, type TestServer, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { signInBuiltIns } from "../../../test/support.ts";
import {
	builtInKindOf,
	builtInModelProviders,
	COMPATIBLE_TYPE,
	CompatibleKind,
	type ConfigRevision,
	type ModelId,
	NO_CONFIG,
	type ProviderId,
	type ProviderTypeId,
} from "../contract.ts";
import {
	type EffectiveSetup,
	ModelProviderAccount,
	ModelProviderStore,
	ProviderCatalog,
	ProviderSetup,
} from "../own.server.ts";
import { holdProviderSignIn } from "./server-world.ts";

const Anthropic = builtInModelProviders().find(({ name }) => name === "pi.providers.anthropic")!;
const SONNET = "claude-sonnet-4-6" as ModelId;
const ANTHROPIC_TYPE = "anthropic" as ProviderTypeId;

let t: TestServer;
let pi: WorkspaceId;
let ann: PiRoamPrincipal;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

before(async () => {
	process.env.PI_CODING_AGENT_DIR = "~/test-agent";
	t = await testServer({ leaveOut: signInBuiltIns() }, context);
	await mkdir(join(t.home, "test-agent"), { mode: 0o700 });
	pi = await (await t.host.get(Things, {}, context)).pi({}, context);
	ann = await owner(t, context);
});

after(async () => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	await t?.close(context);
});

/** The base's config reader on the test server. */
const reader = async () => (await t.host.registry(ServerRuntime, context)).value.config;

/**
 * Writes the Pi's models.json (`undefined`: removes it), then has the reader read it and waits for every reporter's
 * report of the state it read: the keeper's pass for it has run.
 */
async function writeModels(text: string | undefined): Promise<void> {
	const path = join(t.dataDir, "models.json");
	if (text === undefined) await rm(path, { force: true });
	else await writeFile(path, text);
	const check = await (await reader()).check(context);
	assert.ok(check.checked, "every reporter reported");
}

/** Model provider `provider`'s setup, once `ready` holds it. */
async function setupOf(provider: ThingId, ready: (setup: EffectiveSetup) => boolean): Promise<EffectiveSetup> {
	const setup = (await t.host.get(ProviderSetup, { provider: provider as ProviderId }, context)).setup;
	return until(setup, ready, within(`the setup of ${provider}`, context));
}

/** Runs `fn` with the kept Anthropic provider held by the owner, Ann. */
async function holding<T>(fn: (ref: Reference<typeof Anthropic.contract>) => Promise<T>): Promise<T> {
	const client = await t.client(ann, context);
	return fn(
		await client.get(Anthropic.contract, { workspace: pi, thing: thingIdFor(pi, Anthropic, "anthropic") }, context),
	);
}

/**
 * The key a request of model provider `provider` for `model` gets now, bound to its definition `bound` (its model's
 * revision and the configuration revision it was composed from).
 */
async function keyOf(
	provider: ThingId,
	model: ModelId,
	bound: { readonly revision: string; readonly setup: ConfigRevision },
) {
	const store = await t.host.get(ModelProviderStore, {}, context);
	const args = { provider: provider as ProviderId, model, modelRevision: bound.revision };
	return (await store.request(args, context)).auth.apiKey;
}

/** The keeper's report entries for models.json now. */
async function keeperEntries() {
	const reports = await (await reader()).reports(context);
	return reports.find(({ name }) => name === "models.json");
}

describe("the coding agent's login on a kept provider", () => {
	const login = { type: "oauth", access: "test-access", refresh: "test-refresh", expires: Date.now() + 3_600_000 };
	const path = () => join(t.home, "test-agent", "auth.json");
	const save = async (entries: object) => {
		await writeFile(`${path()}.tmp`, JSON.stringify(entries), { mode: 0o600 });
		await rename(`${path()}.tmp`, path());
	};

	it("shows the source and signs a request with the shared OpenAI Codex subscription", async () => {
		const id = "openai-codex";
		const kind = builtInKindOf(id)!;
		const provider = thingIdFor(pi, kind, id) as ProviderId;
		await save({ [id]: login });
		await writeModels(JSON.stringify({ providers: { [id]: { headers: { "x-test": "1" } } } }));
		await setupOf(provider, (now) => now.kind === "file");
		const client = await t.client(ann, context);
		const ref = await client.get(kind.contract, { workspace: pi, thing: provider }, context);
		const info = await until(
			ref.info,
			(value) => value.status === "signedIn",
			within("shared subscription", context),
		);
		assert.equal(info.method, "oauth");
		assert.deepEqual(await until(ref.source, () => true, context), { kind: "shared" });
		const account = await t.host.get(ModelProviderAccount, { provider, providerType: id as ProviderTypeId }, context);
		const watch = await ref.models.watch(context);
		try {
			const { model } = watch.value.rows[0]!;
			const bound = await account.bound({ model }, context);
			assert.equal(await keyOf(provider, model, bound!), login.access);
			await rm(path());
			await until(ref.info, (value) => value.status === "signInAgain", within("signed out", context));
			await assert.rejects(keyOf(provider, model, bound!), {
				code: "pi.providers.sign-in-again",
				message: "providers: OpenAI Codex needs sign-in",
			});
		} finally {
			await watch.stop();
		}
	});

	it("changes the held picker rows and next request together when only the Copilot login changes", async () => {
		const id = "github-copilot";
		const kind = builtInKindOf(id)!;
		const provider = thingIdFor(pi, kind, id) as ProviderId;
		await save({ [id]: login });
		await writeModels(JSON.stringify({ providers: { [id]: { headers: { "x-test": "1" } } } }));
		await setupOf(provider, (now) => now.kind === "file");
		const client = await t.client(ann, context);
		const ref = await client.get(kind.contract, { workspace: pi, thing: provider }, context);
		await until(ref.info, (value) => value.status === "signedIn", within("Copilot login", context));
		const account = await t.host.get(ModelProviderAccount, { provider, providerType: id as ProviderTypeId }, context);
		const watch = await ref.models.watch(context);
		try {
			const first = watch.value.rows[0]!.model;
			const second = watch.value.rows[1]!.model;
			const before = await account.bound({ model: first }, context);
			for (const model of [first, second]) {
				await save({
					[id]: { ...login, access: `for-${model}`, availableModelIds: [model], availableClassifierModelIds: [] },
				});
				await until(
					ref.models,
					({ rows }) => rows.length === 1 && rows[0]?.model === model,
					within("the new account's model", context),
				);
				assert.deepEqual(account.typed.value, []);
				assert.equal(await keyOf(provider, model, (await account.bound({ model }, context))!), `for-${model}`);
			}
			await assert.rejects(keyOf(provider, first, before!), { code: "pi.providers.not-offered" });
		} finally {
			await watch.stop();
			await rm(path());
		}
	});

	it("reports an unsupported saved login as blocking a usable models.json key, and requests fail the same way", async () => {
		const id = "amazon-bedrock";
		const kind = builtInKindOf(id)!;
		const provider = thingIdFor(pi, kind, id) as ProviderId;
		await writeModels(JSON.stringify({ providers: { [id]: { apiKey: "bedrock-file-key" } } }));
		await setupOf(provider, (now) => now.kind === "file");
		const client = await t.client(ann, context);
		try {
			const ref = await client.get(kind.contract, { workspace: pi, thing: provider }, context);
			const catalog = await t.host.get(ProviderCatalog, { providerType: id as ProviderTypeId }, context);
			// A supported login proves the shared state updates before the unsupported one replaces it.
			await save({ [id]: { type: "api_key", key: "bedrock-shared-key" } });
			const supported = await until(
				catalog.shared,
				(now) => now !== null && now.method === "api_key" && !now.failed,
				within("the supported shared login", context),
			);
			assert.ok(supported !== null);
			await until(ref.source, (now) => now.kind === "shared", within("the supported shared source", context));
			await until(
				ref.info,
				(now) => now.status === "signedIn" && now.method === "api_key",
				within("the supported shared status", context),
			);
			await save({ [id]: login });
			const blocked = await until(
				catalog.shared,
				(now) => now === null || now.digest !== supported.digest,
				within("the unsupported shared login", context),
			);
			assert.ok(blocked !== null, "the unsupported login replaced the supported one");
			assert.equal(blocked.method, "oauth");
			assert.equal(blocked.failed, true);
			assert.equal(blocked.models, undefined, "the unsupported login did not filter models");
			await until(
				ref.info,
				(now) => now.status !== "signedIn" || ref.source.value.kind !== "shared",
				within("the unsupported login's Settings state", context),
			);
			assert.deepEqual(ref.source.value, { kind: "shared" });
			assert.equal(ref.info.value.status, "signInAgain");
			assert.equal(ref.info.value.method, "oauth");
			const { rows } = await until(
				ref.models,
				(now) => now.rows.length > 0,
				within("the provider's models", context),
			);
			const model = rows[0]!.model;
			const account = await t.host.get(
				ModelProviderAccount,
				{ provider, providerType: id as ProviderTypeId },
				context,
			);
			const bound = await account.bound({ model }, context);
			assert.ok(bound !== null);
			await assert.rejects(keyOf(provider, model, bound), { code: "pi.providers.sign-in-again" });
			// Without the saved login, the same file key signs in and signs the request.
			await rm(path());
			const fileSource = await until(
				ref.source,
				(now) => now.kind === "config-value",
				within("the file key's source", context),
			);
			assert.deepEqual(fileSource, { kind: "config-value", where: "file", variables: [], command: false });
			const after = await until(ref.info, (now) => now.status === "signedIn", within("the file key", context));
			assert.equal(after.method, "api_key");
			const boundAfter = await account.bound({ model }, context);
			assert.ok(boundAfter !== null);
			assert.equal(await keyOf(provider, model, boundAfter), "bedrock-file-key");
		} finally {
			await rm(path(), { force: true });
			await writeModels(undefined);
		}
	});

	it("resolves variables named only in auth.json from the login, process, then login shell", async () => {
		const provider = thingIdFor(pi, Anthropic, "anthropic") as ProviderId;
		await writeModels(JSON.stringify({ providers: { anthropic: { headers: { "x-test": "1" } } } }));
		await setupOf(provider, (now) => now.kind === "file");
		const store = await t.host.get(ModelProviderStore, {}, context);
		const request = async () =>
			(await store.catalogAuth({ provider }, within("shared variable", context))).auth.auth.apiKey;
		const name = "PI_ROAM_TEST_AGENT_ONLY";
		const previous = process.env[name];
		try {
			process.env[name] = "process";
			await save({ anthropic: { type: "api_key", key: `$${name}`, env: { [name]: "scoped" } } });
			assert.equal(await request(), "scoped");
			await save({ anthropic: { type: "api_key", key: `$${name}` } });
			assert.equal(await request(), "process");
			delete process.env[name];
			await save({ anthropic: { type: "api_key", key: "$PI_ROAM_TEST_UNSET_AGENT_ONLY" } });
			await assert.rejects(request(), { code: "pi.providers.key-missing" });
		} finally {
			if (previous === undefined) delete process.env[name];
			else process.env[name] = previous;
			await rm(path(), { force: true });
		}
	});

	it("uses a shared login's scoped env for a configured header, but not on another route", async () => {
		const provider = thingIdFor(pi, Anthropic, "anthropic") as ProviderId;
		const name = "PI_ROAM_TEST_HEADER_ONLY";
		const previous = process.env[name];
		delete process.env[name];
		try {
			await save({
				anthropic: { type: "api_key", key: "shared-key", env: { [name]: "header-value", HOME: "/scoped-home" } },
			});
			const configure = async (entry: object) => {
				await writeModels(JSON.stringify({ providers: { anthropic: entry } }));
				return setupOf(provider, (now) => now.kind === "file");
			};
			await configure({ headers: { "x-scoped": `$${name}`, "x-home": "$HOME" } });
			const store = await t.host.get(ModelProviderStore, {}, context);
			const resolved = (await store.catalogAuth({ provider }, context)).auth.auth;
			assert.deepEqual(resolved.headers, { "x-scoped": "header-value", "x-home": "/scoped-home" });
			await configure({
				baseUrl: "https://proxy.example",
				apiKey: "file-key",
				headers: { "x-scoped": `$${name}` },
			});
			await assert.rejects(store.catalogAuth({ provider }, context), { code: "pi.providers.key-missing" });
		} finally {
			if (previous === undefined) delete process.env[name];
			else process.env[name] = previous;
			await rm(path(), { force: true });
		}
	});

	it("reports Vertex ADC and Bedrock credential-chain shared logins from real resolution", async () => {
		const store = await t.host.get(ModelProviderStore, {}, context);
		const client = await t.client(ann, context);
		const ambient = [
			"GOOGLE_CLOUD_API_KEY",
			"GOOGLE_APPLICATION_CREDENTIALS",
			"GOOGLE_CLOUD_PROJECT",
			"GOOGLE_CLOUD_LOCATION",
			"GCLOUD_PROJECT",
			"AWS_BEARER_TOKEN_BEDROCK",
			"AWS_PROFILE",
			"AWS_ACCESS_KEY_ID",
			"AWS_SECRET_ACCESS_KEY",
			"AWS_SESSION_TOKEN",
			"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
			"AWS_CONTAINER_CREDENTIALS_FULL_URI",
			"AWS_WEB_IDENTITY_TOKEN_FILE",
		] as const;
		const previousEnv = new Map(ambient.map((name) => [name, process.env[name]]));
		for (const name of ambient) delete process.env[name];
		const vertexId = "google-vertex";
		const vertexKind = builtInKindOf(vertexId)!;
		const vertex = thingIdFor(pi, vertexKind, vertexId) as ProviderId;
		const adc = join(t.home, "adc.json");
		try {
			await writeFile(adc, "{}");
			await writeModels(JSON.stringify({ providers: { [vertexId]: { headers: { "x-test": "1" } } } }));
			await setupOf(vertex, (now) => now.kind === "file");
			await save({
				[vertexId]: {
					type: "api_key",
					env: { GOOGLE_APPLICATION_CREDENTIALS: adc, GOOGLE_CLOUD_PROJECT: "p", GOOGLE_CLOUD_LOCATION: "us" },
				},
			});
			const vertexRef = await client.get(vertexKind.contract, { workspace: pi, thing: vertex }, context);
			await until(vertexRef.info, (info) => info.status === "signedIn", within("Vertex login", context));
			assert.equal((await store.catalogAuth({ provider: vertex }, context)).auth.source, "stored credential");
			// The ADC file changes without auth.json changing: its status follows the file.
			await rm(adc, { force: true });
			await until(vertexRef.info, (info) => info.status === "signInAgain", within("Vertex missing ADC", context));
			await writeFile(adc, "{}");
			await until(vertexRef.info, (info) => info.status === "signedIn", within("Vertex ADC restored", context));
			await rm(path(), { force: true });

			const bedrockId = "amazon-bedrock";
			const bedrockKind = builtInKindOf(bedrockId)!;
			const bedrock = thingIdFor(pi, bedrockKind, bedrockId) as ProviderId;
			await writeModels(JSON.stringify({ providers: { [bedrockId]: { headers: { "x-test": "1" } } } }));
			await setupOf(bedrock, (now) => now.kind === "file");
			await save({ [bedrockId]: { type: "api_key" } });
			const bedrockRef = await client.get(bedrockKind.contract, { workspace: pi, thing: bedrock }, context);
			await until(
				bedrockRef.info,
				(info) => info.status === "signInAgain",
				within("Bedrock missing credentials", context),
			);
			process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token";
			assert.equal(
				(await store.catalogAuth({ provider: bedrock }, context)).auth.source,
				"AWS_BEARER_TOKEN_BEDROCK",
			);
			await until(bedrockRef.info, (info) => info.status === "signedIn", within("Bedrock credentials", context));
		} finally {
			for (const [name, value] of previousEnv) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			await rm(path(), { force: true });
			await rm(adc, { force: true });
		}
	});

	it("shares a native API explicitly named at the default address, but not another API or reroute", async () => {
		const provider = thingIdFor(pi, Anthropic, "anthropic") as ProviderId;
		await save({ anthropic: { type: "api_key", key: "native-key" } });
		const store = await t.host.get(ModelProviderStore, {}, context);
		const configure = async (entry: object) => {
			await writeModels(JSON.stringify({ providers: { anthropic: entry } }));
			return setupOf(provider, (now) => now.kind === "file");
		};
		await configure({ api: "anthropic-messages", baseUrl: "https://api.anthropic.com" });
		assert.equal((await store.catalogAuth({ provider }, context)).auth.auth.apiKey, "native-key");
		await configure({ api: "openai-completions", baseUrl: "https://api.anthropic.com" });
		await assert.rejects(store.catalogAuth({ provider }, context), { code: "pi.providers.sign-in-again" });
		await configure({ api: "anthropic-messages", baseUrl: "https://proxy.example" });
		await assert.rejects(store.catalogAuth({ provider }, context), { code: "pi.providers.sign-in-again" });
		await configure({
			models: [{ id: "native-model", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }],
		});
		assert.equal((await store.catalogAuth({ provider }, context)).auth.auth.apiKey, "native-key");
		await rm(path(), { force: true });
	});

	it("shares the Google AI Ultra login through model overrides and its native API at the default address", async () => {
		const id = "google-ai-ultra";
		const kind = builtInKindOf(id)!;
		const provider = thingIdFor(pi, kind, id) as ProviderId;
		await save({ [id]: login });
		await writeModels(
			JSON.stringify({
				providers: {
					[id]: { api: "google-interactions", modelOverrides: { "gemini-helium": { contextWindow: 500000 } } },
				},
			}),
		);
		await setupOf(provider, (now) => now.kind === "file");
		const client = await t.client(ann, context);
		const ref = await client.get(kind.contract, { workspace: pi, thing: provider }, context);
		await until(ref.info, (value) => value.status === "signedIn", within("Google AI Ultra login", context));
		assert.deepEqual(await until(ref.source, (value) => value.kind === "shared", context), { kind: "shared" });
		const store = await t.host.get(ModelProviderStore, {}, context);
		assert.deepEqual((await store.catalogAuth({ provider }, context)).auth.auth, {
			headers: { Authorization: `Bearer ${login.access}` },
		});
		await rm(path(), { force: true });
	});

	it("rejects the old account when a shared command changes accounts or signs out during a request", async () => {
		const provider = thingIdFor(pi, Anthropic, "anthropic") as ProviderId;
		await writeModels(JSON.stringify({ providers: { anthropic: { headers: { "x-test": "1" } } } }));
		await setupOf(provider, (now) => now.kind === "file");
		const store = await t.host.get(ModelProviderStore, {}, context);
		const request = async () => (await store.catalogAuth({ provider }, context)).auth.auth.apiKey;
		const switchTo = async (entries: object) => {
			await writeFile(`${path()}.next`, JSON.stringify(entries));
			await save({ anthropic: { type: "api_key", key: `!mv '${path()}.next' '${path()}' && printf previous` } });
		};
		await switchTo({ anthropic: { type: "api_key", key: "next" } });
		assert.equal(await request(), "next");
		await switchTo({});
		await assert.rejects(request(), { code: "pi.providers.sign-in-again" });
		await rm(path());
	});

	it("shares sign-ins both ways, only using models.json in the absence of a saved credential", async () => {
		const provider = thingIdFor(pi, Anthropic, "anthropic") as ProviderId;
		const another = { type: "api_key", key: "other" };
		await save({ anthropic: { type: "api_key", key: "shared" }, another });
		const configure = async (entry: object) => {
			await writeModels(JSON.stringify({ providers: { anthropic: entry } }));
			return setupOf(provider, (now) => now.kind === "file");
		};
		const setup = await configure({ headers: { "x-test": "1" } });
		const account = await t.host.get(ModelProviderAccount, { provider, providerType: ANTHROPIC_TYPE }, context);
		const key = async () => keyOf(provider, SONNET, (await account.bound({ model: SONNET }, context))!);
		assert.equal(await key(), "shared");
		const store = await t.host.get(ModelProviderStore, {}, context);
		const signIn = await holdProviderSignIn(
			t.host,
			{
				provider,
				providerType: ANTHROPIC_TYPE,
				flow: flowOf(Anthropic),
				credential: { type: "api_key", key: "from-roam" },
			},
			context,
		);
		await store.signInAt({ signIn, revision: setup.kind === "file" ? setup.revision : NO_CONFIG }, context);
		assert.equal(await key(), "from-roam");
		assert.deepEqual(JSON.parse(await readFile(path(), "utf8")), {
			anthropic: { type: "api_key", key: "from-roam" },
			another,
		});
		assert.equal((await store.rows.one.page({ provider }, 1, context)).items[0]?.keyFrom, "none");
		await configure({ apiKey: "file" });
		assert.equal(await key(), "from-roam");
		await save({ another });
		assert.equal(await key(), "file");
		await configure({ headers: { "x-test": "1" } });
		await assert.rejects(key(), { code: "pi.providers.sign-in-again" });
		await save({ anthropic: { type: "api_key", key: "from-agent" } });
		assert.equal(await key(), "from-agent");
		await configure({ baseUrl: "https://api.anthropic.com" });
		assert.equal(await key(), "from-agent");
		await configure({ baseUrl: "https://proxy.example" });
		await assert.rejects(key(), {
			code: "pi.providers.sign-in-again",
			message: "providers: Anthropic needs sign-in",
		});
		await rm(path());
	});

	it("retries a temporarily failing key command without another sign-in", async () => {
		const ready = `${path()}.ready`;
		await save({ anthropic: { type: "api_key", key: `!test -f '${ready}' && printf new-key` } });
		await writeModels(JSON.stringify({ providers: { anthropic: { headers: { "x-test": "1" } } } }));
		const provider = thingIdFor(pi, Anthropic, "anthropic") as ProviderId;
		await setupOf(provider, (now) => now.kind === "file");
		const store = await t.host.get(ModelProviderStore, {}, context);
		await holding(async (ref) => {
			await until(ref.info, (v) => v.status === "signedIn", within("login", context));
			await assert.rejects(store.catalogAuth({ provider }, context), { code: "pi.providers.key-failed" });
			await until(ref.problem, (v) => v?.kind === "failed", within("failed key", context));
			await writeFile(ready, "");
			assert.equal((await store.catalogAuth({ provider }, context)).auth.auth.apiKey, "new-key");
			await until(ref.problem, (v) => v === null, within("recovery", context));
			await until(ref.info, (v) => v.status === "signedIn", within("replacement", context));
		});
		await rm(ready);
		await rm(path());
	});

	it("clears the old key's problem on account change and logout before another request", async () => {
		const provider = thingIdFor(pi, Anthropic, "anthropic") as ProviderId;
		await writeModels(JSON.stringify({ providers: { anthropic: { headers: { "x-test": "1" } } } }));
		await setupOf(provider, (now) => now.kind === "file");
		const store = await t.host.get(ModelProviderStore, {}, context);
		await holding(async (ref) => {
			for (const next of [{ anthropic: { type: "api_key", key: "replacement" } }, {}]) {
				await save({ anthropic: { type: "api_key", key: "!exit 1" } });
				await assert.rejects(store.catalogAuth({ provider }, context), { code: "pi.providers.key-failed" });
				await until(ref.problem, (v) => v?.kind === "failed", within("key failed", context));
				const before = store.sharedDigests.value[ANTHROPIC_TYPE]?.digest;
				await save(next);
				await until(store.sharedDigests, (v) => v[ANTHROPIC_TYPE]?.digest !== before, within("new login", context));
				assert.equal(store.problems.value[provider], undefined);
				await until(ref.problem, (v) => v === null, within("old failure gone", context));
			}
		});
		await rm(path());
	});

	it("keeps a pre-existing Vault secret untouched and never selects it after logout", async () => {
		const provider = thingIdFor(pi, Anthropic, "anthropic") as ProviderId;
		await writeModels(JSON.stringify({ providers: { anthropic: { headers: { "x-test": "1" } } } }));
		await setupOf(provider, (now) => now.kind === "file");
		const store = await t.host.get(ModelProviderStore, {}, context);
		// Recreate the row written by a default-route sign-in before account sharing.
		await store.remove({ provider }, context);
		const attempt = (key: string) =>
			holdProviderSignIn(
				t.host,
				{
					provider,
					providerType: ANTHROPIC_TYPE,
					flow: flowOf(Anthropic),
					credential: { type: "api_key", key },
				},
				context,
			);
		await store.create(await attempt("old-vault"), context);
		const token = async () => (await store.tokens.one.page({ provider }, 1, context)).items[0]?.token;
		const old = await token();
		assert.ok(old);
		await save({ anthropic: { type: "api_key", key: "shared" } });
		assert.equal((await store.catalogAuth({ provider }, context)).auth.auth.apiKey, "shared");
		await rm(path());
		await assert.rejects(store.catalogAuth({ provider }, context), { code: "pi.providers.sign-in-again" });
		await holding(async (ref) => {
			await until(ref.info, (v) => v.status === "signInAgain", within("logged out", context));
			assert.equal(ref.source.value.kind, "none");
		});
		await store.replace(await attempt("fresh"), context);
		assert.equal((await store.catalogAuth({ provider }, context)).auth.auth.apiKey, "fresh");
		assert.equal(await token(), old);
		assert.deepEqual(JSON.parse(await readFile(path(), "utf8")), { anthropic: { type: "api_key", key: "fresh" } });
		await rm(path());
		await writeModels(undefined);
	});
});

describe("an entry named as a built-in provider", () => {
	it("is kept under its derived id: its entry composed, its key the file's", async () => {
		await writeModels(
			JSON.stringify({
				providers: {
					anthropic: {
						baseUrl: "https://proxy.example/anthropic",
						apiKey: "sk-file-literal",
						modelOverrides: { [SONNET]: { contextWindow: 500000 } },
					},
				},
			}),
		);
		const thing = thingIdFor(pi, Anthropic, "anthropic");
		const setup = await setupOf(thing, (now) => now.kind === "file");
		assert.equal(setup.kind === "file" ? setup.layer : undefined, "pi");
		const kept = await (await t.host.get(Things, {}, context)).keptOf({ thing }, context);
		assert.deepEqual(kept, { keeper: "pi.providers", layer: "pi", file: "models.json" });
		const account = await t.host.get(
			ModelProviderAccount,
			{ provider: thing as ProviderId, providerType: ANTHROPIC_TYPE },
			context,
		);
		const view = await account.model({ model: SONNET }, context);
		assert.equal(view?.effective.contextWindow, 500000);
		assert.notEqual(view?.catalog?.contextWindow, 500000, "the catalog's value is the default shown");
		const bound = await account.bound({ model: SONNET }, context);
		assert.equal((bound?.definition as { baseUrl?: string }).baseUrl, "https://proxy.example/anthropic");
		assert.equal(await keyOf(thing, SONNET, bound!), "sk-file-literal");
		await holding(async (ref) => {
			assert.deepEqual(await until(ref.source, () => true, context), {
				kind: "config-value",
				where: "file",
				variables: [],
				command: false,
			});
			const info = await until(ref.info, (now) => now.status === "signedIn", within("signed in", context));
			assert.equal(info.providerName, "Anthropic");
			const config = await until(ref.config!, () => true, context);
			assert.equal(config.connection.baseUrl, "https://proxy.example/anthropic");
			assert.equal(JSON.stringify(config).includes("sk-file-literal"), false, "never its key");
			await assert.rejects(
				ref.setConnection!({ baseUrl: "https://elsewhere.example" }, context),
				(error: { readonly code?: unknown }) => error.code === "pi.providers.kept-field",
			);
		});
		const report = await keeperEntries();
		assert.deepEqual(
			report?.layers.find(({ layer }) => layer === "pi")?.leaves,
			[{ at: "/providers/anthropic", present: true }],
			"only that the entry is set is shown",
		);
		assert.equal(JSON.stringify(report).includes("sk-file-literal"), false);
		assert.deepEqual(t.errors, []);
	});

	it("is pending while its entry is invalid, then the same thing again", async () => {
		const good = { providers: { anthropic: { baseUrl: "https://proxy.example/anthropic", apiKey: "sk-x" } } };
		await writeModels(JSON.stringify(good));
		const thing = thingIdFor(pi, Anthropic, "anthropic");
		const before = await setupOf(thing, (now) => now.kind === "file");
		await writeModels(JSON.stringify({ providers: { anthropic: { baseUrl: 5, apiKey: "sk-x" } } }));
		await setupOf(thing, (now) => now.kind === "pending");
		const account = await t.host.get(
			ModelProviderAccount,
			{ provider: thing as ProviderId, providerType: ANTHROPIC_TYPE },
			context,
		);
		await until(account.catalog, (now) => now.kind === "failed", within("its models gone", context));
		await holding((ref) => until(ref.info, (now) => now.status === "signInAgain", within("not usable", context)));
		await assert.rejects(
			keyOf(thing, SONNET, { revision: "any", setup: "any" as ConfigRevision }),
			(error: { readonly code?: unknown }) => error.code === "pi.providers.kept-pending",
		);
		const report = await keeperEntries();
		assert.deepEqual(
			report?.entries.map(({ reporter, at, status }) => [reporter, at, status]),
			[["pi.providers.keeper", "/providers/anthropic", "not-applied"]],
		);
		await writeModels(JSON.stringify(good));
		const again = await setupOf(thing, (now) => now.kind === "file");
		assert.equal(again.kind === "file" && before.kind === "file" && again.revision === before.revision, true);
		assert.deepEqual(t.errors, []);
	});

	it("moves no revision for a comment-only edit, and comes back under the same id once removed", async () => {
		const entry = '{ "providers": { "anthropic": { "baseUrl": "https://proxy.example/a", "apiKey": "sk-y" } } }';
		await writeModels(entry);
		const thing = thingIdFor(pi, Anthropic, "anthropic");
		const first = await setupOf(
			thing,
			(now) => now.kind === "file" && now.route.baseUrl === "https://proxy.example/a",
		);
		await writeModels(`// Ana's proxy\n${entry}`);
		const same = await setupOf(thing, (now) => now.kind === "file");
		assert.equal(same.kind === "file" && first.kind === "file" && same.revision === first.revision, true);
		await writeModels('{ "providers": {} }');
		const things = await t.host.get(Things, {}, context);
		assert.equal(await things.keptOf({ thing }, context), null, "removed with its entry");
		await writeModels(entry);
		assert.deepEqual(await things.keptOf({ thing }, context), {
			keeper: "pi.providers",
			layer: "pi",
			file: "models.json",
		});
		assert.deepEqual(t.errors, []);
	});
});

describe("a refused entry", () => {
	// A reviewer's reproduction: a model-level key would have shown in Configure's view and the config tool.
	it("is refused for a key in a model, and its report holds no value of the entry", async () => {
		await writeModels(
			JSON.stringify({
				providers: { anthropic: { apiKey: "test-top", models: [{ id: "m", apiKey: "TEST-MISPLACED" }] } },
			}),
		);
		assert.equal((await keeperEntries())?.entries[0]?.status, "not-applied");
		await writeModels(
			JSON.stringify({ providers: { anthropic: { models: [{ id: "id-SENTINEL" }, { id: "id-SENTINEL" }] } } }),
		);
		const report = JSON.stringify(await keeperEntries());
		assert.equal(report.includes("SENTINEL") || report.includes("TEST-MISPLACED"), false, "value-free");
		assert.deepEqual(t.errors, []);
	});
});

describe("an entry of another name", () => {
	it("is a compatible endpoint offering its models, its key the file's, a variable read from the login shell", async () => {
		await writeModels(
			JSON.stringify({
				providers: {
					ollama: {
						baseUrl: "http://localhost:11434/v1",
						api: "openai-completions",
						apiKey: "ollama",
						models: [{ id: "qwen2.5-coder:7b" }],
					},
					vllm: {
						baseUrl: "http://localhost:8000/v1",
						api: "openai-completions",
						apiKey: "$HOME",
						models: [{ id: "served" }],
					},
				},
			}),
		);
		const thing = thingIdFor(pi, CompatibleKind, "ollama");
		await setupOf(thing, (now) => now.kind === "file");
		const account = await t.host.get(
			ModelProviderAccount,
			{ provider: thing as ProviderId, providerType: COMPATIBLE_TYPE },
			context,
		);
		const model = "qwen2.5-coder:7b" as ModelId;
		const bound = await account.bound({ model }, context);
		assert.equal((bound?.definition as { baseUrl?: string }).baseUrl, "http://localhost:11434/v1");
		assert.equal(await keyOf(thing, model, bound!), "ollama");
		const vllm = thingIdFor(pi, CompatibleKind, "vllm");
		await setupOf(vllm, (now) => now.kind === "file");
		const vllmAccount = await t.host.get(
			ModelProviderAccount,
			{ provider: vllm as ProviderId, providerType: COMPATIBLE_TYPE },
			context,
		);
		const served = await vllmAccount.bound({ model: "served" as ModelId }, context);
		// A variable of the login shell, followed for the entry and read when the request resolves its key.
		assert.equal(await keyOf(vllm, "served" as ModelId, served!), process.env.HOME);
		assert.deepEqual(t.errors, []);
	});
});

describe("the administrator's file", () => {
	let admin: string;
	let a: TestServer;

	before(async () => {
		admin = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-admin-")));
		// The device policy's file: no literal key there (every user of the machine reads it).
		await writeFile(
			join(admin, "models.json"),
			JSON.stringify({ providers: { anthropic: { baseUrl: "https://admin.example", apiKey: "$ADMIN_KEY" } } }),
			{ mode: 0o644 },
		);
		a = await testServer({ leaveOut: signInBuiltIns(), admin: { folder: admin } }, context);
	});

	after(async () => {
		await a?.close(context);
		await rm(admin, { recursive: true, force: true });
	});

	it("wins over the Pi's by name: the provider is kept from its layer", async () => {
		await writeFile(
			join(a.dataDir, "models.json"),
			JSON.stringify({ providers: { anthropic: { baseUrl: "https://pi.example", apiKey: "sk-pi" } } }),
		);
		assert.ok((await (await a.host.registry(ServerRuntime, context)).value.config.check(context)).checked);
		const piHere = await (await a.host.get(Things, {}, context)).pi({}, context);
		const thing = thingIdFor(piHere, Anthropic, "anthropic");
		const setup = (await a.host.get(ProviderSetup, { provider: thing as ProviderId }, context)).setup;
		const now = await until(setup, (one) => one.kind === "file", within("kept", context));
		assert.equal(now.kind === "file" ? now.layer : undefined, "admin");
		assert.equal(now.kind === "file" ? now.route.baseUrl : undefined, "https://admin.example");
		assert.deepEqual(a.errors, []);
	});

	it("holds its things while it can't be read at a restart", async () => {
		const piHere = await (await a.host.get(Things, {}, context)).pi({}, context);
		const thing = thingIdFor(piHere, Anthropic, "anthropic");
		await writeFile(join(admin, "models.json"), "{ not json", { mode: 0o644 });
		a = await a.restart(context);
		assert.ok((await (await a.host.registry(ServerRuntime, context)).value.config.check(context)).checked);
		const things = await a.host.get(Things, {}, context);
		assert.deepEqual(await things.keptOf({ thing }, context), {
			keeper: "pi.providers",
			layer: "admin",
			file: "models.json",
		});
		const report = (await (await a.host.registry(ServerRuntime, context)).value.config.reports(context)).find(
			({ name }) => name === "models.json",
		);
		assert.equal(report?.entries.find(({ at }) => at === "/providers/anthropic")?.status, "held");
		assert.deepEqual(a.errors, []);
	});
});

describe("a kept provider named and signed in", () => {
	it("is the thing its key names, as a configuration names it (pi.providers.anthropic:anthropic)", async () => {
		await writeModels(JSON.stringify({ providers: { anthropic: { baseUrl: "https://proxy.example/named" } } }));
		const named = namedThing({ thing: "pi.providers.anthropic:anthropic" });
		assert.ok(named.kind === "keyed");
		const thing = keyedThingId(pi, named);
		assert.equal(thing, thingIdFor(pi, Anthropic, "anthropic"));
		await setupOf(thing, (now) => now.kind === "file");
		assert.notEqual(await (await t.host.get(Things, {}, context)).keptOf({ thing }, context), null);
	});

	it("drops a credential signed in for its address when the file moves it, under the same id", async () => {
		await writeModels(JSON.stringify({ providers: { anthropic: { baseUrl: "https://proxy.example/a" } } }));
		const thing = thingIdFor(pi, Anthropic, "anthropic") as ProviderId;
		const setup = await setupOf(
			thing,
			(now) => now.kind === "file" && now.route.baseUrl === "https://proxy.example/a",
		);
		const store = await t.host.get(ModelProviderStore, {}, context);
		const signIn = await holdProviderSignIn(
			t.host,
			{
				provider: thing,
				providerType: ANTHROPIC_TYPE,
				flow: flowOf(Anthropic),
				credential: { type: "api_key", key: "sk-a" },
			},
			context,
		);
		await store.signInAt({ signIn, revision: setup.kind === "file" ? setup.revision : NO_CONFIG }, context);
		const rowOf = async () => (await store.rows.one.page({ provider: thing }, 1, context)).items[0];
		assert.equal((await rowOf())?.keyFrom, "secret");
		await writeModels(JSON.stringify({ providers: { anthropic: { baseUrl: "https://proxy.example/b" } } }));
		await setupOf(thing, (now) => now.kind === "file" && now.route.baseUrl === "https://proxy.example/b");
		assert.equal((await rowOf())?.keyFrom, "none", "the credential for the former address dropped");
		assert.equal(thingIdFor(pi, Anthropic, "anthropic"), thing);
		assert.deepEqual(t.errors, []);
	});

	it("refuses an overlong display name before settling an existing provider's credential", async () => {
		await writeModels(JSON.stringify({ providers: { anthropic: { baseUrl: "https://proxy.example/a" } } }));
		const thing = thingIdFor(pi, Anthropic, "anthropic") as ProviderId;
		const setup = await setupOf(
			thing,
			(now) => now.kind === "file" && now.route.baseUrl === "https://proxy.example/a",
		);
		const store = await t.host.get(ModelProviderStore, {}, context);
		const signIn = await holdProviderSignIn(
			t.host,
			{
				provider: thing,
				providerType: ANTHROPIC_TYPE,
				flow: flowOf(Anthropic),
				credential: { type: "api_key", key: "sk-a" },
			},
			context,
		);
		await store.signInAt({ signIn, revision: setup.kind === "file" ? setup.revision : NO_CONFIG }, context);
		const rowOf = async () => (await store.rows.one.page({ provider: thing }, 1, context)).items[0];
		assert.equal((await rowOf())?.keyFrom, "secret");
		await writeModels(
			JSON.stringify({
				providers: { anthropic: { name: "a".repeat(201), baseUrl: "https://proxy.example/b" } },
			}),
		);
		const entry = (await keeperEntries())?.entries.find(({ at }) => at === "/providers/anthropic");
		assert.equal(entry?.status, "not-applied");
		assert.equal((await rowOf())?.keyFrom, "secret", "the credential stays signed in for its address");
		await writeModels(JSON.stringify({ providers: { anthropic: { baseUrl: "https://proxy.example/a" } } }));
		const restored = await setupOf(
			thing,
			(now) => now.kind === "file" && now.route.baseUrl === "https://proxy.example/a",
		);
		assert.equal(restored.kind === "file" ? restored.route.baseUrl : undefined, "https://proxy.example/a");
		assert.equal((await rowOf())?.keyFrom, "secret", "still signed in for its address");
		assert.deepEqual(t.errors, []);
	});

	it("shows only that its entry is set in the lines pi-roam config and the agents print", async () => {
		await writeModels(
			JSON.stringify({ providers: { anthropic: { baseUrl: "https://x.example", apiKey: "sk-LINE-SENTINEL" } } }),
		);
		const lines = configReportLines(await (await reader()).reports(context)).join("\n");
		assert.match(lines, /providers\/anthropic.*\(set\)/);
		assert.equal(lines.includes("SENTINEL") || lines.includes("x.example"), false, "no value of the entry");
	});

	it("updates existing kept provider names when models.json changes, while preserving intentional manual renames", async () => {
		const baseEntry = {
			baseUrl: "http://127.0.0.1:8080/v1",
			api: "openai-completions",
			models: [{ id: "nemochonk" }],
		};
		const things = await t.host.get(Things, {}, context);
		const thing = thingIdFor(pi, CompatibleKind, "local-nemochonk");

		// Simulate an existing kept provider created before `name` was set in models.json.
		await writeModels(JSON.stringify({ providers: { "local-nemochonk": baseEntry } }));
		await setupOf(thing, (now) => now.kind === "file");
		assert.equal(await things.nameOf({ thing }, context), "local-nemochonk");

		// Adding `name` in models.json renames the existing kept thing.
		await writeModels(
			JSON.stringify({ providers: { "local-nemochonk": { ...baseEntry, name: "Local Nemochonk" } } }),
		);
		assert.equal(await things.nameOf({ thing }, context), "Local Nemochonk");

		// Editing `name` again updates the display name, including after a server restart.
		t = await t.restart(context);
		const restartedThings = await t.host.get(Things, {}, context);
		await writeModels(JSON.stringify({ providers: { "local-nemochonk": { ...baseEntry, name: "Nemochonk v2" } } }));
		assert.equal(await restartedThings.nameOf({ thing }, context), "Nemochonk v2");

		// Removing `name` reverts to the default key name.
		await writeModels(JSON.stringify({ providers: { "local-nemochonk": baseEntry } }));
		assert.equal(await restartedThings.nameOf({ thing }, context), "local-nemochonk");

		// Re-applying a file name, then manually renaming in Roam, preserves the manual rename across future edits.
		await writeModels(
			JSON.stringify({ providers: { "local-nemochonk": { ...baseEntry, name: "Local Nemochonk" } } }),
		);
		assert.equal(await restartedThings.nameOf({ thing }, context), "Local Nemochonk");
		await restartedThings.rename({ thing, name: "My Custom GPU Box" }, context);
		assert.equal(await restartedThings.nameOf({ thing }, context), "My Custom GPU Box");

		await writeModels(JSON.stringify({ providers: { "local-nemochonk": { ...baseEntry, name: "Nemochonk v3" } } }));
		assert.equal(await restartedThings.nameOf({ thing }, context), "My Custom GPU Box");
		assert.deepEqual(t.errors, []);
	});
});

describe("the keeper's report", () => {
	it("comes for every generation: no file, an empty one, a comment-only edit", async () => {
		await writeModels(undefined);
		await writeModels('{ "providers": {} }');
		await writeModels('// nothing yet\n{ "providers": {} }');
		assert.deepEqual((await keeperEntries())?.pending, []);
		assert.deepEqual(t.errors, []);
	});
});
