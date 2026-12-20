import { registerContextProjection } from "../../core/extensions/loader.ts";
import type { ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { diffSystemPromptSections, type SystemPromptSections } from "../../core/system-prompt.ts";
import { isRecord } from "./native-paths.ts";

const CONTEXT_TYPE = "change-working-dir:context";

interface Snapshot {
	cwd: string;
	notice?: string | undefined;
	presentation: "full" | "delta";
}

type Messages = ContextWithSystemEvent["messages"];
type DirectoryUpdate = Snapshot & { timestamp: number };
type Presentation = "system" | "user";

/** What the journal says about the directory outside the messages of the current context window. */
interface Carried {
	/** The directory section of the first recorded system message, once one exists. */
	start: string | undefined;
	/** The last directory update that a compaction removed from the window, if there is one. */
	update: DirectoryUpdate | undefined;
}

/** The carried state and the journal prefix it was read from. */
interface PrefixCache {
	manager: ExtensionContext["sessionManager"];
	leaf: string | null;
	carried: Carried;
}

/** Why a snapshot is recorded: a change is always new, a restore may repeat the journal. */
export type CwdRecord = { kind: "change" } | { kind: "restore"; notice?: string | undefined };

function snapshot(details: unknown): Snapshot | undefined {
	if (!isRecord(details)) {
		return undefined;
	}
	const cwd: unknown = details.cwd;
	const notice: unknown = details.notice;
	if (typeof cwd !== "string") {
		return undefined;
	}
	if (notice !== undefined && typeof notice !== "string") {
		return undefined;
	}
	return { cwd, notice, presentation: details.presentation === "delta" ? "delta" : "full" };
}

const CWD_OPEN = "<cwd>\n";
const CWD_CLOSE = "\n</cwd>";

function cwdSection(cwd: string): string {
	return `${CWD_OPEN}${cwd}${CWD_CLOSE}`;
}

function presentationFor(model: ExtensionContext["model"]): Presentation {
	if (
		model === undefined ||
		model.api === "google-generative-ai" ||
		model.api === "google-vertex" ||
		model.api === "bedrock-converse-stream"
	) {
		return "user";
	}
	return (model.compat as { supportsMidConvoSystemMessages?: boolean } | undefined)?.supportsMidConvoSystemMessages ===
		true
		? "system"
		: "user";
}

function updateOf(message: Messages[number]): DirectoryUpdate | undefined {
	if (message.role !== "custom" || message.customType !== CONTEXT_TYPE) {
		return undefined;
	}
	const state = snapshot(message.details);
	return state === undefined ? undefined : { ...state, timestamp: message.timestamp };
}

/** Whether the ancestry from the leaf still reaches the prefix the cache was read from. */
function continues(cache: PrefixCache, ctx: ExtensionContext, leaf: string | null): boolean {
	const session = ctx.sessionManager;
	if (session !== cache.manager) {
		return false;
	}
	let cursor: string | null = leaf;
	while (cursor !== null && cursor !== cache.leaf) {
		const entry = session.getEntry(cursor, { images: "defer" });
		if (entry === undefined || entry.type === "compaction") {
			return false;
		}
		cursor = entry.parentId;
	}
	return cursor === cache.leaf;
}

/**
 * The carried state for this request. Only new ancestry is inspected: the journal is read
 * again after a compaction, a branch change, or a restore, never on every provider request.
 */
function refreshPrefix(cache: PrefixCache | undefined, ctx: ExtensionContext): PrefixCache {
	const leaf = ctx.sessionManager.getLeafId();
	const carried = cache?.carried.start !== undefined && continues(cache, ctx, leaf) ? cache.carried : carriedFrom(ctx);
	return { manager: ctx.sessionManager, leaf, carried };
}

/**
 * The directory section the journal started with: the one its first system message recorded.
 * Read from the journal rather than this process so forked child sessions running in another
 * directory start from the same value as the original.
 */
function startSection(branch: SessionEntry[], sessionCwd: string): string | undefined {
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "system") {
			return entry.message.sections?.cwd ?? cwdSection(sessionCwd);
		}
	}
	return undefined;
}

