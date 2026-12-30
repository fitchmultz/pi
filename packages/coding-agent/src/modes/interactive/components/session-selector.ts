import { type ExecFileException, execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import {
	type Component,
	Container,
	type Focusable,
	getKeybindings,
	Input,
	MouseRegion,
	Spacer,
	Text,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../../../core/keybindings.ts";
import type { SessionInfo, SessionListProgress } from "../../../core/session-manager.ts";
import { theme } from "../../../core/theme/theme.ts";
import { canonicalizePath, getPathComparisonKey, shortenHomePath } from "../../../utils/paths.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { handleListWheel, ListContainer, ListMouseRows, UNCHANGED_LIST_WHEEL } from "./list-mouse.ts";
import { filterAndSortSessions, hasSessionName, type NameFilter, type SortMode } from "./session-selector-search.ts";

type SessionScope = "current" | "all";

// A confirmed deletion can outlive the picker that started it.
const pendingDeletionPathKeys = new Set<string>();
const activeSessionSelectors = new Set<SessionSelectorComponent>();

function formatSessionDate(date: Date): string {
	const now = new Date();
	const diffMs = now.getTime() - date.getTime();
	const diffMins = Math.floor(diffMs / 60000);
	const diffHours = Math.floor(diffMs / 3600000);
	const diffDays = Math.floor(diffMs / 86400000);

	if (diffMins < 1) return "now";
	if (diffMins < 60) return `${diffMins}m`;
	if (diffHours < 24) return `${diffHours}h`;
	if (diffDays < 7) return `${diffDays}d`;
	if (diffDays < 30) return `${Math.floor(diffDays / 7)}w`;
	if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo`;
	return `${Math.floor(diffDays / 365)}y`;
}

/** Comparison key for a session file path; follows symlinks and ignores case on Windows. */
function getSessionPathKey(path: string, keys?: Map<string, string>): string {
	let key = keys?.get(path);
	if (key === undefined) {
		key = getPathComparisonKey(canonicalizePath(path));
		keys?.set(path, key);
	}
	return key;
}

function sortSessionInfos(sessions: SessionInfo[]): SessionInfo[] {
	return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

function mergeSessionLists(
	baseSessions: readonly SessionInfo[] | null,
	incomingSessions: readonly SessionInfo[],
): SessionInfo[] {
	if (!baseSessions || baseSessions.length === 0) {
		return sortSessionInfos([...incomingSessions]);
	}
	const byPath = new Map<string, SessionInfo>();
	for (const session of baseSessions) {
		byPath.set(session.path, session);
	}
	for (const incoming of incomingSessions) {
		const existing = byPath.get(incoming.path);
		if (!existing) {
			byPath.set(incoming.path, incoming);
			continue;
		}
		if (incoming.isSummary && !existing.isSummary) {
			byPath.set(incoming.path, {
				...incoming,
				name: incoming.name ?? existing.name,
				firstMessage: existing.firstMessage,
				allMessagesText: existing.allMessagesText,
				isSummary: false,
			});
			continue;
		}
		byPath.set(incoming.path, {
			...existing,
			...incoming,
			name: incoming.name ?? existing.name,
			isSummary: incoming.isSummary === true,
		});
	}
	return sortSessionInfos(Array.from(byPath.values()));
}

function omitDeletedSessions(sessions: SessionInfo[], deletedPathKeys: ReadonlySet<string>): SessionInfo[] {
	if (deletedPathKeys.size === 0) return sessions;
	return sessions.filter(({ path }) => {
		try {
			return !deletedPathKeys.has(getPathComparisonKey(realpathSync(path)));
		} catch {
			// A stale snapshot can still list a file or symlink whose target has been removed.
			return false;
		}
	});
}

class SessionSelectorHeader implements Component {
	private scope: SessionScope;
	private sortMode: SortMode;
	private nameFilter: NameFilter;
	private requestRender: () => void;
	private loading = false;
	private loadProgress: { loaded: number; total: number } | null = null;
	private showPath = false;
	private confirmingDeletePath: string | null = null;
	private statusMessage: { type: "info" | "error"; message: string } | null = null;
	private statusTimeout: ReturnType<typeof setTimeout> | null = null;
	private showRenameHint = false;

	constructor(scope: SessionScope, sortMode: SortMode, nameFilter: NameFilter, requestRender: () => void) {
		this.scope = scope;
		this.sortMode = sortMode;
		this.nameFilter = nameFilter;
		this.requestRender = requestRender;
	}

	setScope(scope: SessionScope): void {
		this.scope = scope;
	}

	setSortMode(sortMode: SortMode): void {
		this.sortMode = sortMode;
	}

	setNameFilter(nameFilter: NameFilter): void {
		this.nameFilter = nameFilter;
	}

	setLoading(loading: boolean): void {
		this.loading = loading;
		// Progress is scoped to the current load; clear whenever the loading state is set
		this.loadProgress = null;
	}

	setProgress(loaded: number, total: number): void {
		this.loadProgress = { loaded, total };
	}

	setShowPath(showPath: boolean): void {
		this.showPath = showPath;
	}

	setShowRenameHint(show: boolean): void {
		this.showRenameHint = show;
	}

	setConfirmingDeletePath(path: string | null): void {
		this.confirmingDeletePath = path;
	}

	private clearStatusTimeout(): void {
		if (!this.statusTimeout) return;
		clearTimeout(this.statusTimeout);
		this.statusTimeout = null;
	}

	setStatusMessage(msg: { type: "info" | "error"; message: string } | null, autoHideMs?: number): void {
		this.clearStatusTimeout();
		this.statusMessage = msg;
		if (!msg || !autoHideMs) return;

		this.statusTimeout = setTimeout(() => {
			this.statusMessage = null;
			this.statusTimeout = null;
			this.requestRender();
		}, autoHideMs);
	}

	invalidate(): void {}

	render(width: number): string[] {
		const title = this.scope === "current" ? "Resume Session (Current Folder)" : "Resume Session (All)";
		const leftText = theme.bold(title);

		const sortLabel = this.sortMode === "threaded" ? "Threaded" : this.sortMode === "recent" ? "Recent" : "Fuzzy";
		const sortText = theme.fg("muted", "Sort: ") + theme.fg("accent", sortLabel);

		const nameLabel = this.nameFilter === "all" ? "All" : "Named";
		const nameText = theme.fg("muted", "Name: ") + theme.fg("accent", nameLabel);

		let scopeText: string;
		if (this.loading) {
			const progressText = this.loadProgress ? `${this.loadProgress.loaded}/${this.loadProgress.total}` : "...";
			scopeText = `${theme.fg("muted", "○ Current Folder | ")}${theme.fg("accent", `Loading ${progressText}`)}`;
		} else if (this.scope === "current") {
			scopeText = `${theme.fg("accent", "◉ Current Folder")}${theme.fg("muted", " | ○ All")}`;
		} else {
			scopeText = `${theme.fg("muted", "○ Current Folder | ")}${theme.fg("accent", "◉ All")}`;
		}

		const rightText = truncateToWidth(`${scopeText}  ${nameText}  ${sortText}`, width, "");
		const availableLeft = Math.max(0, width - visibleWidth(rightText) - 1);
		const left = truncateToWidth(leftText, availableLeft, "");
		const spacing = Math.max(0, width - visibleWidth(left) - visibleWidth(rightText));

		// Build hint lines - changes based on state (all branches truncate to width)
		let hintLine1: string;
		let hintLine2: string;
		if (this.confirmingDeletePath !== null) {
			const confirmHint = `Delete session? ${keyHint("tui.select.confirm", "confirm")} · ${keyHint("tui.select.cancel", "cancel")}`;
			hintLine1 = theme.fg("error", truncateToWidth(confirmHint, width, "…"));
			hintLine2 = "";
		} else if (this.statusMessage) {
			const color = this.statusMessage.type === "error" ? "error" : "accent";
			hintLine1 = theme.fg(color, truncateToWidth(this.statusMessage.message, width, "…"));
			hintLine2 = "";
		} else {
			const pathState = this.showPath ? "(on)" : "(off)";
			const sep = theme.fg("muted", " · ");
			const hint1 =
				keyHint("tui.input.tab", "scope") + sep + theme.fg("muted", 're:<pattern> regex · "phrase" exact');
			const hint2Parts = [
				keyHint("app.session.toggleSort", "sort"),
				keyHint("app.session.toggleNamedFilter", "named"),
				keyHint("app.session.delete", "delete"),
				keyHint("app.session.togglePath", `path ${pathState}`),
			];
			if (this.showRenameHint) {
				hint2Parts.push(keyHint("app.session.rename", "rename"));
			}
			const hint2 = hint2Parts.join(sep);
			hintLine1 = truncateToWidth(hint1, width, "…");
			hintLine2 = truncateToWidth(hint2, width, "…");
		}

		return [`${left}${" ".repeat(spacing)}${rightText}`, hintLine1, hintLine2];
	}
}

/** A session tree node for hierarchical display */
interface SessionTreeNode {
	session: SessionInfo;
	children: SessionTreeNode[];
	latestActivity: number;
}

/** Flattened node for display with tree structure info */
interface FlatSessionNode {
	session: SessionInfo;
	depth: number;
	isLast: boolean;
	/** For each ancestor level, whether there are more siblings after it */
	ancestorContinues: boolean[];
}

/**
 * Build a tree structure from sessions based on parentSessionPath.
 * Returns root nodes sorted by modified date (descending).
 */
function buildSessionTree(sessions: SessionInfo[], pathKeys: Map<string, string>): SessionTreeNode[] {
	const byPath = new Map<string, SessionTreeNode>();

	for (const session of sessions) {
		const sessionPath = getSessionPathKey(session.path, pathKeys);
		byPath.set(sessionPath, { session, children: [], latestActivity: session.modified.getTime() });
	}

	const roots: SessionTreeNode[] = [];

	for (const session of sessions) {
		const node = byPath.get(pathKeys.get(session.path)!)!;
		const parentPath = session.parentSessionPath ? getSessionPathKey(session.parentSessionPath, pathKeys) : undefined;

		if (parentPath && byPath.has(parentPath)) {
			byPath.get(parentPath)!.children.push(node);
		} else {
			roots.push(node);
		}
	}

	const updateLatestActivity = (node: SessionTreeNode): number => {
		let latestActivity = node.session.modified.getTime();
		for (const child of node.children) {
			latestActivity = Math.max(latestActivity, updateLatestActivity(child));
		}
		node.latestActivity = latestActivity;
		return latestActivity;
	};

	for (const root of roots) {
		updateLatestActivity(root);
	}

	// Sort children and roots by latest activity in each subtree (descending)
	const sortNodes = (nodes: SessionTreeNode[]): void => {
		nodes.sort((a, b) => b.latestActivity - a.latestActivity);
		for (const node of nodes) {
			sortNodes(node.children);
		}
	};
	sortNodes(roots);

	return roots;
}

/**
 * Flatten tree into display list with tree structure metadata.
 */
function flattenSessionTree(roots: SessionTreeNode[]): FlatSessionNode[] {
	const result: FlatSessionNode[] = [];

	const walk = (node: SessionTreeNode, depth: number, ancestorContinues: boolean[], isLast: boolean): void => {
		result.push({ session: node.session, depth, isLast, ancestorContinues });

		for (let i = 0; i < node.children.length; i++) {
			const childIsLast = i === node.children.length - 1;
			// Only show continuation line for non-root ancestors
			const continues = depth > 0 ? !isLast : false;
			walk(node.children[i]!, depth + 1, [...ancestorContinues, continues], childIsLast);
		}
	};

	for (let i = 0; i < roots.length; i++) {
		walk(roots[i]!, 0, [], i === roots.length - 1);
	}

	return result;
}

/**
 * Custom session list component with multi-line items and search
 */
class SessionList implements Component, Focusable {
	public getSelectedSessionPath(): string | undefined {
		const selected = this.filteredSessions[this.selectedIndex];
		return selected?.session.path;
	}
	public getSearchQuery(): string {
		return this.searchInput.getValue();
	}
	private allSessions: SessionInfo[] = [];
	private filteredSessions: FlatSessionNode[] = [];
	private selectedIndex: number = 0;
	private readonly mouseRows = new ListMouseRows<string>();
	private selectionTouched = false;
	// Session to select once it appears, while a progressive reload has not yet delivered it
	private pendingSelectedPath?: string;
	private readonly searchInput = new Input();
	private readonly searchRegion = new MouseRegion(this.searchInput, () => undefined);
	private searchHeight = 0;
	private showCwd = false;
	private sortMode: SortMode = "threaded";
	private nameFilter: NameFilter = "all";
	private keybindings: KeybindingsManager;
	private showPath = false;
	private confirmingDeletePath: string | null = null;
	private currentSessionPathKey?: string;
	private readonly pathKeys = new Map<string, string>();
	public onSelect?: (sessionPath: string) => void;
	public onCancel?: () => void;
	public onExit: () => void = () => {};
	public onToggleScope?: () => void;
	public onToggleSort?: () => void;
	public onToggleNameFilter?: () => void;
	public onTogglePath?: (showPath: boolean) => void;
	public onDeleteConfirmationChange?: (path: string | null) => void;
	public onDeleteSession?: (sessionPath: string) => Promise<void>;
	public onRenameSession?: (sessionPath: string) => void;
	public onSearchQueryChange?: (query: string) => void;
	public onError?: (message: string) => void;
	private maxVisible: number = 10; // Max sessions visible (one line each)

	// Focusable implementation - propagate to searchInput for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		sessions: SessionInfo[],
		showCwd: boolean,
		sortMode: SortMode,
		nameFilter: NameFilter,
		keybindings: KeybindingsManager,
		currentSessionFilePath?: string,
	) {
		this.allSessions = sessions;
		this.filteredSessions = [];
		this.showCwd = showCwd;
		this.sortMode = sortMode;
		this.nameFilter = nameFilter;
		this.keybindings = keybindings;
		this.currentSessionPathKey = currentSessionFilePath
			? getSessionPathKey(currentSessionFilePath, this.pathKeys)
			: undefined;
		this.filterSessions("");

		// Handle Enter in search input - select current item
		this.searchInput.onSubmit = () => this.selectSession(this.getSelectedSessionPath());
	}

	clearPathKeys(): void {
		this.pathKeys.clear();
	}

	setSortMode(sortMode: SortMode): void {
		this.sortMode = sortMode;
		this.filterSessions(this.searchInput.getValue());
	}

	setNameFilter(nameFilter: NameFilter): void {
		this.nameFilter = nameFilter;
		this.filterSessions(this.searchInput.getValue());
	}

	/**
	 * @param partial true when more sessions are still loading; a selected session missing from a
	 * partial list stays the selection target until it arrives
	 */
	setSessions(sessions: SessionInfo[], showCwd: boolean, partial = false): void {
		const pendingPath = this.selectionTouched ? this.pendingSelectedPath : undefined;
		const selectedPath = this.selectionTouched ? (pendingPath ?? this.getSelectedSessionPath()) : undefined;
		this.allSessions = sessions;
		this.showCwd = showCwd;
		this.filterSessions(this.searchInput.getValue());
		if (!this.selectionTouched) {
			this.selectedIndex = 0;
		} else if (selectedPath) {
			const selectedIndex = this.filteredSessions.findIndex((node) => node.session.path === selectedPath);
			if (selectedIndex >= 0) {
				this.selectedIndex = selectedIndex;
				this.pendingSelectedPath = undefined;
			} else if (partial) {
				// The selected session may not have loaded yet: keep it as the target instead of
				// adopting whichever session the index now points to.
				this.pendingSelectedPath = selectedPath;
			} else {
				this.pendingSelectedPath = undefined;
			}
		}
	}

	private filterSessions(query: string): void {
		const trimmed = query.trim();
		const nameFiltered =
			this.nameFilter === "all" ? this.allSessions : this.allSessions.filter((session) => hasSessionName(session));

		if (this.sortMode === "threaded" && !trimmed) {
			// Threaded mode without search: show tree structure
			const roots = buildSessionTree(nameFiltered, this.pathKeys);
			this.filteredSessions = flattenSessionTree(roots);
		} else {
			// Other modes or with search: flat list
			const filtered = filterAndSortSessions(nameFiltered, query, this.sortMode, "all");
			this.filteredSessions = filtered.map((session) => ({
				session,
				depth: 0,
				isLast: true,
				ancestorContinues: [],
			}));
		}
		this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredSessions.length - 1));
	}

	private setConfirmingDeletePath(path: string | null): void {
		this.confirmingDeletePath = path;
		this.onDeleteConfirmationChange?.(path);
	}

	private startDeleteConfirmationForSelectedSession(): void {
		const path = this.getSelectedSessionPath();
		if (path === undefined || this.isDeletionPending(path)) return;

		// Prevent deleting current session
		if (this.isCurrentSessionPath(path)) {
			this.onError?.("Cannot delete the currently active session");
			return;
		}

		this.setConfirmingDeletePath(path);
	}

	private isDeletionPending(path: string): boolean {
		return pendingDeletionPathKeys.size > 0 && pendingDeletionPathKeys.has(getSessionPathKey(path, this.pathKeys));
	}

	private isCurrentSessionPath(path: string, keys?: Map<string, string>): boolean {
		if (!this.currentSessionPathKey) return false;
		return getSessionPathKey(path, keys) === this.currentSessionPathKey;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const lines: string[] = [];
		this.mouseRows.clear();
		const searchLines = this.searchRegion.render(width);
		this.searchHeight = searchLines.length;
		lines.push(...searchLines);
		lines.push(""); // Blank line after search

		if (this.filteredSessions.length === 0) {
			let emptyMessage: string;
			if (this.nameFilter === "named") {
				const toggleKey = keyText("app.session.toggleNamedFilter");
				if (this.showCwd) {
					emptyMessage = `  No named sessions found. Press ${toggleKey} to show all.`;
				} else {
					emptyMessage = `  No named sessions in current folder. Press ${toggleKey} to show all, or ${keyText("tui.input.tab")} to view all.`;
				}
			} else if (this.showCwd) {
				// "All" scope - no sessions anywhere that match filter
				emptyMessage = "  No sessions found";
			} else {
				// "Current folder" scope - hint to try "all"
				emptyMessage = `  No sessions in current folder. Press ${keyText("tui.input.tab")} to view all.`;
			}
			lines.push(theme.fg("muted", truncateToWidth(emptyMessage, width, "…")));
			return lines;
		}

		// Calculate visible range with scrolling
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), this.filteredSessions.length - this.maxVisible),
		);
		const endIndex = Math.min(startIndex + this.maxVisible, this.filteredSessions.length);

		// Render visible sessions (one line each with tree structure)
		for (let i = startIndex; i < endIndex; i++) {
			const node = this.filteredSessions[i]!;
			const session = node.session;
			const isSelected = i === this.selectedIndex;
			const isConfirmingDelete = session.path === this.confirmingDeletePath;
			const isCurrent = this.isCurrentSessionPath(session.path, this.pathKeys);

			// Build tree prefix
			const prefix = this.buildTreePrefix(node);

			// Session display text (name or first message)
			const hasName = !!session.name;
			const displayText = session.name ?? session.firstMessage;
			const normalizedMessage = displayText.replace(/[\x00-\x1f\x7f]/g, " ").trim();

			// Right side: message count and age
			const age = formatSessionDate(session.modified);
			const msgCount = String(session.messageCount);
			let rightPart = `${msgCount} ${age}`;
			if (this.showCwd && session.cwd) {
				rightPart = `${shortenHomePath(session.cwd)} ${rightPart}`;
			}
			if (this.showPath) {
				rightPart = `${shortenHomePath(session.path)} ${rightPart}`;
			}

			// Cursor
			const cursor = isSelected ? theme.fg("accent", "› ") : "  ";

			// Calculate available width for message
			const prefixWidth = visibleWidth(prefix);
			const rightWidth = visibleWidth(rightPart) + 2; // +2 for spacing
			const availableForMsg = width - 2 - prefixWidth - rightWidth; // -2 for cursor

			const truncatedMsg = truncateToWidth(normalizedMessage, Math.max(10, availableForMsg), "…");

			// Style message
			let messageColor: "error" | "warning" | "accent" | null = null;
			if (isConfirmingDelete) {
				messageColor = "error";
			} else if (isCurrent) {
				messageColor = "accent";
			} else if (hasName) {
				messageColor = "warning";
			}
			let styledMsg = messageColor ? theme.fg(messageColor, truncatedMsg) : truncatedMsg;
			if (isSelected) {
				styledMsg = theme.bold(styledMsg);
			}

			// Build line
			const leftPart = cursor + theme.fg("dim", prefix) + styledMsg;
			const leftWidth = visibleWidth(leftPart);
			const spacing = Math.max(1, width - leftWidth - visibleWidth(rightPart));
			const styledRight = theme.fg(isConfirmingDelete ? "error" : "dim", rightPart);

			let line = leftPart + " ".repeat(spacing) + styledRight;
			if (isSelected) {
				line = theme.bg("selectedBg", line);
			}
			this.mouseRows.set(lines.length, session.path);
			lines.push(truncateToWidth(line, width));
		}

		// Add scroll indicator if needed
		if (startIndex > 0 || endIndex < this.filteredSessions.length) {
			const scrollText = `  (${this.selectedIndex + 1}/${this.filteredSessions.length})`;
			const scrollInfo = theme.fg("muted", truncateToWidth(scrollText, width, ""));
			lines.push(scrollInfo);
		}

		return lines;
	}

	private buildTreePrefix(node: FlatSessionNode): string {
		if (node.depth === 0) {
			return "";
		}

		const parts = node.ancestorContinues.map((continues) => (continues ? "│  " : "   "));
		const branch = node.isLast ? "└─ " : "├─ ";
		return parts.join("") + branch;
	}

	handleWheel(event: TuiMouseEvent) {
		if (this.confirmingDeletePath !== null) return UNCHANGED_LIST_WHEEL;
		return handleListWheel(event, this.selectedIndex, this.filteredSessions.length, (index) => this.highlight(index));
	}

	handleMouse(event: TuiMouseEvent) {
		if (this.confirmingDeletePath !== null) return undefined;
		if (event.y >= 0 && event.y < this.searchHeight) {
			const result = this.searchRegion.handleMouse({ ...event, height: this.searchHeight });
			if (result) return result;
		}
		return this.mouseRows.handleMouse(
			event,
			(path) => {
				if (this.isDeletionPending(path)) return;
				const index = this.filteredSessions.findIndex((node) => node.session.path === path);
				if (index !== -1) this.highlight(index);
			},
			(path) => {
				// A click may complete after deletion changed the list drawn at press time.
				if (this.filteredSessions.some((node) => node.session.path === path)) this.selectSession(path);
			},
		);
	}

	private selectSession(path: string | undefined): void {
		if (path !== undefined && !this.isDeletionPending(path)) this.onSelect?.(path);
	}

	private highlight(index: number): void {
		this.selectedIndex = index;
		this.selectionTouched = true;
		this.pendingSelectedPath = undefined;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();

		// Handle delete confirmation state first - intercept all keys
		if (this.confirmingDeletePath !== null) {
			if (kb.matches(keyData, "tui.select.confirm")) {
				const pathToDelete = this.confirmingDeletePath;
				this.setConfirmingDeletePath(null);
				void this.onDeleteSession?.(pathToDelete);
				return;
			}
			if (kb.matches(keyData, "tui.select.cancel")) {
				this.setConfirmingDeletePath(null);
				return;
			}
			// Ignore all other keys while confirming
			return;
		}

		if (kb.matches(keyData, "tui.input.tab")) {
			if (this.onToggleScope) {
				this.onToggleScope();
			}
			return;
		}

		if (kb.matches(keyData, "app.session.toggleSort")) {
			this.onToggleSort?.();
			return;
		}

		if (this.keybindings.matches(keyData, "app.session.toggleNamedFilter")) {
			this.onToggleNameFilter?.();
			return;
		}

		// Ctrl+P: toggle path display
		if (kb.matches(keyData, "app.session.togglePath")) {
			this.showPath = !this.showPath;
			this.onTogglePath?.(this.showPath);
			return;
		}

		// Ctrl+D: initiate delete confirmation (useful on terminals that don't distinguish Ctrl+Backspace from Backspace)
		if (kb.matches(keyData, "app.session.delete")) {
			this.startDeleteConfirmationForSelectedSession();
			return;
		}

		// Rename selected session
		if (kb.matches(keyData, "app.session.rename")) {
			const path = this.getSelectedSessionPath();
			if (path !== undefined && !this.isDeletionPending(path)) {
				this.onRenameSession?.(path);
			}
			return;
		}

		// Ctrl+Backspace: non-invasive convenience alias for delete
		// Only triggers deletion when the query is empty; otherwise it is forwarded to the input
		if (kb.matches(keyData, "app.session.deleteNoninvasive")) {
			if (this.searchInput.getValue().length > 0) {
				this.handleSearchInput(keyData);
				return;
			}

			this.startDeleteConfirmationForSelectedSession();
			return;
		}

		this.selectionTouched = true;
		this.pendingSelectedPath = undefined;
		// Up arrow
		if (kb.matches(keyData, "tui.select.up")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
		}
		// Down arrow
		else if (kb.matches(keyData, "tui.select.down")) {
			this.selectedIndex = Math.min(this.filteredSessions.length - 1, this.selectedIndex + 1);
		}
		// Page up - jump up by maxVisible items
		else if (kb.matches(keyData, "tui.select.pageUp")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - this.maxVisible);
		}
		// Page down - jump down by maxVisible items
		else if (kb.matches(keyData, "tui.select.pageDown")) {
			this.selectedIndex = Math.min(this.filteredSessions.length - 1, this.selectedIndex + this.maxVisible);
		}
		// Enter
		else if (kb.matches(keyData, "tui.select.confirm")) {
			this.selectSession(this.getSelectedSessionPath());
		}
		// Escape - cancel
		else if (kb.matches(keyData, "tui.select.cancel")) {
			if (this.onCancel) {
				this.onCancel();
			}
		}
		// Pass everything else to search input
		else {
			this.handleSearchInput(keyData);
		}
	}

	/** Applies a key to the search query; a changed, non-empty query selects the top row, the best match. */
	private handleSearchInput(keyData: string): void {
		const previousQuery = this.searchInput.getValue();
		this.searchInput.handleInput(keyData);
		const query = this.searchInput.getValue();
		// Cursor keys leave the query as it is and must not move the selection.
		if (query === previousQuery) return;
		this.filterSessions(query);
		if (query.trim()) {
			this.selectedIndex = 0;
			// Untouched, sessions that are still loading keep the selection on the top row instead of on this session.
			this.selectionTouched = false;
			this.pendingSelectedPath = undefined;
		}
		this.onSearchQueryChange?.(query);
	}
}

type SessionsLoader = (onProgress?: SessionListProgress, signal?: AbortSignal) => Promise<SessionInfo[]>;

interface SessionLoad {
	controller: AbortController;
	deletedPathKeys: Set<string>;
}

/** Show the first rows immediately, then publish at most one cumulative snapshot per frame.
 * The loader's return value supersedes any queued snapshot, without waiting for the timer.
 */
async function loadWithProgress(loader: SessionsLoader, controller: AbortController, publish: SessionListProgress) {
	const { signal } = controller;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const cancel = () => clearTimeout(timer);
	signal.addEventListener("abort", cancel, { once: true });
	try {
		return await new Promise<SessionInfo[]>((resolve, reject) => {
			let pending: readonly SessionInfo[] | undefined;
			let loaded = 0;
			let total = 0;
			let shownRows = false;
			const flush = () => {
				timer = undefined;
				shownRows ||= !!pending?.length;
				try {
					publish(loaded, total, pending);
				} catch (error) {
					// A timer runs outside the loader's promise. Report the original error even if it ignores abort.
					reject(error);
					controller.abort(error);
				}
				pending = undefined;
			};
			loader((count, size, sessions) => {
				if (signal.aborted) return;
				loaded = count;
				total = size;
				pending = sessions ?? pending;
				if (!shownRows && pending?.length) {
					cancel();
					flush();
				} else {
					timer ??= setTimeout(flush, 40);
				}
			}, signal).then(resolve, reject);
		});
	} finally {
		cancel();
		signal.removeEventListener("abort", cancel);
	}
}

/**
 * Delete a session file, trying the `trash` CLI first, then falling back to unlink
 */
async function deleteSessionFile(
	sessionPath: string,
): Promise<{ ok: boolean; method: "trash" | "unlink"; error?: string }> {
	// Try `trash` first (if installed)
	const trashArgs = sessionPath.startsWith("-") ? ["--", sessionPath] : [sessionPath];
	const trash = await new Promise<{ error: ExecFileException | null; stderr: string }>((resolve) => {
		execFile("trash", trashArgs, (error, _stdout, stderr) => resolve({ error, stderr }));
	});

	// If trash reports success, or the file is gone afterwards, treat it as successful
	if (!trash.error || !existsSync(sessionPath)) {
		return { ok: true, method: "trash" };
	}

	// Fallback to permanent deletion
	try {
		await unlink(sessionPath);
		return { ok: true, method: "unlink" };
	} catch (err) {
		const unlinkError = err instanceof Error ? err.message : String(err);
		const { code, signal, message } = trash.error;
		const spawnError = typeof code !== "number" && !signal ? message : undefined;
		const hint = [spawnError, trash.stderr.trim().split("\n")[0]].filter(Boolean).join(" · ").slice(0, 200);
		const error = hint ? `${unlinkError} (trash: ${hint})` : unlinkError;
		return { ok: false, method: "unlink", error };
	}
}

/**
 * Component that renders a session selector
 */
export class SessionSelectorComponent extends ListContainer implements Focusable {
	get capturesViewportInput(): boolean {
		return this.mode !== "rename";
	}

	handleInput(data: string): void {
		if (this.mode === "rename") {
			const kb = getKeybindings();
			if (kb.matches(data, "tui.select.cancel")) {
				this.exitRenameMode();
				return;
			}
			this.renameInput.handleInput(data);
			return;
		}

		this.sessionList.handleInput(data);
	}

	private canRename = true;
	private sessionList: SessionList;
	private header: SessionSelectorHeader;
	private keybindings: KeybindingsManager;
	private scope: SessionScope = "current";
	private sortMode: SortMode = "threaded";
	private nameFilter: NameFilter = "all";
	private currentSessions: SessionInfo[] | null = null;
	private allSessions: SessionInfo[] | null = null;
	private currentSessionsLoader: SessionsLoader;
	private allSessionsLoader: SessionsLoader;
	private currentFullTextLoader?: SessionsLoader;
	private allFullTextLoader?: SessionsLoader;
	private requestRender: () => void;
	private renameSession?: (sessionPath: string, currentName: string | undefined) => Promise<void>;
	private currentLoad: SessionLoad | null = null;
	private allLoad: SessionLoad | null = null;
	private currentFullTextLoad: SessionLoad | null = null;
	private allFullTextLoad: SessionLoad | null = null;
	private currentFullTextLoaded = false;
	private allFullTextLoaded = false;
	private disposed = false;

	private mode: "list" | "rename" = "list";
	private renameInput = new Input();
	private renameTargetPath: string | null = null;

	// Focusable implementation - propagate to sessionList for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.sessionList.focused = value;
		this.renameInput.focused = value;
		if (value && this.mode === "rename") {
			this.renameInput.focused = true;
		}
	}

	private buildBaseLayout(content: Component, options?: { showHeader?: boolean }): void {
		this.clear();
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
		this.addChild(new Spacer(1));
		if (options?.showHeader ?? true) {
			this.addChild(this.header);
			this.addChild(new Spacer(1));
		}
		this.addChild(content);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
	}

	constructor(
		currentSessionsLoader: SessionsLoader,
		allSessionsLoader: SessionsLoader,
		onSelect: (sessionPath: string) => void,
		onCancel: () => void,
		onExit: () => void,
		requestRender: () => void,
		options?: {
			renameSession?: (sessionPath: string, currentName: string | undefined) => Promise<void>;
			showRenameHint?: boolean;
			keybindings?: KeybindingsManager;
			currentFullTextLoader?: SessionsLoader;
			allFullTextLoader?: SessionsLoader;
		},
		currentSessionFilePath?: string,
	) {
		super((event) => (this.mode === "rename" ? undefined : this.sessionList.handleWheel(event)));
		this.keybindings = options?.keybindings ?? KeybindingsManager.create();
		this.currentSessionsLoader = currentSessionsLoader;
		this.allSessionsLoader = allSessionsLoader;
		this.currentFullTextLoader = options?.currentFullTextLoader;
		this.allFullTextLoader = options?.allFullTextLoader;
		this.requestRender = requestRender;
		this.header = new SessionSelectorHeader(this.scope, this.sortMode, this.nameFilter, this.requestRender);
		const renameSession = options?.renameSession;
		this.renameSession = renameSession;
		this.canRename = !!renameSession;
		this.header.setShowRenameHint(options?.showRenameHint ?? this.canRename);

		// Create session list (starts empty, will be populated after load)
		this.sessionList = new SessionList(
			[],
			false,
			this.sortMode,
			this.nameFilter,
			this.keybindings,
			currentSessionFilePath,
		);

		this.buildBaseLayout(this.sessionList);

		this.renameInput.onSubmit = (value) => {
			void this.confirmRename(value);
		};

		// Ensure header status timeouts are cleared when leaving the selector
		this.sessionList.onSelect = (sessionPath) => {
			this.dispose();
			onSelect(sessionPath);
		};
		this.sessionList.onCancel = () => {
			this.dispose();
			onCancel();
		};
		this.sessionList.onExit = () => {
			this.dispose();
			onExit();
		};
		this.sessionList.onToggleScope = () => this.toggleScope();
		this.sessionList.onToggleSort = () => this.toggleSortMode();
		this.sessionList.onToggleNameFilter = () => this.toggleNameFilter();
		this.sessionList.onSearchQueryChange = (query) => {
			if (query.trim().length > 0) {
				void this.loadFullTextScope(this.scope);
			}
		};
		this.sessionList.onRenameSession = (sessionPath) => {
			if (!renameSession) return;
			if (this.scope === "current" ? this.currentLoad : this.allLoad) return;

			const sessions = this.scope === "all" ? (this.allSessions ?? []) : (this.currentSessions ?? []);
			const session = sessions.find((s) => s.path === sessionPath);
			this.enterRenameMode(sessionPath, session?.name);
		};

		// Sync list events to header
		this.sessionList.onTogglePath = (showPath) => {
			this.header.setShowPath(showPath);
			this.requestRender();
		};
		this.sessionList.onDeleteConfirmationChange = (path) => {
			this.header.setConfirmingDeletePath(path);
			this.requestRender();
		};
		this.sessionList.onError = (msg) => {
			this.header.setStatusMessage({ type: "error", message: msg }, 3000);
			this.requestRender();
		};

		// Handle session deletion
		this.sessionList.onDeleteSession = async (sessionPath: string) => {
			const pathKey = getSessionPathKey(sessionPath);
			if (pendingDeletionPathKeys.has(pathKey)) return;
			pendingDeletionPathKeys.add(pathKey);
			try {
				const result = await deleteSessionFile(sessionPath);
				if (result.ok) {
					for (const selector of activeSessionSelectors) selector.removeDeletedSession(pathKey);
				}
				if (this.disposed) return;

				if (result.ok) {
					const msg = result.method === "trash" ? "Session moved to trash" : "Session deleted";
					this.header.setStatusMessage({ type: "info", message: msg }, 2000);
					await this.refreshSessionsAfterMutation();
				} else {
					const errorMessage = result.error ?? "Unknown error";
					this.header.setStatusMessage({ type: "error", message: `Failed to delete: ${errorMessage}` }, 3000);
				}
			} finally {
				pendingDeletionPathKeys.delete(pathKey);
			}

			if (!this.disposed) this.requestRender();
		};

		// Start loading current sessions immediately
		activeSessionSelectors.add(this);
		void this.loadScope("current");
	}

	public dispose(): void {
		this.disposed = true;
		activeSessionSelectors.delete(this);
		this.header.setStatusMessage(null);
		this.cancelLoads();
	}

	private removeDeletedSession(pathKey: string): void {
		for (const load of [this.currentLoad, this.allLoad, this.currentFullTextLoad, this.allFullTextLoad]) {
			load?.deletedPathKeys.add(pathKey);
		}

		const deletedPathKeys = new Set([pathKey]);
		if (this.currentSessions) {
			this.currentSessions = omitDeletedSessions(this.currentSessions, deletedPathKeys);
		}
		if (this.allSessions) {
			this.allSessions = omitDeletedSessions(this.allSessions, deletedPathKeys);
		}
		const showCwd = this.scope === "all";
		const sessions = showCwd ? this.allSessions : this.currentSessions;
		const loading = (showCwd ? this.allLoad : this.currentLoad) !== null;
		this.sessionList.setSessions(sessions ?? [], showCwd, loading);
		this.requestRender();
	}

	private cancelLoads(): void {
		if (this.currentLoad) {
			this.currentLoad.controller.abort();
			this.currentLoad = null;
			this.currentSessions = null;
		}
		if (this.allLoad) {
			this.allLoad.controller.abort();
			this.allLoad = null;
			this.allSessions = null;
		}
		if (this.currentFullTextLoad) {
			this.currentFullTextLoad.controller.abort();
			this.currentFullTextLoad = null;
		}
		if (this.allFullTextLoad) {
			this.allFullTextLoad.controller.abort();
			this.allFullTextLoad = null;
		}
	}

	private enterRenameMode(sessionPath: string, currentName: string | undefined): void {
		this.mode = "rename";
		this.renameTargetPath = sessionPath;
		this.renameInput.setValue(currentName ?? "");
		this.renameInput.focused = true;

		const panel = new Container();
		panel.addChild(new Text(theme.bold("Rename Session"), 1, 0));
		panel.addChild(new Spacer(1));
		panel.addChild(this.renameInput);
		panel.addChild(new Spacer(1));
		panel.addChild(
			new Text(
				theme.fg("muted", `${keyText("tui.input.submit")} to save · ${keyText("tui.select.cancel")} to cancel`),
				1,
				0,
			),
		);

		this.buildBaseLayout(panel, { showHeader: false });
		this.requestRender();
	}

	private exitRenameMode(): void {
		this.mode = "list";
		this.renameTargetPath = null;

		this.buildBaseLayout(this.sessionList);

		this.requestRender();
	}

	private async confirmRename(value: string): Promise<void> {
		const next = value.trim();
		if (!next) return;
		const target = this.renameTargetPath;
		if (!target) {
			this.exitRenameMode();
			return;
		}

		// Find current name for callback
		const renameSession = this.renameSession;
		if (!renameSession) {
			this.exitRenameMode();
			return;
		}

		try {
			await renameSession(target, next);
			await this.refreshSessionsAfterMutation();
		} finally {
			this.exitRenameMode();
		}
	}

	private async loadScope(scope: SessionScope): Promise<void> {
		if (scope === "current" ? this.currentLoad : this.allLoad) return;

		const showCwd = scope === "all";
		const load: SessionLoad = { controller: new AbortController(), deletedPathKeys: new Set() };
		if (scope === "current") {
			this.currentLoad = load;
		} else {
			this.allLoad = load;
		}
		this.header.setScope(scope);
		this.header.setLoading(true);
		this.requestRender();

		const isActive = () => (scope === "current" ? this.currentLoad : this.allLoad) === load;
		const hasFullTextActivity = () =>
			scope === "current"
				? this.currentFullTextLoad !== null || this.currentFullTextLoaded
				: this.allFullTextLoad !== null || this.allFullTextLoaded;
		const onProgress: SessionListProgress = (loaded, total, partialSessions) => {
			if (!isActive()) return;
			if (partialSessions) {
				const existing = scope === "current" ? this.currentSessions : this.allSessions;
				const sessions = omitDeletedSessions(
					hasFullTextActivity() ? mergeSessionLists(existing, partialSessions) : [...partialSessions],
					load.deletedPathKeys,
				);
				if (scope === "current") {
					this.currentSessions = sessions;
				} else {
					this.allSessions = sessions;
				}
				if (scope === this.scope) this.sessionList.setSessions(sessions, showCwd, true);
			}
			if (scope !== this.scope) return;
			this.header.setProgress(loaded, total);
			this.requestRender();
		};

		try {
			const loader = scope === "current" ? this.currentSessionsLoader : this.allSessionsLoader;
			const loadedSessions = await loadWithProgress(loader, load.controller, onProgress);
			if (!isActive()) return;
			const existing = scope === "current" ? this.currentSessions : this.allSessions;
			const sessions = omitDeletedSessions(
				hasFullTextActivity() ? mergeSessionLists(existing, loadedSessions) : loadedSessions,
				load.deletedPathKeys,
			);

			if (scope === "current") {
				this.currentSessions = sessions;
				this.currentLoad = null;
			} else {
				this.allSessions = sessions;
				this.allLoad = null;
			}

			if (scope !== this.scope) return;
			this.header.setLoading(false);
			this.sessionList.setSessions(sessions, showCwd);
			this.requestRender();
		} catch (err) {
			if (!isActive()) return;
			if (scope === "current") {
				this.currentLoad = null;
				this.currentSessions = null;
			} else {
				this.allLoad = null;
				this.allSessions = null;
			}
			if (scope !== this.scope) return;

			const message = err instanceof Error ? err.message : String(err);
			this.header.setLoading(false);
			this.header.setStatusMessage({ type: "error", message: `Failed to load sessions: ${message}` }, 4000);
			this.sessionList.setSessions([], showCwd);
			this.requestRender();
		}
	}

	private async loadFullTextScope(scope: SessionScope): Promise<void> {
		const loader = scope === "current" ? this.currentFullTextLoader : this.allFullTextLoader;
		if (!loader) return;
		if (
			scope === "current"
				? this.currentFullTextLoaded || this.currentFullTextLoad !== null
				: this.allFullTextLoaded || this.allFullTextLoad !== null
		) {
			return;
		}

		const showCwd = scope === "all";
		const load: SessionLoad = { controller: new AbortController(), deletedPathKeys: new Set() };
		if (scope === "current") {
			this.currentFullTextLoad = load;
		} else {
			this.allFullTextLoad = load;
		}

		const isActive = () => (scope === "current" ? this.currentFullTextLoad : this.allFullTextLoad) === load;
		const onProgress: SessionListProgress = (_loaded, _total, partialSessions) => {
			if (!isActive() || !partialSessions) return;
			const existing = scope === "current" ? this.currentSessions : this.allSessions;
			const merged = omitDeletedSessions(mergeSessionLists(existing, partialSessions), load.deletedPathKeys);
			if (scope === "current") {
				this.currentSessions = merged;
			} else {
				this.allSessions = merged;
			}
			if (scope === this.scope) {
				this.sessionList.setSessions(merged, showCwd, true);
				this.requestRender();
			}
		};

		try {
			const fullTextSessions = await loadWithProgress(loader, load.controller, onProgress);
			if (!isActive()) return;
			const existing = scope === "current" ? this.currentSessions : this.allSessions;
			const merged = omitDeletedSessions(mergeSessionLists(existing, fullTextSessions), load.deletedPathKeys);
			if (scope === "current") {
				this.currentSessions = merged;
				this.currentFullTextLoad = null;
				this.currentFullTextLoaded = true;
			} else {
				this.allSessions = merged;
				this.allFullTextLoad = null;
				this.allFullTextLoaded = true;
			}
			if (scope === this.scope) {
				const summaryLoading = (scope === "current" ? this.currentLoad : this.allLoad) !== null;
				this.sessionList.setSessions(merged, showCwd, summaryLoading);
				this.requestRender();
			}
		} catch {
			if (!isActive()) return;
			if (scope === "current") {
				this.currentFullTextLoad = null;
			} else {
				this.allFullTextLoad = null;
			}
		}
	}

	private toggleSortMode(): void {
		// Cycle: threaded -> recent -> relevance -> threaded
		this.sortMode = this.sortMode === "threaded" ? "recent" : this.sortMode === "recent" ? "relevance" : "threaded";
		this.header.setSortMode(this.sortMode);
		this.sessionList.setSortMode(this.sortMode);
		this.requestRender();
	}

	private toggleNameFilter(): void {
		this.nameFilter = this.nameFilter === "all" ? "named" : "all";
		this.header.setNameFilter(this.nameFilter);
		this.sessionList.setNameFilter(this.nameFilter);
		this.requestRender();
	}

	private async refreshSessionsAfterMutation(): Promise<void> {
		this.cancelLoads();
		this.sessionList.clearPathKeys();
		this.currentSessions = null;
		this.allSessions = null;
		this.currentFullTextLoaded = false;
		this.allFullTextLoaded = false;
		await this.loadScope(this.scope);
		if (this.sessionList.getSearchQuery().trim().length > 0) {
			void this.loadFullTextScope(this.scope);
		}
	}

	private toggleScope(): void {
		this.scope = this.scope === "current" ? "all" : "current";
		const sessions = this.scope === "current" ? this.currentSessions : this.allSessions;
		const loading = (this.scope === "current" ? this.currentLoad : this.allLoad) !== null;
		this.header.setScope(this.scope);
		this.header.setLoading(loading);
		this.sessionList.setSessions(sessions ?? [], this.scope === "all", loading || sessions === null);
		this.requestRender();
		if (sessions === null && !loading) void this.loadScope(this.scope);
		if (this.sessionList.getSearchQuery().trim().length > 0) {
			void this.loadFullTextScope(this.scope);
		}
	}

	getSessionList(): SessionList {
		return this.sessionList;
	}
}
