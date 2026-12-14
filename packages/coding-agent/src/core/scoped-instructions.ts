/** Local tool targets and the directory instructions still missing from this branch's context. */
import { statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isRecord, queueTarget } from "../extensions/change-working-dir/native-paths.ts";
import { canonicalizePath, getPathComparisonKey, isPathWithin } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import type { CustomMessage } from "./messages.ts";
import type { ResourceLoader, ScopedContextTargets } from "./resource-loader.ts";
import { getResourcePathKey } from "./source-info.ts";
import { resolveReadPath, resolveToCwd } from "./tools/path-utils.ts";

const INSTRUCTIONS = "pi.scoped-instructions";

/** Called only for successful local tools. The directory wrapper records the actual resolved target. */
export function discoveryDirectory(name: string, args: unknown, details: unknown, cwd: string): string | undefined {
	if (name !== "read" && name !== "ls" && name !== "find" && name !== "grep") return undefined;
	const path = isRecord(args) && typeof args.path === "string" && args.path !== "" ? args.path : ".";
	const target =
		isRecord(details) && typeof details.workingTarget === "string"
			? details.workingTarget
			: canonicalizePath(name === "read" ? resolveReadPath(path, cwd) : resolveToCwd(path, cwd));
	if (name === "read") return dirname(target);
	if (name === "grep") {
		// The target may disappear or become inaccessible after ripgrep succeeds.
		try {
			return statSync(target).isDirectory() ? target : dirname(target);
		} catch {
			return undefined;
		}
	}
	return target;
}

/** One turn or detached run collects only explicit paths, never command or script text. */
export class InstructionTargets extends Map<string, "read" | "work"> {
	discover(directory: string, executionCwd: string): void {
		if (this.get(directory) !== "work") this.set(directory, isPathWithin(executionCwd, directory) ? "work" : "read");
	}

	edit(paths: readonly string[], executionCwd: string, preview?: boolean): InstructionTargets {
		const call = new InstructionTargets();
		for (const path of paths) {
			if (!isAbsolute(path)) throw new Error("getLocalEditTargets must return absolute local paths.");
			const directory = dirname(queueTarget(path));
			if (preview) this.discover(directory, executionCwd);
			else {
				this.set(directory, "work");
				call.set(directory, "work");
			}
		}
		return call;
	}
}

function instructionMessage(path: string, content?: string): CustomMessage<string> {
	const scope = JSON.stringify(dirname(path));
	return {
		role: "custom",
		customType: INSTRUCTIONS,
		content:
			content === undefined
				? `The instructions at ${JSON.stringify(path)} no longer apply. Continue to follow applicable parent and child instructions.`
				: `Repository instructions for ${scope} and its descendants only. These replace earlier instructions for this directory. More specific directories take precedence.\n\n${JSON.stringify(path)}:\n${content}`,
		details: path,
		display: false,
		timestamp: Date.now(),
	};
}

/** Compare the latest delivery per directory, not a session-wide set: cuts, forks and A → B → A all matter. */
export function scopedInstructionMessages(
	loader: ResourceLoader,
	targets: ScopedContextTargets,
	messages: readonly AgentMessage[],
	before?: AgentMessage,
): CustomMessage<string>[] {
	if (!targets.size || !loader.loadScopedContextFiles) return [];
	const { files, missing } = loader.loadScopedContextFiles(targets);
	if (!files.length && !missing.size) return [];
	// The native read receipt carries the filesystem's spelling (CLAUDE.MD can match CLAUDE.md).
	const byTarget = new Map(files.map((file) => [queueTarget(file.path), file]));
	const visible = new Map<string, { path: string; content: CustomMessage["content"] }>();
	const startup = new Map<string, string>();
	for (const file of loader.getAgentsFiles().agentsFiles) {
		startup.set(getResourcePathKey(file.path), file.content);
		const scope = getResourcePathKey(dirname(file.path));
		if (missing.has(scope)) visible.set(scope, file);
	}
	for (const message of messages) {
		if (message === before) break;
		if (message.role === "custom" && message.customType === INSTRUCTIONS && typeof message.details === "string") {
			visible.set(getPathComparisonKey(dirname(message.details)), {
				path: message.details,
				content: message.content,
			});
		} else if (
			message.role === "toolResult" &&
			message.toolName === "read" &&
			!message.isError &&
			isRecord(message.details)
		) {
			// A full, visible direct read already supplies the text. Nested reads have no such receipt in context.
			const target = message.details.workingTarget;
			if (typeof target !== "string") continue;
			const file = byTarget.get(target);
			const [block] = message.content;
			if (file && block?.type === "text" && stripBom(block.text) === file.content) {
				visible.set(getPathComparisonKey(dirname(file.path)), {
					path: file.path,
					content: instructionMessage(file.path, file.content).content,
				});
			}
		}
	}
	const updates: CustomMessage<string>[] = [];
	for (const { path, content } of files) {
		const scope = getPathComparisonKey(dirname(path));
		const last = visible.get(scope);
		if (!last && startup.get(getResourcePathKey(path)) === content) continue;
		const update = instructionMessage(path, content);
		if (last?.content !== update.content) updates.push(update);
	}
	for (const [scope, last] of visible) {
		if (!missing.has(scope)) continue;
		const removal = instructionMessage(last.path);
		if (last.content !== removal.content) updates.push(removal);
	}
	return updates;
}
