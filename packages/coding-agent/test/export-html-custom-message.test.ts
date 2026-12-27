import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { gunzipSync } from "node:zlib";
import { type DocumentAttachment, fauxAssistantMessage, type VideoContent } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { exportFromFile } from "../src/core/export-html/index.ts";
import { optimizeEntriesImagesLossless } from "../src/core/session-export.ts";
import { CURRENT_SESSION_VERSION, type CustomMessageEntry, type SessionEntry } from "../src/core/session-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9foAAAAASUVORK5CYII=";

const completion: CustomMessageEntry = {
	type: "custom_message",
	id: "completion",
	parentId: null,
	timestamp: new Date(0).toISOString(),
	customType: "codemode-background",
	display: true,
	content: [
		{ type: "text", text: "Background run codemode-1 completed.\nScript completed\nOutput:\nhello" },
		{ type: "text", text: "[Image saved to /tmp/a.png (image/png, 1 KB)]" },
		{ type: "image", data: PNG, mimeType: "image/png" },
	],
	details: {
		runId: "codemode-1",
		isError: false,
		nestedCalls: {
			calls: [{ id: "codemode-1/1", name: "read", arguments: { path: "a.ts" }, status: "ok", durationMs: 5 }],
			complete: true,
		},
	},
};

const foreign: CustomMessageEntry = {
	type: "custom_message",
	id: "foreign",
	parentId: null,
	timestamp: new Date(0).toISOString(),
	customType: "other-extension",
	display: true,
	content: [{ type: "text", text: "unrelated" }],
};

function foreignWithNestedCalls(calls: unknown[]): CustomMessageEntry {
	return { ...foreign, details: { nestedCalls: { calls } } };
}

const brokenCoercion = { toString: 5 };