/** The update of the last snapshot saved before `cutoff`; of the whole branch when no entry was kept. */
function updateBefore(branch: SessionEntry[], cutoff: string | null): DirectoryUpdate | undefined {
	let earlier: DirectoryUpdate | undefined;
	for (const entry of branch) {
		if (entry.id === cutoff) {
			break;
		}
		if (entry.type === "custom_message" && entry.customType === CONTEXT_TYPE) {
			const state = snapshot(entry.details);
			earlier = state === undefined ? earlier : { ...state, timestamp: Date.parse(entry.timestamp) };
		}
	}
	return earlier;
}

/**
 * The directory state that the messages of the current window do not hold. Uses `{ images: "defer" }`
 * so metadata scans never hydrate archived disk-backed images.
 */
function carriedFrom(ctx: ExtensionContext): Carried {
	const branch = ctx.sessionManager.getBranch(undefined, { images: "defer" });
	const first = branch.findLast((entry) => entry.type === "compaction");
	return {
		start: startSection(branch, ctx.cwd),
		update: first?.type === "compaction" ? updateBefore(branch, first.firstKeptEntryId) : undefined,
	};
}

/** Keep an opaque forced prompt untouched; otherwise pin the session's initial cwd section. */
function leadingSystem(
	first: Extract<Messages[number], { role: "system" }>,
	start: string | undefined,
	sessionCwd: string,
): Extract<Messages[number], { role: "system" }> {
	if (first.sections === undefined && first.content.length > 0) {
		return first;
	}
	return {
		...first,
		sections: {
			...first.sections,
			cwd: start ?? cwdSection(sessionCwd),
			"change-working-dir": null,
		},
	};
}

function present(messages: Messages, carried: Carried, mode: Presentation, sessionCwd: string): Messages {
	const conversation = messages.findIndex((message) => message.role !== "system" && updateOf(message) === undefined);
	const head = messages.slice(0, conversation === -1 ? messages.length : conversation);
	const [first, ...others] = head.filter((message) => message.role === "system");
	const later = [...head.filter((message) => message.role !== "system"), ...messages.slice(head.length)];
	const lead = first && leadingSystem(first, carried.start, sessionCwd);
	const result: Messages = lead ? [lead] : [];
	// Diff only the directory sections, in the order the model sees them. A null patch
	// explicitly tells the model a section was removed, even if it never existed.
	let previous: SystemPromptSections = {};
	if (lead?.sections?.cwd != null) previous.cwd = lead.sections.cwd;

	function render({ cwd, notice, timestamp, presentation }: DirectoryUpdate) {
		const current: SystemPromptSections = { cwd: cwdSection(cwd) };
		if (notice !== undefined)
			current["change-working-dir"] = `<change-working-dir>\n${notice}\n</change-working-dir>`;
		// A forced prompt can replace the structured head after this handler.
		if (mode === "user") {
			return { role: "user" as const, content: Object.values(current).join("\n\n"), timestamp };
		}
		// Preserve unmarked snapshots byte-for-byte: reasoning can be signed over their original text.
		const sections =
			presentation === "full"
				? { ...current, "change-working-dir": current["change-working-dir"] ?? null }
				: (diffSystemPromptSections(previous, current) ?? {});
		previous = current;
		// Retained-tail matching needs a timestamped envelope even when nothing goes on the wire.
		return { role: "system" as const, content: "", sections, timestamp };
	}

	function presentMessage(message: Messages[number]): Messages[number] {
		const update = updateOf(message);
		if (update) return render(update);
		if (message.role === "system" && message.sections) {
			// Older journals contain native cwd patches as well as snapshots. Keep their other changes.
			if (mode === "user" && message.sections.cwd !== undefined) {
				const { cwd: _cwd, ...sections } = message.sections;
				return { ...message, sections };
			}
			for (const key of ["cwd", "change-working-dir"]) {
				const value = message.sections[key];
				if (value === null) delete previous[key];
				else if (value !== undefined) previous[key] = value;
			}
		}
		return message;
	}

	for (const message of others) result.push(presentMessage(message));
	if (first && carried.update !== undefined) {
		const keptEnd =
			first.providerSummary !== undefined
				? later.findLastIndex((message) => message.role === "compactionSummary") + 1
				: 0;
		const kept = later.splice(0, keptEnd);
		// A retained delta proves this cut was made by a delta-aware host. Reconcile
		// the carried state against the visible head, even if the snapshot predates
		// deltas. Older cuts must still replay their historical text verbatim.
		const pending = render(
			carried.update.presentation === "full" && kept.some((message) => updateOf(message)?.presentation === "delta")
				? { ...carried.update, presentation: "delta" }
				: carried.update,
		);
		// Diff the kept snapshots against the state at the cut. Only restore missing
		// fields after the summary, outside the provider's signed prefix.
		let keptUserUpdate = false;
		for (const message of kept) {
			const rendered = presentMessage(message);
			result.push(rendered);
			if (pending.role === "system" && rendered.role === "system" && rendered.sections) {
				for (const key of Object.keys(rendered.sections)) delete pending.sections[key];
			} else if (pending.role === "user" && updateOf(message)) {
				keptUserUpdate = true;
			}
		}
		if (pending.role === "user" ? !keptUserUpdate : Object.keys(pending.sections).length > 0) result.push(pending);
	}
	for (const message of later) result.push(presentMessage(message));
	return result;
}

