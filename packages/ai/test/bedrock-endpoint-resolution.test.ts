import type * as Bedrock from "@aws-sdk/client-bedrock-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bedrockMock = vi.hoisted(() => ({
	constructorCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock("@aws-sdk/client-bedrock-runtime", async (importOriginal) => {
	class BedrockRuntimeClient {
		destroy = vi.fn<() => void>();

		constructor(config: Record<string, unknown>) {
			bedrockMock.constructorCalls.push(config);
		}

		send(): Promise<never> {
			return Promise.reject(new Error("mock send"));
		}
	}

	return { ...(await importOriginal<typeof Bedrock>()), BedrockRuntimeClient };
});

import type { BedrockOptions } from "../src/api/bedrock-converse-stream.ts";
import { getModel, stream as streamBedrock } from "../src/compat.ts";
import type { Context, Model } from "../src/types.ts";

const context: Context = {
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
};

beforeEach(() => {
	vi.stubEnv("AWS_REGION", undefined);
	vi.stubEnv("AWS_DEFAULT_REGION", undefined);
	vi.stubEnv("AWS_PROFILE", undefined);
});

afterEach(() => {
	vi.unstubAllEnvs();
});

async function captureClientConfig(
	model: Model<"bedrock-converse-stream">,
	options: BedrockOptions = {},
): Promise<Record<string, unknown>> {
	bedrockMock.constructorCalls.length = 0;
	await streamBedrock(model, context, { cacheRetention: "none", ...options }).result();
	expect(bedrockMock.constructorCalls).toHaveLength(1);
	return bedrockMock.constructorCalls[0];
}

describe("bedrock endpoint resolution", () => {
	it("assigns eu-central-1 runtime URLs to built-in EU inference profiles", () => {
		const model = getModel("amazon-bedrock", "eu.anthropic.claude-sonnet-4-5-20250929-v1:0");

		expect(model.baseUrl).toBe("https://bedrock-runtime.eu-central-1.amazonaws.com");
	});

	it("does not pin standard AWS endpoints when AWS_REGION is configured", async () => {
		vi.stubEnv("AWS_REGION", "us-east-2");
		const model = getModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");

		const config = await captureClientConfig(model);

		expect(config.region).toBe("us-east-2");
		expect(config.endpoint).toBeUndefined();
	});

	it("derives region from a built-in EU endpoint when no region or profile is configured", async () => {
		const model = getModel("amazon-bedrock", "eu.anthropic.claude-sonnet-4-5-20250929-v1:0");

		const config = await captureClientConfig(model);

		expect(config.endpoint).toBe("https://bedrock-runtime.eu-central-1.amazonaws.com");
		expect(config.region).toBe("eu-central-1");
	});

	it("handles missing regions for explicit, scoped, and ambient profiles", async () => {
		const model = getModel("amazon-bedrock", "eu.anthropic.claude-sonnet-4-5-20250929-v1:0");

		let config = await captureClientConfig(model, { profile: "bedrock-profile" });

		expect(config.profile).toBe("bedrock-profile");
		expect(config.endpoint).toBe("https://bedrock-runtime.eu-central-1.amazonaws.com");
		expect(config.region).toBe("eu-central-1");

		config = await captureClientConfig(model, { env: { AWS_PROFILE: "scoped-bedrock-profile" } });

		expect(config.profile).toBe("scoped-bedrock-profile");
		expect(config.endpoint).toBe("https://bedrock-runtime.eu-central-1.amazonaws.com");
		expect(config.region).toBe("eu-central-1");

		vi.stubEnv("AWS_PROFILE", "ambient-bedrock-profile");
		config = await captureClientConfig(model);

		expect(config.profile).toBe("ambient-bedrock-profile");
		expect(config.endpoint).toBeUndefined();
		expect(config.region).toBeUndefined();
	});

	it("still passes custom Bedrock endpoints through to the SDK client", async () => {
		vi.stubEnv("AWS_REGION", "us-west-2");
		const baseModel = getModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			baseUrl: "https://bedrock-vpc.example.com",
		};

		const config = await captureClientConfig(model);

		expect(config.endpoint).toBe("https://bedrock-vpc.example.com");
		expect(config.region).toBe("us-west-2");
	});

	it("extracts region from inference profile ARN regardless of AWS_REGION", async () => {
		vi.stubEnv("AWS_REGION", "us-east-1");
		const baseModel = getModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			id: "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abc123",
		};

		const config = await captureClientConfig(model);

		expect(config.region).toBe("us-west-2");
	});

	it("extracts region from GovCloud inference profile ARN", async () => {
		vi.stubEnv("AWS_REGION", "us-east-1");
		const baseModel = getModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			id: "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:application-inference-profile/abc123",
		};

		const config = await captureClientConfig(model);

		expect(config.region).toBe("us-gov-west-1");
	});

	it("preserves ambient AWS auth for custom model IDs through compat dispatch", async () => {
		vi.stubEnv("AWS_PROFILE", "bedrock-profile");
		const baseModel = getModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			id: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/example",
		};

		const config = await captureClientConfig(model);

		expect(config.profile).toBe("bedrock-profile");
		expect(config.token).toBeUndefined();
		expect(config.authSchemePreference).toBeUndefined();
	});

	it("uses the generic API key option as a Bedrock bearer token", async () => {
		const model = getModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");

		const config = await captureClientConfig(model, { apiKey: "bedrock-api-key" });

		expect(config.token).toEqual({ token: "bedrock-api-key" });
		expect(config.authSchemePreference).toEqual(["httpBearerAuth"]);
	});
});
