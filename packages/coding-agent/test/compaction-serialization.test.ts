import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { estimateTokens } from "../src/core/compaction/compaction.ts";
import { serializeConversation } from "../src/core/compaction/utils.ts";

describe("serializeConversation", () => {
	it("accounts for audio and marks it in summaries without including the payload", () => {
		const audio = { type: "audio" as const, mimeType: "audio/wav", data: "YWJj".repeat(10000) };
		const messages: Message[] = [
			{ role: "user", timestamp: 1, content: [audio, { type: "text", text: " listen" }] },
			{ role: "toolResult", timestamp: 2, toolCallId: "1", toolName: "read", isError: false, content: [audio] },
		];
		expect(serializeConversation(messages)).toBe(
			"[Input]: [Audio: audio/wav] listen\n\n[Tool result]: [Audio: audio/wav]",
		);
		expect(estimateTokens(messages[1]!)).toBeGreaterThan(0);
		expect(estimateTokens(messages[1]!)).toBeLessThan(audio.data.length / 4);
	});

	it("marks video in summaries without serializing bytes or file metadata", () => {
		const messages: Message[] = [
			{
				role: "user",
				timestamp: 1,
				content: [{ type: "video", mimeType: "video/mp4", data: "YWJj".repeat(10000) }],
			},
			{
				role: "toolResult",
				timestamp: 2,
				toolCallId: "1",
				toolName: "read",
				isError: false,
				content: [
					{
						type: "video",
						mimeType: "video/webm",
						source: { kind: "file", path: "/private/recording.webm", mtimeMs: 42, size: 30000 },
					},
				],
			},
		];
		expect(serializeConversation(messages)).toBe("[Input]: [Video: video/mp4]\n\n[Tool result]: [Video: video/webm]");
		expect(estimateTokens(messages[0]!)).toBeGreaterThan(0);
		expect(estimateTokens(messages[0]!)).toBe(estimateTokens(messages[1]!));
	});

	it("counts documents and summarizes their names without bytes or private paths (PIF-409)", () => {
		const document = { type: "document" as const, filename: "station.pdf", mimeType: "application/pdf" };
		const messages: Message[] = [
			{
				role: "user",
				timestamp: 1,
				origin: { kind: "agent", name: "reviewer" },
				content: [
					{ ...document, filename: "C:\\private\\station.pdf", data: "YWJj".repeat(10000) },
					{ type: "text", text: " compare" },
				],
			},
			{
				role: "toolResult",
				timestamp: 2,
				toolCallId: "1",
				toolName: "read",
				isError: false,
				content: [
					{ ...document, source: { kind: "file", path: "/private/station.pdf", size: 30000, mtimeMs: 42 } },
				],
			},
		];
		expect(serializeConversation(messages)).toBe(
			"[agent:reviewer] [Document: station.pdf] compare [/agent]\n\n[Tool result]: [Document: station.pdf]",
		);
		expect(estimateTokens(messages[1]!)).toBeGreaterThan(0);
		expect(estimateTokens(messages[0]!)).toBe(estimateTokens(messages[1]!) + 2);
	});

	it("should truncate long tool results", () => {
		const longContent = "x".repeat(5000);
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: longContent }],
				isError: false,
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).toContain("[Tool result]:");
		expect(result).toContain("[... 3000 more characters truncated]");
		expect(result).not.toContain("x".repeat(3000));
		// First 2000 chars should be present
		expect(result).toContain("x".repeat(2000));
	});

	it("should not truncate short tool results", () => {
		const shortContent = "x".repeat(1500);
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: shortContent }],
				isError: false,
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).toBe(`[Tool result]: ${shortContent}`);
		expect(result).not.toContain("truncated");
	});

	it("should not truncate assistant or user messages", () => {
		const longText = "y".repeat(5000);
		const messages: Message[] = [
			{
				role: "user",
				content: [{ type: "text", text: longText }],
				timestamp: Date.now(),
			},
			{
				role: "assistant",
				content: [{ type: "text", text: longText }],
				api: "anthropic",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).not.toContain("truncated");
		expect(result).toContain(longText);
	});

	it("should omit thinking", () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "private reasoning", thinkingSignature: "sig" },
					{ type: "text", text: "visible reply" },
					{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } },
				],
				api: "anthropic",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).toBe('[Assistant]: visible reply\n\n[Assistant tool calls]: read(path="a.ts")');
	});
});
