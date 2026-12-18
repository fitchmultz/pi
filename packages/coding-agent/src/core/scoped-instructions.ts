/** Local tool targets and the directory instructions still missing from this branch's context. */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isRecord, queueTarget } from "../extensions/change-working-dir/native-paths.ts";
import { canonicalizePath, getPathComparisonKey, isPathWithin, pathsEqual } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { journalInstructionChange } from "./journal-entries.ts";
import type { CustomMessage } from "./messages.ts";
import {
	CONTEXT_FILE_NAMES,
	instructionCheckout,
	type ResourceLoader,
	type ScopedContextTargets,
} from "./resource-loader.ts";
import {
	INSTRUCTIONS,
	isBindingDetails,
	removalContent,
	type ScopedInstructionBindingDetails,
} from "./scoped-instruction-entries.ts";
import type { SessionEntry } from "./session-manager.ts";
import type { NormalizedBuildSystemPromptOptions } from "./system-prompt.ts";
import { resolveReadPath } from "./tools/path-utils.ts";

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

export type ScopedInstructionDetails = string | ScopedInstructionBindingDetails;

function hashContent(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

function instructionHeader(path: string): string {
	const scope = JSON.stringify(dirname(path));
	return `Repository instructions for ${scope} and its descendants only. These replace earlier instructions for this directory. More specific directories take precedence.\n\n${JSON.stringify(path)}:\n`;
}

function instructionMessage(path: string, content?: string): CustomMessage<string> {
	return {
		role: "custom",
		customType: INSTRUCTIONS,
		content: content === undefined ? removalContent(path) : `${instructionHeader(path)}${content}`,
		details: path,
		display: false,
		timestamp: Date.now(),
	};
}

function compactBindingMessage(
	path: string,
	matchedPath: string,
	contentHash: string,
): CustomMessage<ScopedInstructionBindingDetails> {
	return {
		role: "custom",
		customType: INSTRUCTIONS,
		content: `Repository instructions for ${JSON.stringify(dirname(path))} match ${JSON.stringify(dirname(matchedPath))} already in context and apply identically.`,
		details: { path, contentHash, matchedPath },
		display: false,
		timestamp: Date.now(),
	};
}

/** Whether `message` is a compact identical-content binding to an already-visible linked checkout. */
export function isCompactInstructionBinding(message: CustomMessage): boolean {
	return message.customType === INSTRUCTIONS && isBindingDetails(message.details);
}

/** Targets whose instructions must survive compaction: a non-startup cwd and active linked worktree scopes. */
export function restoredInstructionTargets(
	entries: readonly SessionEntry[],
	startupCwd: string,
	executionCwd: string,
): InstructionTargets {
	const targets = new InstructionTargets();
	if (!pathsEqual(executionCwd, startupCwd)) targets.set(executionCwd, "work");
	if (!entries.some((entry) => entry.type === "compaction")) return targets;
	const startupCheckout = instructionCheckout(startupCwd);
	const active = new Map<string, string>();
	for (const entry of entries) {
		const change = journalInstructionChange(entry);
		if (!change) continue;
		const dir = dirname(change.path);
		const scope = getPathComparisonKey(dir);
		if (change.removed) active.delete(scope);
		else active.set(scope, dir);
	}
	for (const dir of active.values()) {
		const checkout = instructionCheckout(dir);
		if (!checkout) continue;
		if (startupCheckout && pathsEqual(checkout.root, startupCheckout.root)) continue;
		const isLinkedWorktree = !pathsEqual(join(checkout.root, ".git"), checkout.common);
		const isSameRepoOtherCheckout =
			startupCheckout !== undefined && pathsEqual(checkout.common, startupCheckout.common);
		if (isLinkedWorktree || isSameRepoOtherCheckout) targets.set(dir, "work");
	}
	return targets;
}

type ContextFile = NormalizedBuildSystemPromptOptions["contextFiles"][number];

interface VisibleContent {
	kind: "content";
	path: string;
	content: CustomMessage["content"];
	rawContent: string;
	contentHash: string;
	promptFile?: ContextFile;
}

type VisibleInstruction =
	| VisibleContent
	| { kind: "binding"; path: string; contentHash: string; matchedPath: string }
	| { kind: "removed"; path: string; content: CustomMessage["content"] }
	| { kind: "raw"; path: string; content: CustomMessage["content"] };

/** Fold only the visible branch. Delivery needs the latest entry; a file view also needs earlier binding sources. */
function visibleInstructions(
	prompt: NormalizedBuildSystemPromptOptions,
	messages: readonly AgentMessage[],
	before?: AgentMessage,
	history?: VisibleContent[],
): Map<string, VisibleInstruction> {
	const visible = new Map<string, VisibleInstruction>();
	function addContent(
		scope: string,
		path: string,
		rawContent: string,
		promptFile?: ContextFile,
		content = instructionMessage(path, rawContent).content,
	) {
		const entry: VisibleContent = {
			kind: "content",
			path,
			content,
			rawContent,
			contentHash: hashContent(rawContent),
			promptFile,
		};
		visible.set(scope, entry);
		history?.push(entry);
	}
	const contextFiles =
		prompt.forceSystemPrompt === undefined && !prompt.sections.project_context ? prompt.contextFiles : [];
	for (const file of contextFiles) {
		const directory = canonicalizePath(dirname(file.path));
		const path = join(directory, basename(file.path));
		addContent(getPathComparisonKey(directory), path, file.content, file);
	}
	for (const message of messages) {
		if (message === before) break;
		if (message.role === "custom" && message.customType === INSTRUCTIONS) {
			if (isBindingDetails(message.details)) {
				visible.set(getPathComparisonKey(dirname(message.details.path)), {
					kind: "binding",
					path: message.details.path,
					contentHash: message.details.contentHash,
					matchedPath: message.details.matchedPath,
				});
			} else if (typeof message.details === "string") {
				const path = message.details;
				const scope = getPathComparisonKey(dirname(path));
				const header = instructionHeader(path);
				if (typeof message.content === "string" && message.content === removalContent(path)) {
					visible.set(scope, { kind: "removed", path, content: message.content });
				} else if (typeof message.content === "string" && message.content.startsWith(header)) {
					addContent(scope, path, message.content.slice(header.length), undefined, message.content);
				} else {
					visible.set(scope, { kind: "raw", path, content: message.content });
				}
			}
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
				const rawContent = stripBom(block.text);
				addContent(getPathComparisonKey(dirname(path)), path, rawContent);
			}
		}
	}
	return visible;
}

