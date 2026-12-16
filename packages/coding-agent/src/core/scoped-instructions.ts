/** Local tool targets and the directory instructions still missing from this branch's context. */
import { statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isRecord, queueTarget } from "../extensions/change-working-dir/native-paths.ts";
import { canonicalizePath, getPathComparisonKey, isPathWithin, pathsEqual } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import type { CustomMessage } from "./messages.ts";
import {
	CONTEXT_FILE_NAMES,
	linkedInstructionRoots,
	type ResourceLoader,
	type ScopedContextTargets,
} from "./resource-loader.ts";
import type { NormalizedBuildSystemPromptOptions } from "./system-prompt.ts";
import { resolveReadPath } from "./tools/path-utils.ts";

const INSTRUCTIONS = "pi.scoped-instructions";
const instructionNames = new Set(CONTEXT_FILE_NAMES.map((name) => name.toLowerCase()));

interface DiscoveryTarget {
	directory: string;
	instructionPath?: string;
}

/** Called only for successful local tools. The directory wrapper records the actual resolved target. */
export function discoveryTarget(
	name: string,
	args: unknown,
	details: unknown,
	cwd: string,
): DiscoveryTarget | undefined {
	if (name !== "read" && name !== "ls" && name !== "find" && name !== "grep") return undefined;
	const path = isRecord(args) && typeof args.path === "string" && args.path !== "" ? args.path : ".";
	const requested =
		isRecord(details) && typeof details.workingPath === "string" ? details.workingPath : resolveReadPath(path, cwd);
	if (name === "read" && instructionNames.has(basename(requested).toLowerCase())) {
		// Resolve the directory, not the last symlink: the declaring directory owns this instruction.
		return { directory: queueTarget(dirname(requested)), instructionPath: requested };
	}
	const target =
		isRecord(details) && typeof details.workingTarget === "string"
			? details.workingTarget
			: canonicalizePath(requested);
	if (name === "read") return { directory: dirname(target) };
	if (name === "grep") {
		// The target may disappear or become inaccessible after ripgrep succeeds.
		try {
			return { directory: statSync(target).isDirectory() ? target : dirname(target) };
		} catch {
			return undefined;
		}
	}
	return { directory: target };
}

/** One turn or detached run collects only explicit paths, never command or script text. */
export class InstructionTargets extends Map<string, "read" | "work"> {
	discover(directory: string, executionCwd: string): void {
		if (this.get(directory) !== "work") this.set(directory, isPathWithin(executionCwd, directory) ? "work" : "read");
	}

	/** Stamp only complete direct reads. The receipt itself preserves the version the model saw. */
	readDetails(loader: ResourceLoader, target: DiscoveryTarget, text: string, details: unknown): unknown {
		if (!target.instructionPath || !loader.loadScopedContextFiles || (details !== undefined && !isRecord(details)))
			return details;
		const { directory, instructionPath } = target;
		const { files } = loader.loadScopedContextFiles(new Map([[directory, this.get(directory)!]]));
		const file = files.find((candidate) => pathsEqual(dirname(candidate.path), directory));
		if (!file || stripBom(text) !== file.content || !pathsEqual(queueTarget(file.path), queueTarget(instructionPath)))
			return details;
		return { ...details, scopedInstructionPath: file.path };
	}

	edit(paths: readonly string[], executionCwd: string, preview?: boolean): InstructionTargets {
		const call = new InstructionTargets();
		for (const path of paths) {
			if (!isAbsolute(path)) throw new Error("getLocalEditTargets must return absolute local paths.");
			const directory = dirname(queueTarget(path));
			if (preview === true) this.discover(directory, executionCwd);
			else {
				this.set(directory, "work");
				call.set(directory, "work");
			}
		}
		return call;
	}
}

function instructionMessage(path: string, content?: string | { copyOf: string }): CustomMessage<string> {
	const scope = `Repository instructions for ${JSON.stringify(dirname(path))} and its descendants only.`;
	return {
		role: "custom",
		customType: INSTRUCTIONS,
		content:
			content === undefined
				? `The instructions at ${JSON.stringify(path)} no longer apply. Continue to follow applicable parent and child instructions.`
				: typeof content === "string"
					? `${scope} These replace earlier instructions for this directory. More specific directories take precedence.\n\n${JSON.stringify(path)}:\n${content}`
					: `${scope} Apply the same instructions shown above for ${JSON.stringify(content.copyOf)}.`,
		details: path,
		display: false,
		timestamp: Date.now(),
	};
}