const nonNativeElements: Array<[string, unknown[]]> = [
	["a null element", [null]],
	["a non-string error", [{ name: "read", status: "error", error: 5 }]],
	["an uncoercible name", [{ name: brokenCoercion, status: "ok" }]],
	["an uncoercible status", [{ name: "read", status: brokenCoercion }]],
	["an uncoercible duration", [{ name: "read", status: "ok", durationMs: brokenCoercion }]],
	["an uncoercible argument size", [{ name: "read", status: "ok", argumentsBytes: brokenCoercion }]],
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

// The exported page evaluates template.js in the browser with vendor libraries and the base64
// session payload. Run this checkout's template against the same inputs to observe real output.
function loadRenderEntry(entry: unknown): (entry: unknown) => string {
	const templateDir = new URL("../src/core/export-html/", import.meta.url);
	const read = (name: string) => readFileSync(new URL(name, templateDir), "utf-8");
	const leafId = isRecord(entry) && typeof entry.id === "string" ? entry.id : null;
	const sessionData = Buffer.from(
		JSON.stringify({
			header: { type: "session", version: 3, id: "completion-test", timestamp: new Date(0).toISOString(), cwd: "/" },
			entries: [entry],
			leafId,
		}),
	).toString("base64");
	const context = createContext({
		atob,
		TextDecoder,
		URLSearchParams,
		document: { getElementById: () => ({ textContent: sessionData }), querySelector: () => null },
		window: { location: { search: "" } },
	});
	for (const script of ["vendor/marked.min.js", "vendor/marked-cjk-friendly.min.js", "vendor/highlight.min.js"]) {
		runInContext(read(script), context);
	}
	const render: unknown = runInContext(
		read("template.js").replace("function renderEntry(", "return renderEntry; function renderEntry("),
		context,
	);
	if (typeof render !== "function") {
		throw new Error("Expected template.js to expose renderEntry");
	}
	return (target: unknown): string => {
		const rendered: unknown = Reflect.apply(render, undefined, [target]);
		if (typeof rendered !== "string") {
			throw new Error("Expected renderEntry to return HTML");
		}
		return rendered;
	};
}

function renderCustomMessage(entry: CustomMessageEntry): string {
	const html = loadRenderEntry(entry)(entry);
	expect(html).toContain("[other-extension]");
	expect(html).toContain("unrelated");
	return html;
}

it("omits silent assistant cards and invisible preview blocks without changing the session", async () => {
	const base = { type: "message" as const, timestamp: new Date(0).toISOString() };
	const blocks = [
		{ type: "text" as const, text: "\u200b \u200b" },
		{ type: "thinking" as const, thinking: "\x1b[31m \u200d\x1b[0m" },
	];
	const silent = { ...base, id: "silent", parentId: null, message: fauxAssistantMessage(blocks) };
	const reply = {
		...base,
		id: "reply",
		parentId: silent.id,
		message: fauxAssistantMessage([...blocks, { type: "text", text: "Answer" }]),
	};
	const optimized = await optimizeEntriesImagesLossless([silent, reply]);
	const [first, second] = optimized.toHtmlEntries(() => "");
	const render = loadRenderEntry(first);
	expect(render(first)).toBe("");
	expect(render(second)).toContain("Answer");
	expect(render(second)).not.toContain("thinking-block");
	expect(second).toMatchObject({ message: { content: [{ type: "text", text: "Answer" }] } });
	expect(silent.message.content).toEqual(blocks);
	expect(optimized.entries).toEqual([silent, reply]);
});

describe("HTML export of a background completion", () => {
	it("exports document names and selected pages without packing document bytes or sources into the viewer", async () => {
		initTheme("dark");
		const dir = mkdtempSync(join(tmpdir(), "pi-export-documents-"));
		try {
			const timestamp = new Date(0).toISOString();
			const header = { type: "session", version: CURRENT_SESSION_VERSION, id: "doc-test", timestamp, cwd: dir };
			const content: DocumentAttachment[] = [
				{
					type: "document",
					filename: "C:\\test-private\\report <1>.pdf",
					mimeType: "application/pdf",
					data: "JVBERi0xLjQ=",
					options: { startPage: 2, endPage: 5 },
				},
				{
					type: "document",
					filename: "notes.doc",
					mimeType: "application/msword",
					source: { kind: "file", path: "/secret/notes.doc", size: 90, mtimeMs: 1 },
				},
				{
					type: "document",
					filename: "link.pdf",
					mimeType: "application/pdf",
					source: { kind: "uri", uri: "https://secret.example/clip" },
					options: { startPage: 4 },
				},
			];
			const entries: SessionEntry[] = [
				{
					type: "message",
					id: "user",
					timestamp,
					parentId: null,
					message: { role: "user", timestamp: 0, content },
				},
				{ ...foreign, parentId: "user", content },
				{
					type: "message",
					id: "result",
					parentId: foreign.id,
					timestamp,
					message: {
						role: "toolResult",
						toolCallId: "read-1",
						toolName: "read",
						timestamp: 0,
						isError: false,
						content,
					},
				},
				{
					type: "context_edit",
					id: "edit",
					parentId: "result",
					targetId: "user",
					timestamp,
					replacement: { content },
				},
			];
			const journal = join(dir, "session.jsonl");
			writeFileSync(journal, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			const html = readFileSync(await exportFromFile(journal, join(dir, "out.html")), "utf8");
			const match = html.match(
				/<script id="session-data" type="application\/json"( data-encoding="gzip")?>([^<]+)<\/script>/,
			);
			if (!match) {
				throw new Error("Expected embedded session-data script");
			}
			const encoding = match.at(1);
			const data = match[2];
			const payload = Buffer.from(data, "base64");
			const json = (encoding !== undefined && encoding !== "" ? gunzipSync(payload) : payload).toString("utf8");
			expect(json).not.toMatch(/JVBERi0xLjQ=|test-private|secret/);
			const parsed: unknown = JSON.parse(json);
			if (!isRecord(parsed) || !Array.isArray(parsed.entries)) {
				throw new Error("Expected exported session entries");
			}
			const parsedEntries: unknown[] = parsed.entries;
			const [user, custom, result] = parsedEntries;
			const render = loadRenderEntry(result);
			const assistant: SessionEntry = {
				type: "message",
				id: "assistant",
				parentId: "user",
				timestamp,
				message: fauxAssistantMessage({
					type: "toolCall",
					id: "read-1",
					name: "read",
					arguments: { path: "input" },
				}),
			};
			for (const entry of [user, custom, assistant]) {
				const rendered = render(entry);
				expect(rendered).toMatch(/report &lt;1&gt;\.pdf, pages 2–5.*notes\.doc.*link\.pdf, from page 4/s);
				expect(rendered).not.toMatch(/<audio|<video|data:application|<1>/);
			}
			const archive = readFileSync(await exportFromFile(journal, join(dir, "out.json")), "utf8");
			expect(archive).toContain("JVBERi0xLjQ=");
			expect(archive).toContain("/secret/notes.doc");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("embeds inline video in a video player, never as audio or readable base64", () => {
		const video: VideoContent = { type: "video", mimeType: "video/mp4", data: "dmlkZW8=" };
		const entry = { ...foreign, content: [video] };
		const html = loadRenderEntry(entry)(entry);
		expect(html).toContain("<video controls");
		expect(html).toContain(`data:video/mp4;base64,${video.data}`);
		expect(html).not.toContain("<audio");
		expect(html.replace(/<[^>]*>/g, "")).not.toContain(video.data);
	});

	it("labels user and tool video references without opening local, client or remote sources", () => {
		const content: VideoContent[] = [
			{
				type: "video",
				mimeType: "video/mp4",
				source: { kind: "file", path: "/private/clip.mp4", size: 99, mtimeMs: 1 },
			},
			{ type: "video", mimeType: "video/mp4", source: { kind: "client", videoId: "unshared-client-id" } },
			{ type: "video", mimeType: "video/mp4", source: { kind: "uri", uri: "https://private.example/clip" } },
		];
		const base = { type: "message" as const, id: "msg", parentId: null, timestamp: foreign.timestamp };
		const render = loadRenderEntry({
			...base,
			message: { role: "toolResult", toolCallId: "read-1", toolName: "read", timestamp: 0, isError: false, content },
		});
		const user = render({ ...base, message: { role: "user", content, timestamp: 0 } });
		const tool = render({
			...base,
			message: fauxAssistantMessage({ type: "toolCall", id: "read-1", name: "read", arguments: { path: "clip" } }),
		});
		for (const html of [user, tool]) {
			expect(html.match(/Video not embedded/g)).toHaveLength(3);
			expect(html).not.toMatch(/<audio|<video|\/private\/|unshared-client-id|private\.example|base64,undefined/);
		}
	});

	it("renders audio in a player without putting the recording in readable text", () => {
		const audio = { type: "audio" as const, mimeType: "audio/wav", data: "QUJDRA==" };
		const entry = { ...foreign, content: [audio] };
		const html = loadRenderEntry(entry)(entry);
		expect(html).toContain("<audio controls");
		expect(html).toContain(`data:audio/wav;base64,${audio.data}`);
		expect(html.replace(/<[^>]*>/g, "")).not.toContain(audio.data);
	});

	it("keeps the completion's text, its image, and its nested call record", () => {
		const html = loadRenderEntry(completion)(completion);

		expect(html).toContain("[codemode-background]");
		expect(html).toContain("hello");
		expect(html).toContain('class="message-images"');
		expect(html).toContain(`data:image/png;base64,${PNG}`);
		expect(html).toContain("Nested calls: 1");
		expect(html).toContain("read");
	});

	it("renders a native nested call record with a multiline error and omitted arguments", () => {
		const entry = foreignWithNestedCalls([
			{ name: "edit", status: "error", argumentsBytes: 9000, durationMs: 12, error: "first line\nsecond line" },
		]);
		const html = renderCustomMessage(entry);

		expect(html).toContain("Nested calls: 1");
		expect(html).toContain("[arguments omitted, 9000 bytes]");
		expect(html).toContain("12ms");
		expect(html).toContain("first line");
		expect(html).toContain("second line");
	});

	it("counts only native elements of a nested call record", () => {
		const entry = foreignWithNestedCalls([
			{ name: "grep", status: "ok", arguments: { pattern: "x" } },
			{ name: brokenCoercion, status: "ok" },
		]);
		const html = renderCustomMessage(entry);

		expect(html).toContain("Nested calls: 1");
		expect(html).toContain("grep");
	});

	for (const [label, calls] of nonNativeElements) {
		it(`skips ${label} in a foreign custom message's nested call record`, () => {
			const html = renderCustomMessage(foreignWithNestedCalls(calls));

			expect(html).not.toContain("Nested calls");
		});
	}
});
