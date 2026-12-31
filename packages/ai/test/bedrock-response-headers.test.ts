import { once } from "node:events";
import { createServer } from "node:http";
import { EventStreamCodec } from "@smithy/core/event-streams";
import { fromUtf8, toUtf8 } from "@smithy/core/serde";
import { describe, expect, it, onTestFinished } from "vitest";
import { type BedrockOptions, stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import type { ProviderResponse } from "../src/types.ts";

const MODEL_ID = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });

async function sendBedrockResponse(body?: Uint8Array, options?: BedrockOptions) {
	const server = createServer((_req, res) => {
		res.writeHead(200, {
			"content-type": "application/vnd.amazon.eventstream",
			"x-bifrost-provider": "bedrock",
			"x-bifrost-resolved-model": MODEL_ID,
			"x-amzn-requestid": "req-123",
		});
		res.end(body);
	});

	await once(server.listen(0, "127.0.0.1"), "listening");
	onTestFinished(
		() =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	);
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP test server address");
	const model = { ...getModel("amazon-bedrock", MODEL_ID), baseUrl: `http://127.0.0.1:${address.port}` };
	return streamBedrock(model, context, {
		...options,
		env: { AWS_BEDROCK_FORCE_HTTP1: "1", AWS_BEDROCK_SKIP_AUTH: "1" },
	}).result();
}

describe("bedrock response headers", () => {
	// PEA-248: Smithy throws exception frames before onProviderStreamEvent sees them.
	it.each([400, 503])("preserves upstream %i separately from the HTTP 200 stream", async (originalStatusCode) => {
		const frame = new EventStreamCodec(toUtf8, fromUtf8).encode({
			headers: {
				":message-type": { type: "string", value: "exception" },
				":exception-type": { type: "string", value: "modelStreamErrorException" },
				":content-type": { type: "string", value: "application/json" },
			},
			body: fromUtf8(JSON.stringify({ originalStatusCode, message: `upstream returned ${originalStatusCode}` })),
		});
		const result = await sendBedrockResponse(frame);

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(`Model stream error: upstream returned ${originalStatusCode}`);
		expect(result.diagnostics?.find((d) => d.type === "bedrock_response_failure")?.details).toMatchObject({
			errorCode: "ModelStreamErrorException",
			originalStatusCode,
		});
	});

	it("forwards raw Smithy response headers to onResponse", async () => {
		const responses: ProviderResponse[] = [];

		const result = await sendBedrockResponse(undefined, {
			cacheRetention: "none",
			onResponse: (response) => {
				responses.push(response);
			},
		});

		// The fake server intentionally returns an empty event stream; this assertion
		// documents that the header callback still fires before stream consumption.
		expect(result.stopReason).toBe("error");
		expect(responses).toHaveLength(1);
		expect(responses[0].status).toBe(200);
		expect(responses[0].headers["x-amzn-requestid"]).toBe("req-123");
		expect(responses[0].headers["x-bifrost-provider"]).toBe("bedrock");
		expect(responses[0].headers["x-bifrost-resolved-model"]).toBe(MODEL_ID);
	});
});