type VisibleInstruction = { path: string; content: CustomMessage["content"]; order: number };

function pendingInstruction(
	path: string,
	content: string,
	visible: ReadonlyMap<string, VisibleInstruction>,
	{ files, missing }: ReturnType<NonNullable<ResourceLoader["loadScopedContextFiles"]>>,
): CustomMessage<string> | undefined {
	const last = visible.get(getPathComparisonKey(dirname(path)));
	const update = instructionMessage(path, content);
	if (last?.content === update.content) return undefined;
	for (const [otherScope, other] of visible) {
		if (missing.has(otherScope)) continue;
		// A binding can only refer to a version still visible *before* it, never a later replacement.
		if (last && other.order >= last.order) continue;
		// Compare the complete delivery in its original scope, excluding removals and partial matches.
		if (basename(path) !== basename(other.path) || other.content !== instructionMessage(other.path, content).content)
			continue;
		const binding = instructionMessage(path, { copyOf: other.path });
		if (last && last.content !== binding.content) continue;
		// A replacement delivered alongside this reference would make its meaning ambiguous.
		const current = files.find((file) => getPathComparisonKey(dirname(file.path)) === otherScope);
		if (current && (current.path !== other.path || current.content !== content)) continue;
		const directory = queueTarget(dirname(path));
		const otherDirectory = queueTarget(dirname(other.path));
		const roots = linkedInstructionRoots(directory, otherDirectory);
		if (roots && pathsEqual(join(roots.sibling, relative(roots.root, directory)), otherDirectory)) {
			return last ? undefined : binding;
		}
	}
	return update;
}

/** Compare the latest delivery per directory, not a session-wide set: cuts, forks and A → B → A all matter. */
export function scopedInstructionMessages(
	loader: ResourceLoader,
	prompt: NormalizedBuildSystemPromptOptions,
	targets: ScopedContextTargets,
	messages: readonly AgentMessage[],
	before?: AgentMessage,
): CustomMessage<string>[] {
	if (!targets.size || !loader.loadScopedContextFiles) return [];
	const batch = loader.loadScopedContextFiles(targets);
	if (!batch.files.length && !batch.missing.size) return [];
	const visible = new Map<string, VisibleInstruction>();
	let order = 0;
	function remember(path: string, content: CustomMessage["content"]) {
		const scope = getPathComparisonKey(dirname(path));
		// Rereading the same version leaves references to that delivery valid.
		if (visible.get(scope)?.content !== content) visible.set(scope, { path, content, order: ++order });
	}
	const contextFiles =
		prompt.forceSystemPrompt === undefined && !prompt.sections.project_context ? prompt.contextFiles : [];
	for (const file of contextFiles) {
		const directory = canonicalizePath(dirname(file.path));
		const path = join(directory, basename(file.path));
		remember(path, instructionMessage(path, file.content).content);
	}
	for (const message of messages) {
		if (message === before) break;
		if (message.role === "custom" && message.customType === INSTRUCTIONS && typeof message.details === "string") {
			remember(message.details, message.content);
		} else if (
			message.role === "toolResult" &&
			message.toolName === "read" &&
			!message.isError &&
			isRecord(message.details)
		) {
			// A full, visible direct read already supplies the text. Nested reads have no such receipt in context.
			const path = message.details.scopedInstructionPath;
			const [block] = message.content;
			if (typeof path === "string" && block?.type === "text") {
				remember(path, instructionMessage(path, stripBom(block.text)).content);
			}
		}
	}
	const updates: CustomMessage<string>[] = [];
	for (const { path, content } of batch.files) {
		const update = pendingInstruction(path, content, visible, batch);
		if (update) updates.push(update);
	}
	for (const [scope, last] of visible) {
		if (!batch.missing.has(scope)) continue;
		const removal = instructionMessage(last.path);
		if (last.content !== removal.content) updates.push(removal);
	}
	return updates;
}