function latestSnapshot(branch: SessionEntry[]): Snapshot | undefined {
	let previous: Snapshot | undefined;
	for (const entry of branch) {
		if (entry.type === "custom_message" && entry.customType === CONTEXT_TYPE) {
			previous = snapshot(entry.details) ?? previous;
		}
	}
	return previous;
}

function shouldSuppress(
	previous: Snapshot | undefined,
	cwd: string,
	notice: string | undefined,
	start: string,
): boolean {
	if (previous === undefined) {
		return cwdSection(cwd) === start && notice === undefined;
	}
	return previous.cwd === cwd && previous.notice === notice;
}

/** Project effective-directory snapshots without changing the selected-directory journal. */
export function registerCwdContext(
	pi: ExtensionAPI,
	currentCwd: (ctx: ExtensionContext) => string,
): (ctx: ExtensionContext, cwd: string, record: CwdRecord) => void {
	let prefix: PrefixCache | undefined;

	pi.on("before_agent_start", (event, ctx) => {
		const selected = currentCwd(ctx);
		prefix = refreshPrefix(prefix, ctx);
		const start = prefix.carried.start;
		// Once Pi has recorded the leading section, later selections are snapshots only.
		const initial = presentationFor(ctx.model) === "system" ? selected : ctx.cwd;
		const cwd = start === undefined ? initial : start.slice(CWD_OPEN.length, -CWD_CLOSE.length);
		event.systemPromptOptions.cwd = cwd;
		// The native cwd renderer replaces backslashes, including literal POSIX filename characters.
		event.systemPromptOptions.sections.cwd = event.systemPromptOptions.cwd;
	});

	registerContextProjection(pi, (event, ctx) => {
		prefix = refreshPrefix(prefix, ctx);
		return {
			messages: present(event.messages, prefix.carried, presentationFor(ctx.model), ctx.cwd),
		};
	});

	return (ctx, cwd, record) => {
		const notice = record.kind === "restore" ? record.notice : undefined;
		if (record.kind === "restore") {
			const branch = ctx.sessionManager.getBranch(undefined, { images: "defer" });
			const start = startSection(branch, ctx.cwd) ?? cwdSection(ctx.cwd);
			if (shouldSuppress(latestSnapshot(branch), cwd, notice, start)) {
				return;
			}
		}
		pi.sendMessage(
			{
				customType: CONTEXT_TYPE,
				content: "",
				display: false,
				details: { cwd, notice, presentation: "delta" } satisfies Snapshot,
			},
			{ triggerTurn: false },
		);
	};
}
