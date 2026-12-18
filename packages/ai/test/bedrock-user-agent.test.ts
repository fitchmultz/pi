import type * as Bedrock from "@aws-sdk/client-bedrock-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bedrockMock = vi.hoisted(() => ({
	constructorCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock("@aws-sdk/client-bedrock-runtime", async (importOriginal) => {
	class BedrockRuntimeClient {
		constructor(config: Record<string, unknown>) {
			bedrockMock.constructorCalls.push(config);
		}

		send(): Promise<never> {
			return Promise.reject(new Error("mock send"));
		}
	}

	return { ...(await importOriginal<typeof Bedrock>()), BedrockRuntimeClient };
});

import { getModel, stream as streamBedrock } from "../src/compat.ts";
import type { ClientIdentity } from "../src/utils/identity.ts";
import { PI_AI_VERSION } from "../src/utils/version.ts";

/** The `customUserAgent` the Bedrock client was created with for a request with `identity`. */
async function customUserAgent(identity?: ClientIdentity): Promise<unknown> {
	bedrockMock.constructorCalls.length = 0;
	await streamBedrock(
		getModel("amazon-bedrock", "us.anthropic.claude-opus-4-8"),
		{ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] },
		{ cacheRetention: "none", identity },
	).result();
	expect(bedrockMock.constructorCalls).toHaveLength(1);
	return bedrockMock.constructorCalls[0].customUserAgent;
}

beforeEach(() => {
	vi.stubEnv("AWS_REGION", "us-east-1");
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("bedrock user agent", () => {
	it("appends pi and the client token to the AWS SDK user agent", async () => {
		expect(await customUserAgent()).toEqual([["pi", PI_AI_VERSION], ["pi-ai"]]);
		expect(await customUserAgent({ version: "9.9.9", client: "pi-coding-agent" })).toEqual([
			["pi", "9.9.9"],
			["pi-coding-agent"],
		]);
		expect(await customUserAgent({ userAgent: "short", client: "pi-durable" })).toEqual([["pi"], ["pi-durable"]]);
	});

	it("appends no client token when the client is empty", async () => {
		expect(await customUserAgent({ version: "9.9.9", client: "" })).toEqual([["pi", "9.9.9"]]);
		expect(await customUserAgent({ userAgent: "short", client: "" })).toEqual([["pi"]]);
	});

	it("passes a custom user agent unchanged", async () => {
		expect(await customUserAgent({ userAgent: { custom: "acme/1.0" }, client: "pi-coding-agent" })).toBe("acme/1.0");
	});
});