/** Project prompt files and applicable deliveries without discovering anything new on disk. */
export function contextFilesForDirectory(
	directory: string,
	prompt: NormalizedBuildSystemPromptOptions,
	messages: readonly AgentMessage[],
): readonly ContextFile[] {
	const history: VisibleContent[] = [];
	const visible = visibleInstructions(prompt, messages, undefined, history);
	const target = canonicalizePath(directory);
	const files: ContextFile[] = [];
	// A scoped update supersedes a prompt file only inside that scope.
	for (const entry of history) {
		if (!entry.promptFile) continue;
		const scope = getPathComparisonKey(dirname(entry.path));
		const latest = visible.get(scope);
		if ((latest?.kind === "content" && latest.promptFile) || !isPathWithin(scope, target)) {
			files.push({ ...entry.promptFile });
		}
	}

	const scoped = [...visible].filter(([scope]) => isPathWithin(scope, target));
	scoped.sort(([a], [b]) => a.length - b.length);
	for (const [, entry] of scoped) {
		if (entry.kind === "content" && !entry.promptFile) {
			files.push({ path: entry.path, content: entry.rawContent });
		} else if (entry.kind === "binding") {
			const source = history.findLast(
				(candidate) => candidate.contentHash === entry.contentHash && pathsEqual(candidate.path, entry.matchedPath),
			);
			if (source) files.push({ path: entry.path, content: source.rawContent });
		}
	}
	return files;
}

/** Compare the latest delivery per directory, not a session-wide set: cuts, forks and A → B → A all matter. */
export function scopedInstructionMessages(
	loader: ResourceLoader,
	prompt: NormalizedBuildSystemPromptOptions,
	targets: ScopedContextTargets,
	messages: readonly AgentMessage[],
	before?: AgentMessage,
): CustomMessage<ScopedInstructionDetails>[] {
	if (!targets.size || !loader.loadScopedContextFiles) return [];
	const { files, missing } = loader.loadScopedContextFiles(targets);
	if (!files.length && !missing.size) return [];
	const visible = visibleInstructions(prompt, messages, before);

	const checkouts = new Map<string, ReturnType<typeof instructionCheckout>>();
	const checkoutOf = (directory: string) => {
		const key = getPathComparisonKey(directory);
		if (!checkouts.has(key)) checkouts.set(key, instructionCheckout(directory));
		return checkouts.get(key);
	};

	const findMatchedLinkedSource = (path: string, content: string, contentHash: string): string | undefined => {
		const targetDir = canonicalizePath(dirname(path));
		const targetCheckout = checkoutOf(targetDir);
		if (!targetCheckout || !isPathWithin(targetCheckout.root, targetDir)) return undefined;
		const targetRel = relative(targetCheckout.root, join(targetDir, basename(path)));
		for (const candidate of visible.values()) {
			if (candidate.kind !== "content") continue;
			if (candidate.contentHash !== contentHash || candidate.rawContent !== content) continue;
			const candidateDir = canonicalizePath(dirname(candidate.path));
			const candidateCheckout = checkoutOf(candidateDir);
			if (
				!candidateCheckout ||
				pathsEqual(candidateCheckout.root, targetCheckout.root) ||
				!pathsEqual(candidateCheckout.common, targetCheckout.common) ||
				!isPathWithin(candidateCheckout.root, candidateDir)
			) {
				continue;
			}
			const candidateRel = relative(candidateCheckout.root, join(candidateDir, basename(candidate.path)));
			if (candidateRel === targetRel) return candidate.path;
		}
		return undefined;
	};

	const isBindingCurrent = (
		entry: Extract<VisibleInstruction, { kind: "binding" }>,
		path: string,
		contentHash: string,
	) => {
		if (!pathsEqual(entry.path, path) || entry.contentHash !== contentHash) return false;
		const source = visible.get(getPathComparisonKey(dirname(entry.matchedPath)));
		return (
			source?.kind === "content" &&
			pathsEqual(source.path, entry.matchedPath) &&
			source.contentHash === entry.contentHash
		);
	};

	const updates: CustomMessage<ScopedInstructionDetails>[] = [];
	for (const { path, content } of files) {
		const scope = getPathComparisonKey(dirname(path));
		const last = visible.get(scope);
		const contentHash = hashContent(content);
		if (last?.kind === "binding" && isBindingCurrent(last, path, contentHash)) continue;
		const update = instructionMessage(path, content);
		if (last && last.kind !== "binding" && last.content === update.content) continue;
		if (!last) {
			const matchedPath = findMatchedLinkedSource(path, content, contentHash);
			if (matchedPath) {
				updates.push(compactBindingMessage(path, matchedPath, contentHash));
				continue;
			}
		}
		updates.push(update);
	}
	for (const [scope, last] of visible) {
		if (!missing.has(scope)) continue;
		const removal = instructionMessage(last.path);
		if (last.kind === "removed" && last.content === removal.content) continue;
		updates.push(removal);
	}
	return updates;
}
