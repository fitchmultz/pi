import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { expect, it, onTestFinished } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

it("routes only recorded video calls through the SDK hooks without declaring tools under --no-tools", async () => {
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		refreshOnCreate: false,
		modelsPath: null,
	});
	onTestFinished(() => modelRuntime.dispose());
	const faux = fauxProvider();
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const calls: string[] = [];
	const extensionsResult = await createTestExtensionsResult([
		(pi) => {
			pi.on("tool_call", (event) => {
				calls.push(event.toolCallId);
				return { block: true, reason: "Video access blocked" };
			});
		},
	]);
	const { session } = await createAgentSession({
		modelRuntime,
		model: faux.getModel(),
		noTools: "all",
		sessionManager: SessionManager.inMemory(),
		settingsManager: SettingsManager.inMemory(),
		resourceLoader: createTestResourceLoader({ extensionsResult }),
	});
	onTestFinished(() => session.dispose());
	const args = { video_id: "clip" };
	const metadata = { type: "video_metadata_call", id: "vmc", call_id: "meta", execution: "client", ...args };
	const readArgs = { ...args, start_seconds: 0, end_seconds: 1, modalities: ["audio"] };
	const read = { type: "video_read_call", id: "vrc", call_id: "read", execution: "client", ...readArgs };
	const signed = {
		...fauxToolCall(metadata.type, args, { id: "meta|vmc" }),
		thoughtSignature: JSON.stringify(metadata),
	};
	faux.setResponses([
		fauxAssistantMessage(
			[
				signed,
				{
					...fauxToolCall(read.type, readArgs, { id: "read|vrc" }),
					thoughtSignature: JSON.stringify(read),
				},
				fauxToolCall(metadata.type, args, { id: "function" }),
				{ ...signed, id: "different|vmc" },
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
	]);
	await session.prompt("watch", {
		attachments: [{ type: "video", mimeType: "video/mp4", source: { kind: "client", videoId: "clip" } }],
	});
	expect(session.getActiveToolNames()).toEqual([]);
	expect(session.getAllTools().filter((tool) => tool.name === metadata.type || tool.name === read.type)).toEqual([]);
	expect(getCurrentTools(session.messages)).toEqual([]);
	expect(session.messages.filter((message) => message.role === "toolResult").map((result) => result.content)).toEqual([
		[{ type: "text", text: "Video access blocked" }],
		[{ type: "text", text: "Video access blocked" }],
		[{ type: "text", text: "Tool video_metadata_call not found" }],
		[{ type: "text", text: "Tool video_metadata_call not found" }],
	]);
	expect(calls).toEqual(["meta|vmc", "read|vrc"]);
});
