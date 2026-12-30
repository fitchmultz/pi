import { execFile, execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { LRUCache } from "lru-cache";
import semver from "semver";
import type { TerminalColorMode } from "./colors.ts";
import { parseExifOrientation, parseWebpExifOrientation, readWebpExifOrientation } from "./exif-orientation.ts";
import { MAX_ENCODED_IMAGE_ENTRIES, sixelEncoding } from "./image-encoding.ts";
import { deleteKittyUnicodeImage, encodeKittyChunks } from "./kitty-unicode.ts";
import { stripTerminalSequences, visibleWidth } from "./utils.ts";

export type ImageProtocol = "kitty" | "iterm2" | "sixel" | null;

export interface TerminalCapabilities {
	images: ImageProtocol;
	/** Kitty images occupy ordinary Unicode cells rather than cursor-anchored placements. */
	kittyPlaceholders?: boolean;
	tmuxPassthrough?: boolean;
	/** tmux forwards uploads even when the pane is hidden. */
	tmuxPassthroughAll?: boolean;
	trueColor: boolean;
	hyperlinks: boolean;
	/** Show Markdown destinations and leave link activation to the terminal client. */
	inlineUrls?: boolean;
}

export interface CellDimensions {
	widthPx: number;
	heightPx: number;
}

export interface ImageDimensions {
	widthPx: number;
	heightPx: number;
}

export interface ImageRenderOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	preserveAspectRatio?: boolean;
	/** Kitty image ID. If provided, reuses/replaces existing image with this ID. */
	imageId?: number;
	/** Whether Kitty should apply its default cursor movement after placement. */
	moveCursor?: boolean;
	/** Source MIME type for protocols that transcode/encode from source bytes (e.g. Sixel). */
	mimeType?: string;
}

export interface SixelEncodeRequest {
	base64Data: string;
	mimeType: string;
	widthPx: number;
	heightPx: number;
}

/**
 * Encode an image to a Sixel DCS sequence (`\x1bP...q...\x1b\\`).
 * Encoders should include DEC raster attributes (`"Pan;Pad;Ph;Pv`); `renderImage` inserts
 * `"1;1;<widthPx>;<heightPx>` automatically when an encoder omits them.
 */
export type SixelImageEncoder = (request: SixelEncodeRequest) => string | null;

export interface TmuxClientCapabilities {
	termname: string;
	termtype: string;
	features: readonly string[];
	flags: readonly string[];
	name?: string;
	created?: string;
}

export interface TmuxCapabilities {
	hyperlinks: boolean;
	sixel: boolean;
	passthrough?: boolean;
	passthroughAll?: boolean;
	cellDimensions?: CellDimensions;
	/** Clients attached to this pane's tmux session (empty when detached). */
	clients?: readonly TmuxClientCapabilities[];
	/** Number of tmux clients currently viewing this pane's window (0 when detached or background window). */
	windowActiveClients?: number;
	/** Whether this pane is the active pane in its window. */
	paneActive?: boolean;
}

export type TmuxCapabilityProbe = () => boolean | TmuxCapabilities;

export interface RefreshCapabilitiesOptions {
	force?: boolean;
	minIntervalMs?: number;
	tmuxProbe?: TmuxCapabilityProbe;
}

export interface RefreshCapabilitiesResult {
	capabilities: TerminalCapabilities;
	changed: boolean;
	cellDimensionsChanged: boolean;
}

type CapabilitiesCache =
	| { kind: "empty" }
	| { kind: "detected"; value: TerminalCapabilities; lastRefreshedAt?: number; startupSnapshot?: TmuxCapabilities }
	| { kind: "manual"; value: TerminalCapabilities };

const DEFAULT_TMUX_REFRESH_MIN_INTERVAL_MS = 200;

let capabilitiesCache: CapabilitiesCache = { kind: "empty" };
let capabilityOverrides: Partial<TerminalCapabilities> = {};
const capabilitiesChangeListeners = new Set<(capabilities: TerminalCapabilities) => void>();

// Default cell dimensions - updated by TUI when terminal responds to query
let cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 };

export function getCellDimensions(): CellDimensions {
	return cellDimensions;
}

export function setCellDimensions(dims: CellDimensions): void {
	cellDimensions = dims;
}

export function isTmuxEnvironment(): boolean {
	const term = process.env.TERM?.toLowerCase() || "";
	return Boolean(process.env.TMUX || term.startsWith("tmux"));
}

/** True when capabilities are auto-detected rather than manually pinned via `setCapabilities()`. */
export function isAutoDetectedCapabilities(): boolean {
	return capabilitiesCache.kind !== "manual";
}

/** Subscribe to dynamic terminal capability changes (e.g. tmux client switch on focus/resize). */
export function onCapabilitiesChange(listener: (capabilities: TerminalCapabilities) => void): () => void {
	capabilitiesChangeListeners.add(listener);
	return () => {
		capabilitiesChangeListeners.delete(listener);
	};
}

function capabilitiesEqual(a: TerminalCapabilities, b: TerminalCapabilities): boolean {
	return (
		a.images === b.images &&
		a.kittyPlaceholders === b.kittyPlaceholders &&
		a.tmuxPassthrough === b.tmuxPassthrough &&
		a.tmuxPassthroughAll === b.tmuxPassthroughAll &&
		a.trueColor === b.trueColor &&
		a.hyperlinks === b.hyperlinks &&
		a.inlineUrls === b.inlineUrls
	);
}

/**
 * Register the encoder used for DEC Sixel terminals (including tmux 3.4+ with Sixel support).
 * Without one, Sixel-capable terminals render text fallbacks.
 */
export function setSixelEncoder(encoder: SixelImageEncoder | undefined): void {
	sixelEncoding.sync = encoder;
	sixelEncoding.reset();
}

export function isTmuxDisplayClient(client: TmuxClientCapabilities): boolean {
	return !client.flags.includes("control-mode") && !client.flags.includes("no-output");
}

function resolveTmuxTarget(): string[] {
	if (process.env.TMUX_PANE) return ["-t", process.env.TMUX_PANE];
	// Fallback when TMUX_PANE is unset: $TMUX has the form "<socket>,<pid>,<session_id>".
	const sessionMatch = /,(\d+)$/.exec(process.env.TMUX ?? "");
	return sessionMatch ? ["-t", `$${sessionMatch[1]}`] : [];
}

/**
 * Parses combined output of `tmux display-message ... ; list-clients ...` scoped to the pane's session.
 * Clients belonging to other sessions or non-display control-mode/no-output clients are excluded.
 */
export function parseTmuxProbeOutput(output: string): TmuxCapabilities {
	let paneSessionId = "";
	let sixelSupport = false;
	let passthrough = false;
	let passthroughAll = false;
	let dims: CellDimensions | undefined;
	let windowActiveClients: number | undefined;
	let paneActive: boolean | undefined;
	const clients: TmuxClientCapabilities[] = [];

	for (const rawLine of output.split(/\r?\n/)) {
		if (!rawLine) continue;
		const parts = rawLine.split("\t");
		const recordType = parts[0];
		if (recordType === "PANE") {
			const [
				,
				sessionIdRaw = "",
				sixelSupportRaw = "",
				cellSizeRaw = "",
				passthroughRaw = "",
				windowActiveClientsRaw = "",
				paneActiveRaw = "",
			] = parts;
			paneSessionId = sessionIdRaw.trim();
			sixelSupport = sixelSupportRaw.trim() !== "0";
			const cellMatch = /^(\d+)x(\d+)$/.exec(cellSizeRaw.trim());
			const widthPx = cellMatch ? Number.parseInt(cellMatch[1]!, 10) : 0;
			const heightPx = cellMatch ? Number.parseInt(cellMatch[2]!, 10) : 0;
			dims = widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : undefined;
			const trimmedPassthrough = passthroughRaw.trim();
			passthrough = ["on", "all", "1"].includes(trimmedPassthrough);
			passthroughAll = trimmedPassthrough === "all";
			const trimmedWindowActiveClients = windowActiveClientsRaw.trim();
			if (/^\d+$/.test(trimmedWindowActiveClients)) {
				windowActiveClients = Number.parseInt(trimmedWindowActiveClients, 10);
			}
			const trimmedPaneActive = paneActiveRaw.trim();
			if (trimmedPaneActive === "1") paneActive = true;
			else if (trimmedPaneActive === "0") paneActive = false;
		} else if (recordType === "CLIENT") {
			const [
				,
				sessionIdRaw = "",
				termnameRaw = "",
				termtypeRaw = "",
				featuresRaw = "",
				flagsRaw = "",
				nameRaw = "",
				createdRaw = "",
			] = parts;
			const clientSessionId = sessionIdRaw.trim();
			if (paneSessionId && clientSessionId && clientSessionId !== paneSessionId) continue;
			const name = nameRaw.trim();
			const created = createdRaw.trim();
			clients.push({
				termname: termnameRaw.trim(),
				termtype: termtypeRaw.trim(),
				features: featuresRaw
					.split(",")
					.map((feature) => feature.trim())
					.filter(Boolean),
				flags: flagsRaw
					.split(",")
					.map((flag) => flag.trim())
					.filter(Boolean),
				...(name ? { name } : {}),
				...(created ? { created } : {}),
			});
		}
	}

	const displayClients = clients.filter(isTmuxDisplayClient);
	const hyperlinks =
		displayClients.length > 0 && displayClients.every((client) => client.features.includes("hyperlinks"));
	const sixel =
		sixelSupport && displayClients.length > 0 && displayClients.every((client) => client.features.includes("sixel"));
	return {
		hyperlinks,
		sixel,
		passthrough,
		passthroughAll,
		...(dims ? { cellDimensions: dims } : {}),
		clients,
		...(windowActiveClients !== undefined ? { windowActiveClients } : {}),
		...(paneActive !== undefined ? { paneActive } : {}),
	};
}

function buildTmuxProbeArgs(): string[] {
	// Scope both queries to this pane/session so detached panes never inherit another session's client.
	const target = resolveTmuxTarget();
	return [
		"display-message",
		"-p",
		...target,
		"PANE\t#{session_id}\t#{sixel_support}\t#{window_cell_width}x#{window_cell_height}\t#{allow-passthrough}\t#{window_active_clients}\t#{pane_active}",
		";",
		"list-clients",
		...target,
		"-F",
		"CLIENT\t#{session_id}\t#{client_termname}\t#{client_termtype}\t#{client_termfeatures}\t#{client_flags}\t#{client_name}\t#{client_created}",
	];
}

/**
 * Queries this pane's tmux options and the client(s) attached to its session in a single call
 * for OSC 8 hyperlink forwarding, image passthrough, outer client identity, native Sixel support,
 * and current cell pixel dimensions.
 */
function probeTmuxCapabilities(): TmuxCapabilities {
	try {
		const output = execFileSync("tmux", buildTmuxProbeArgs(), {
			encoding: "utf8",
			timeout: 250,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return parseTmuxProbeOutput(output);
	} catch {
		return { hyperlinks: false, sixel: false, clients: [] };
	}
}

/** Async single-invocation pane-scoped tmux capability & attached-client snapshot. */
export async function probeTmuxCapabilitiesAsync(): Promise<TmuxCapabilities> {
	const { stdout } = await promisify(execFile)("tmux", buildTmuxProbeArgs(), {
		encoding: "utf8",
		timeout: 250,
	});
	return parseTmuxProbeOutput(stdout);
}

function normalizeTmuxCapabilities(result: boolean | TmuxCapabilities): TmuxCapabilities {
	if (typeof result === "boolean") {
		return { hyperlinks: result, sixel: false };
	}
	return result;
}

function isKittyOrGhostty(termProgram: string, term: string): boolean {
	return !!(
		process.env.KITTY_WINDOW_ID ||
		termProgram === "kitty" ||
		process.env.GHOSTTY_RESOURCES_DIR ||
		termProgram === "ghostty" ||
		term.includes("ghostty")
	);
}

function iTermVersion(): string | undefined {
	// tmux sets TERM_PROGRAM_VERSION to its own version. iTerm2's LC_* variables survive tmux and SSH.
	return (
		process.env.LC_TERMINAL_VERSION ||
		(process.env.TERM_PROGRAM?.toLowerCase() !== "tmux" ? process.env.TERM_PROGRAM_VERSION : undefined)
	);
}

function iTermVersionAtLeast(minVersion: string, fallbackWhenUnknown: boolean): boolean {
	const version = iTermVersion();
	const parsed = version ? semver.coerce(version) : null;
	return parsed ? semver.gte(parsed, minVersion) : fallbackWhenUnknown;
}

export function iTermSupportsKitty(): boolean {
	// iTerm2 introduced direct Kitty graphics in 3.5.6.
	return iTermVersionAtLeast("3.5.6", true);
}

function iTermSupportsKittyPlaceholders(): boolean {
	// iTerm2 3.5.6-3.6.6 mis-parsed virtual placeholder image IDs; require 3.6.7+ and a known version.
	return iTermVersionAtLeast("3.6.7", false);
}

function tmuxOuterSupportsPlaceholdersFromEnv(termProgram: string, term: string): boolean {
	if (process.env.POCKETMUX === "1" || termProgram === "pocketmux" || isKittyOrGhostty(termProgram, term)) return true;
	const iTerm = process.env.ITERM_SESSION_ID || process.env.LC_TERMINAL?.toLowerCase() === "iterm2";
	return (Boolean(iTerm) || termProgram === "iterm.app") && iTermSupportsKittyPlaceholders();
}

function tmuxClientSupportsPlaceholders(client: TmuxClientCapabilities, termProgram: string): boolean {
	const termtype = client.termtype.toLowerCase();
	const termname = client.termname.toLowerCase();
	if (
		termtype.startsWith("ghostty") ||
		termname.includes("ghostty") ||
		termtype.startsWith("kitty") ||
		termname.includes("kitty") ||
		termtype.startsWith("pocketmux") ||
		termname.includes("pocketmux")
	) {
		return true;
	}
	if (termtype.startsWith("xterm.js") && (process.env.POCKETMUX === "1" || termProgram === "pocketmux")) {
		return true;
	}
	const iTermMatch = /^iterm2\b(.*)$/i.exec(client.termtype);
	if (iTermMatch) {
		const version = iTermMatch[1]?.trim();
		if (version) {
			const parsed = semver.coerce(version);
			return parsed ? semver.gte(parsed, "3.6.7") : false;
		}
		return iTermSupportsKittyPlaceholders();
	}
	return false;
}

function tmuxOuterSupportsPlaceholders(
	termProgram: string,
	term: string,
	clients?: readonly TmuxClientCapabilities[],
): boolean {
	if (clients !== undefined) {
		const displayClients = clients.filter(isTmuxDisplayClient);
		if (displayClients.length > 0) {
			return displayClients.every((client) => tmuxClientSupportsPlaceholders(client, termProgram));
		}
	}
	return tmuxOuterSupportsPlaceholdersFromEnv(termProgram, term);
}

function detectCapabilitiesFromEnvironment(
	tmuxProbe: TmuxCapabilityProbe,
	images: ImageProtocol | undefined,
	hyperlinks: boolean | undefined,
): TerminalCapabilities {
	const termProgram = process.env.TERM_PROGRAM?.toLowerCase() || "";
	const terminalEmulator = process.env.TERMINAL_EMULATOR?.toLowerCase() || "";
	const term = process.env.TERM?.toLowerCase() || "";
	const colorTerm = process.env.COLORTERM?.toLowerCase() || "";
	const hasTrueColorHint = colorTerm === "truecolor" || colorTerm === "24bit" || term.endsWith("-direct");
	const isWindowsConsole = process.platform === "win32";

	// Query tmux for hyperlink forwarding, attached client identity, native Sixel graphics, and cell pixel size.
	if (process.env.TMUX || term.startsWith("tmux")) {
		const envPlaceholderClient =
			(images === undefined || images === "kitty") && tmuxOuterSupportsPlaceholdersFromEnv(termProgram, term);
		const tmux =
			hyperlinks !== undefined && images !== undefined && !envPlaceholderClient
				? { hyperlinks, sixel: images === "sixel" }
				: normalizeTmuxCapabilities(tmuxProbe());
		if (tmux.cellDimensions) {
			setCellDimensions(tmux.cellDimensions);
		}
		const placeholderClient =
			(images === undefined || images === "kitty") && tmuxOuterSupportsPlaceholders(termProgram, term, tmux.clients);
		const kitty = placeholderClient && Boolean(tmux.passthrough);
		const displayClients = tmux.clients?.filter(isTmuxDisplayClient);
		// Never emit Sixel unless every attached display client actually advertises `sixel`
		// (emitting Sixel without client support makes tmux render `SIXEL IMAGE (WxH)+++...`).
		const sixel =
			tmux.sixel &&
			(displayClients === undefined ||
				(displayClients.length > 0 && displayClients.every((client) => client.features.includes("sixel"))));
		return {
			images: kitty ? "kitty" : sixel ? "sixel" : null,
			...(kitty ? { kittyPlaceholders: true, tmuxPassthrough: true } : {}),
			...(kitty && tmux.passthroughAll ? { tmuxPassthroughAll: true } : {}),
			trueColor: hasTrueColorHint,
			hyperlinks: tmux.hyperlinks,
		};
	}

	// screen does not forward OSC 8 hyperlinks, so keep them off there. It also drops 24-bit color
	// unless its `truecolor` option is on, which an inherited COLORTERM cannot tell. PI_TRUE_COLOR=1
	// or the terminal.trueColor setting opts in.
	if (term.startsWith("screen")) {
		return { images: null, trueColor: term.endsWith("-direct"), hyperlinks: false };
	}

	// Herdr forwards OSC 8 hyperlinks and supports the Kitty graphics protocol. Check it before
	// outer-terminal detection because variables like KITTY_WINDOW_ID can leak into its panes.
	if (termProgram === "herdr") {
		return { images: "kitty", trueColor: hasTrueColorHint, hyperlinks: true };
	}

	if (termProgram === "rex") {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	// Orca supports Kitty graphics but only advertises it through ORCA_IMAGE_PROTOCOL. Require
	// both signals so Orca releases predating that advertisement keep the text fallback instead
	// of reserving image rows that nothing renders.
	if (termProgram === "orca" && process.env.ORCA_IMAGE_PROTOCOL === "kitty") {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (isKittyOrGhostty(termProgram, term)) {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (process.env.WEZTERM_PANE || termProgram === "wezterm") {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	// Warp supports the Kitty graphics protocol and OSC 8 hyperlinks.
	if (termProgram === "warpterminal" || process.env.WARP_SESSION_ID || process.env.WARP_TERMINAL_SESSION_UUID) {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (
		process.env.ITERM_SESSION_ID ||
		termProgram === "iterm.app" ||
		process.env.LC_TERMINAL?.toLowerCase() === "iterm2"
	) {
		return { images: "iterm2", trueColor: true, hyperlinks: true };
	}

	if (
		termProgram === "foot" ||
		term.startsWith("foot") ||
		termProgram === "contour" ||
		term.startsWith("contour") ||
		termProgram === "rio" ||
		term.startsWith("rio") ||
		termProgram === "mintty" ||
		term.startsWith("mlterm")
	) {
		return { images: "sixel", trueColor: true, hyperlinks: true };
	}

	if (process.env.WT_SESSION) {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	// Alacritty does not set TERM_PROGRAM. It sets TERM=alacritty when its terminfo entry is
	// installed (otherwise xterm-256color) and ALACRITTY_WINDOW_ID on Unix and macOS.
	const isAlacritty = termProgram === "alacritty" || term.startsWith("alacritty") || process.env.ALACRITTY_WINDOW_ID;
	if (isAlacritty || termProgram === "vscode" || termProgram === "zed") {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	if (terminalEmulator === "jetbrains-jediterm") {
		return { images: null, trueColor: true, hyperlinks: false };
	}

	// Windows Terminal does not always set WT_SESSION, for example when it hosts
	// a cmd.exe launched directly from Win+R. Modern Windows consoles support
	// truecolor; keep hyperlinks off unless we positively detected support above.
	if (isWindowsConsole) {
		return { images: null, trueColor: true, hyperlinks: false };
	}

	// Unknown terminal: be conservative. OSC 8 is rendered invisibly as "just
	// text" on terminals that swallow it, which means the URL disappears from
	// the rendered output. Default to the legacy `text (url)` behavior unless we
	// have positively identified a hyperlink-capable terminal above.
	return { images: null, trueColor: hasTrueColorHint, hyperlinks: false };
}

function parseBooleanCapabilityOverride(value: string | undefined): boolean | undefined {
	return value === "1" ? true : value === "0" ? false : undefined;
}

function detectWithOverrides(
	tmuxProbe: TmuxCapabilityProbe,
	overrides: Partial<TerminalCapabilities>,
): TerminalCapabilities {
	const hyperlinks = overrides.hyperlinks ?? parseBooleanCapabilityOverride(process.env.PI_HYPERLINKS);
	const imageProtocol = process.env.PI_IMAGE_PROTOCOL?.toLowerCase();
	const envImages =
		imageProtocol === "kitty" || imageProtocol === "iterm2" || imageProtocol === "sixel"
			? imageProtocol
			: imageProtocol === "none" || imageProtocol === "0"
				? null
				: undefined;
	const images = overrides.images === undefined ? envImages : overrides.images;
	const detected = detectCapabilitiesFromEnvironment(tmuxProbe, images, hyperlinks);
	const trueColor = overrides.trueColor ?? parseBooleanCapabilityOverride(process.env.PI_TRUE_COLOR);
	return {
		...detected,
		...overrides,
		...(images !== undefined ? { images } : {}),
		...(trueColor !== undefined ? { trueColor } : {}),
		...(hyperlinks !== undefined ? { hyperlinks } : {}),
	};
}

export function detectCapabilities(tmuxProbe: TmuxCapabilityProbe = probeTmuxCapabilities): TerminalCapabilities {
	return detectWithOverrides(tmuxProbe, {});
}

export function getCapabilities(): TerminalCapabilities {
	if (capabilitiesCache.kind === "empty") {
		let startupSnapshot: TmuxCapabilities | undefined;
		const value = detectWithOverrides(() => {
			startupSnapshot = probeTmuxCapabilities();
			return startupSnapshot;
		}, capabilityOverrides);
		capabilitiesCache = { kind: "detected", value, startupSnapshot };
	}
	return capabilitiesCache.value;
}

/** The CLI may have already probed the pane while preparing the first frame. */
export function takeStartupTmuxSnapshot(): TmuxCapabilities | undefined {
	if (capabilitiesCache.kind !== "detected") return;
	const snapshot = capabilitiesCache.startupSnapshot;
	capabilitiesCache.startupSnapshot = undefined;
	return snapshot;
}

export function tmuxRefreshThrottled(minIntervalMs = DEFAULT_TMUX_REFRESH_MIN_INTERVAL_MS): boolean {
	return (
		capabilitiesCache.kind === "detected" &&
		capabilitiesCache.lastRefreshedAt !== undefined &&
		Date.now() - capabilitiesCache.lastRefreshedAt < minIntervalMs
	);
}

/**
 * Re-probes dynamic tmux client capabilities (throttled for rapid resize bursts unless `force` is true).
 * Returns whether the effective terminal capabilities or tmux-reported cell pixel dimensions changed.
 */
export function refreshCapabilities(options: RefreshCapabilitiesOptions = {}): RefreshCapabilitiesResult {
	const { force = false, minIntervalMs = DEFAULT_TMUX_REFRESH_MIN_INTERVAL_MS, tmuxProbe } = options;
	if (capabilitiesCache.kind === "manual" && !tmuxProbe) {
		return { capabilities: capabilitiesCache.value, changed: false, cellDimensionsChanged: false };
	}
	if (!isTmuxEnvironment() && !tmuxProbe) {
		return { capabilities: getCapabilities(), changed: false, cellDimensionsChanged: false };
	}
	if (!force && tmuxRefreshThrottled(minIntervalMs)) {
		return { capabilities: getCapabilities(), changed: false, cellDimensionsChanged: false };
	}
	const previous = capabilitiesCache.kind === "empty" ? undefined : capabilitiesCache.value;
	const previousCell = getCellDimensions();
	const next = detectWithOverrides(tmuxProbe ?? probeTmuxCapabilities, capabilityOverrides);
	const nextCell = getCellDimensions();
	// Only throttle subsequent re-probes after the initial detection seed.
	capabilitiesCache = {
		kind: "detected",
		value: next,
		...(previous !== undefined ? { lastRefreshedAt: Date.now() } : {}),
	};
	const changed = previous !== undefined && !capabilitiesEqual(previous, next);
	const cellDimensionsChanged =
		previousCell.widthPx !== nextCell.widthPx || previousCell.heightPx !== nextCell.heightPx;
	if (changed) {
		for (const listener of capabilitiesChangeListeners) {
			listener(next);
		}
	}
	return { capabilities: next, changed, cellDimensionsChanged };
}

export function getTerminalColorMode(capabilities: TerminalCapabilities = getCapabilities()): TerminalColorMode {
	return capabilities.trueColor ? "truecolor" : "256color";
}

export function resetCapabilitiesCache(): void {
	capabilitiesCache = { kind: "empty" };
}

/** Override selected auto-detected capabilities. */
export function setCapabilityOverrides(overrides: Partial<TerminalCapabilities>): void {
	if (
		capabilityOverrides.images === overrides.images &&
		capabilityOverrides.kittyPlaceholders === overrides.kittyPlaceholders &&
		capabilityOverrides.tmuxPassthrough === overrides.tmuxPassthrough &&
		capabilityOverrides.tmuxPassthroughAll === overrides.tmuxPassthroughAll &&
		capabilityOverrides.trueColor === overrides.trueColor &&
		capabilityOverrides.hyperlinks === overrides.hyperlinks &&
		capabilityOverrides.inlineUrls === overrides.inlineUrls
	) {
		return;
	}
	capabilityOverrides = { ...overrides };
	capabilitiesCache = { kind: "empty" };
}

/** Override the cached capabilities. Useful in tests to exercise both code paths. */
export function setCapabilities(caps: TerminalCapabilities): void {
	capabilitiesCache = { kind: "manual", value: caps };
}

const KITTY_PREFIX = "\x1b_G";
const ITERM2_PREFIX = "\x1b]1337;File=";
const SIXEL_PREFIX = "\x1bP";

interface SixelSequenceSpan {
	start: number;
	bodyStart: number;
	bodyEnd: number;
	end: number;
}

function findSixelHeader(line: string, fromIndex = 0): { start: number; bodyStart: number } | undefined {
	let index = fromIndex;
	while (index < line.length) {
		const start = line.indexOf(SIXEL_PREFIX, index);
		if (start === -1) return undefined;
		let cursor = start + SIXEL_PREFIX.length;
		while (cursor < line.length) {
			const code = line.charCodeAt(cursor);
			if ((code >= 0x30 && code <= 0x39) || code === 0x3b) {
				cursor++;
				continue;
			}
			break;
		}
		if (cursor < line.length && line.charCodeAt(cursor) === 0x71 /* 'q' */) {
			return { start, bodyStart: cursor + 1 };
		}
		index = start + SIXEL_PREFIX.length;
	}
	return undefined;
}

function findSixelSequence(line: string, fromIndex = 0): SixelSequenceSpan | undefined {
	const header = findSixelHeader(line, fromIndex);
	if (!header) return undefined;
	const bodyEnd = line.indexOf("\x1b\\", header.bodyStart);
	if (bodyEnd === -1) return undefined;
	return {
		start: header.start,
		bodyStart: header.bodyStart,
		bodyEnd,
		end: bodyEnd + 2,
	};
}

export function isSixelImageLine(line: string): boolean {
	return line.includes(SIXEL_PREFIX) && findSixelHeader(line) !== undefined;
}

export function isImageLine(line: string): boolean {
	// Fast path: sequence at line start (single-row images)
	if (line.startsWith(KITTY_PREFIX) || line.startsWith(ITERM2_PREFIX)) {
		return true;
	}
	if (line.startsWith(SIXEL_PREFIX) && findSixelHeader(line, 0)?.start === 0) {
		return true;
	}
	// Slow path: sequence elsewhere (multi-row images have cursor-up prefix)
	return line.includes(KITTY_PREFIX) || line.includes(ITERM2_PREFIX) || isSixelImageLine(line);
}

/**
 * Cells covered by the image placement on an image line. Rows are relative to the line; columns are
 * absolute, with `endCol` exclusive and `Infinity` when the image width cannot be read.
 */
export interface ImageLineExtent {
	firstRow: number;
	lastRow: number;
	startCol: number;
	endCol: number;
}

/**
 * Return the cells an image line draws over. Kitty places the image at the line and extends it
 * downward; iTerm2 lines move the cursor up before drawing, so the image ends at the line.
 */
export function getImageLineExtent(line: string): ImageLineExtent | undefined {
	const kittyStart = line.indexOf(KITTY_PREFIX);
	if (kittyStart !== -1) {
		const controls = /\x1b_G([^;]*);/.exec(line)?.[1] ?? "";
		const columnValue = /(?:^|,)c=(\d+)(?:,|$)/.exec(controls)?.[1];
		const columns =
			columnValue === undefined
				? getRegisteredKittyImageMetadataFromControls(controls)?.columns
				: Number.parseInt(columnValue, 10);
		const startCol = visibleWidth(line.slice(0, kittyStart));
		const rows = getKittyImagePlacementRows(line) ?? 1;
		return { firstRow: 0, lastRow: rows - 1, startCol, endCol: startCol + (columns ?? Infinity) };
	}
	const iterm2Start = line.indexOf(ITERM2_PREFIX);
	if (iterm2Start !== -1) {
		const before = line.slice(0, iterm2Start);
		const moveUp = /\x1b\[(\d+)A$/.exec(before);
		// Only a plain cell count is a known width; `auto`, pixel and percent widths depend on the image.
		const columnValue = /[;=]width=(\d+)[;:]/.exec(line.slice(iterm2Start))?.[1];
		// visibleWidth counts the cursor-up sequence as text, so measure only what precedes it.
		const startCol = visibleWidth(moveUp ? before.slice(0, moveUp.index) : before);
		return {
			firstRow: moveUp ? -Number.parseInt(moveUp[1]!, 10) : 0,
			lastRow: 0,
			startCol,
			endCol: startCol + (columnValue === undefined ? Infinity : Number.parseInt(columnValue, 10)),
		};
	}
	const sixelHeader = findSixelHeader(line);
	if (!sixelHeader) return undefined;
	const metadata = getSixelImageMetadata(line);
	const startCol = visibleWidth(line.slice(0, sixelHeader.start));
	const rows = metadata?.rows ?? 1;
	return {
		firstRow: 0,
		lastRow: rows - 1,
		startCol,
		endCol: startCol + (metadata?.columns ?? Infinity),
	};
}

/** Return the complete top-anchored image command, including all chunks of a Kitty upload. */
export function getCellImageSequence(line: string): string | undefined {
	const start = line.indexOf(KITTY_PREFIX);
	if (start !== -1) {
		const end = line.indexOf("\x1b\\", line.lastIndexOf(KITTY_PREFIX));
		return end === -1 ? undefined : line.slice(start, end + 2);
	}
	const span = findSixelSequence(line);
	return span && line.slice(span.start, span.end);
}

/** Remove Kitty, iTerm2, and Sixel image sequences, including iTerm2's cursor-up prefix, keeping the text. */
export function stripImageSequences(line: string): string {
	let stripped = line.replace(/\x1b_G[^\x1b]*\x1b\\/g, "").replace(/(?:\x1b\[\d+A)?\x1b\]1337;File=[^\x07]*\x07/g, "");
	if (!stripped.includes(SIXEL_PREFIX)) return stripped;
	let result = "";
	let cursor = 0;
	while (cursor < stripped.length) {
		const span = findSixelSequence(stripped, cursor);
		if (!span) {
			result += stripped.slice(cursor);
			break;
		}
		result += stripped.slice(cursor, span.start);
		cursor = span.end;
	}
	stripped = result;
	return stripped;
}

/**
 * Generate a random image ID in [1, 0x7fffffff] for Kitty graphics protocol.
 * Uses random IDs to avoid collisions between different module instances
 * (e.g., main app vs extensions).
 */
export function allocateImageId(): number {
	// Konsole parses Kitty graphics keys as signed 32-bit integers. Larger IDs read as 0, so the image
	// is never stored and `d=I` deletes every such placement (#12548).
	return Math.floor(Math.random() * 0x7fffffff) + 1;
}

export function encodeKitty(
	base64Data: string,
	options: {
		columns?: number;
		rows?: number;
		imageId?: number;
		/** Whether Kitty should apply its default cursor movement after placement. Default: true. */
		moveCursor?: boolean;
	} = {},
): string {
	const params: string[] = ["a=T", "f=100", "q=2"];

	if (options.moveCursor === false) params.push("C=1");
	if (options.columns) params.push(`c=${options.columns}`);
	if (options.rows) params.push(`r=${options.rows}`);
	if (options.imageId) params.push(`i=${options.imageId}`);

	return encodeKittyChunks(base64Data, params.join(","), false);
}

/**
 * Delete a Kitty graphics image by ID.
 * Uses uppercase 'I' to also free the image data.
 */
export function deleteKittyImage(imageId: number): string {
	return deleteKittyUnicodeImage(imageId, false);
}

/**
 * Delete all visible Kitty graphics images.
 * Uses uppercase 'A' to also free the image data.
 */
export function deleteAllKittyImages(): string {
	return "\x1b_Ga=d,d=A,q=2\x1b\\";
}

/** Delete all visible Kitty placements while retaining their uploaded image data. */
export function deleteAllKittyPlacements(): string {
	return "\x1b_Ga=d,d=a,q=2\x1b\\";
}

export function encodeITerm2(
	base64Data: string,
	options: {
		width?: number | string;
		height?: number | string;
		name?: string;
		preserveAspectRatio?: boolean;
		inline?: boolean;
	} = {},
): string {
	const params: string[] = [
		`inline=${options.inline !== false ? 1 : 0}`,
		`size=${Buffer.byteLength(base64Data, "base64")}`,
	];

	if (options.width !== undefined) params.push(`width=${options.width}`);
	if (options.height !== undefined) params.push(`height=${options.height}`);
	if (options.name) {
		const nameBase64 = Buffer.from(options.name).toString("base64");
		params.push(`name=${nameBase64}`);
	}
	if (options.preserveAspectRatio === false) {
		params.push("preserveAspectRatio=0");
	}

	return `\x1b]1337;File=${params.join(";")}:${base64Data}\x07`;
}

export interface ImageCellSize {
	columns: number;
	rows: number;
}

export interface KittyImageMetadata extends ImageCellSize {
	imageId: number;
	widthPx: number;
	heightPx: number;
}

export interface SixelImageMetadata extends ImageCellSize {
	widthPx: number;
	heightPx: number;
}

interface ParsedSixelBands {
	measured?: ImageDimensions;
	prefix: string;
	rasterPrefix?: string;
	paletteHeader: string;
	bands: string[];
	bandStartColors: Array<number | undefined>;
}

interface RegisteredKittyImageMetadata extends KittyImageMetadata {
	transmissionGeneration: number;
}

export interface KittyImagePlacement {
	imageId: number;
	transmissionGeneration: number;
	transmissionBytes: number;
	estimatedDecodedBytes: number;
	rows: number;
	sequence: string;
	replacementLine: string;
}

const kittyImageMetadata = new Map<number, RegisteredKittyImageMetadata>();
let kittyTransmissionGeneration = 0;
// Tallest registered image. Bounds backward searches for image lines above a
// viewport: no image line further up than this can reach into it.
let maxKittyImageRows = 0;
let maxSixelImageRows = 0;

export function registerKittyImageMetadata(metadata: KittyImageMetadata): void {
	kittyTransmissionGeneration += 1;
	maxKittyImageRows = Math.max(maxKittyImageRows, metadata.rows);
	kittyImageMetadata.delete(metadata.imageId);
	kittyImageMetadata.set(metadata.imageId, { ...metadata, transmissionGeneration: kittyTransmissionGeneration });
	if (kittyImageMetadata.size > 1000) {
		const oldestImageId = kittyImageMetadata.keys().next().value;
		if (oldestImageId !== undefined) kittyImageMetadata.delete(oldestImageId);
	}
}

/** Return the row height of the tallest Kitty image registered so far. */
export function getMaxKittyImageRows(): number {
	return maxKittyImageRows;
}

/** Return the row height of the tallest top-anchored image (Kitty or Sixel) registered so far. */
export function getMaxImageRows(): number {
	return Math.max(maxKittyImageRows, maxSixelImageRows);
}

function parseSixelRasterDimensions(sequence: string, span: SixelSequenceSpan): ImageDimensions | undefined {
	const bodyHead = sequence.slice(span.bodyStart, Math.min(span.bodyEnd, span.bodyStart + 64));
	const match = /^"\d+;\d+;(\d+);(\d+)/.exec(bodyHead);
	if (!match) return undefined;
	const widthPx = Number.parseInt(match[1]!, 10);
	const heightPx = Number.parseInt(match[2]!, 10);
	return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : undefined;
}

function ensureSixelRasterAttributes(sequence: string, widthPx: number, heightPx: number): string {
	const span = findSixelSequence(sequence);
	if (!span || parseSixelRasterDimensions(sequence, span)) return sequence;
	return `${sequence.slice(0, span.bodyStart)}"1;1;${widthPx};${heightPx}${sequence.slice(span.bodyStart)}`;
}

function measureSixelBandDimensions(sequence: string): { widthPx: number; heightPx: number } | undefined {
	const parsed = parseSixelBands(sequence);
	if (!parsed || parsed.bands.length === 0) return undefined;
	if (parsed.measured) return parsed.measured;
	let maxCols = 0;
	for (const band of parsed.bands) {
		for (const pass of band.split("$")) {
			let cols = 0;
			let i = 0;
			while (i < pass.length) {
				const ch = pass.charCodeAt(i);
				if (ch === 0x23) {
					// Color selector (#n or #n;...)
					i++;
					while (
						i < pass.length &&
						((pass.charCodeAt(i) >= 0x30 && pass.charCodeAt(i) <= 0x39) || pass.charCodeAt(i) === 0x3b)
					) {
						i++;
					}
					continue;
				}
				if (ch === 0x21) {
					// Repeat introducer (!<count><sixel>)
					i++;
					let count = 0;
					while (i < pass.length && pass.charCodeAt(i) >= 0x30 && pass.charCodeAt(i) <= 0x39) {
						count = count * 10 + (pass.charCodeAt(i) - 0x30);
						i++;
					}
					if (i < pass.length && pass.charCodeAt(i) >= 0x3f && pass.charCodeAt(i) <= 0x7e) {
						cols += Math.max(1, count);
						i++;
					}
					continue;
				}
				if (ch >= 0x3f && ch <= 0x7e) {
					cols++;
				}
				i++;
			}
			if (cols > maxCols) maxCols = cols;
		}
	}
	parsed.measured = { widthPx: Math.max(1, maxCols), heightPx: parsed.bands.length * 6 };
	return parsed.measured;
}

export function getSixelImageMetadata(line: string): SixelImageMetadata | undefined {
	const span = findSixelSequence(line);
	return span && sixelMetadata(line, span);
}

function sixelMetadata(line: string, span: SixelSequenceSpan): SixelImageMetadata | undefined {
	const raster =
		parseSixelRasterDimensions(line, span) ?? measureSixelBandDimensions(line.slice(span.start, span.end));
	if (!raster) return undefined;
	const dims = getCellDimensions();
	const rows = Math.max(1, Math.ceil(raster.heightPx / dims.heightPx));
	maxSixelImageRows = Math.max(maxSixelImageRows, rows);
	return {
		columns: Math.max(1, Math.ceil(raster.widthPx / dims.widthPx)),
		rows,
		widthPx: raster.widthPx,
		heightPx: raster.heightPx,
	};
}

// One parsed-band slot per cached encoded Sixel image.
const sixelBandsCache = new LRUCache<string, ParsedSixelBands>({ max: MAX_ENCODED_IMAGE_ENTRIES });

function parseSixelBands(sequence: string): ParsedSixelBands | undefined {
	const cached = sixelBandsCache.get(sequence);
	if (cached) return cached;
	const span = findSixelSequence(sequence);
	if (!span) return undefined;
	const prefix = sequence.slice(span.start, span.bodyStart);
	const body = sequence.slice(span.bodyStart, span.bodyEnd);
	let offset = 0;
	let rasterPrefix: string | undefined;
	const rasterMatch = /^"(\d+);(\d+);(\d+);(\d+)/.exec(body);
	if (rasterMatch) {
		rasterPrefix = `"${rasterMatch[1]};${rasterMatch[2]};${rasterMatch[3]};`;
		offset = rasterMatch[0].length;
	}
	// Leading palette definitions (#n;1;... or #n;2;...) stay intact across cropped bands.
	const palettePattern = /#\d+;[12];\d+;\d+;\d+/gy;
	palettePattern.lastIndex = offset;
	let paletteEnd = offset;
	while (palettePattern.exec(body) !== null) {
		paletteEnd = palettePattern.lastIndex;
	}
	const paletteHeader = body.slice(offset, paletteEnd);
	const bandBody = body.slice(paletteEnd);
	const bands = bandBody.split("-");
	const bandStartColors: Array<number | undefined> = new Array(bands.length);
	let activeColor: number | undefined;
	const colorSelector = /#(\d+)/g;
	for (let i = 0; i < bands.length; i++) {
		bandStartColors[i] = activeColor;
		colorSelector.lastIndex = 0;
		let match = colorSelector.exec(bands[i]!);
		while (match !== null) {
			activeColor = Number.parseInt(match[1]!, 10);
			match = colorSelector.exec(bands[i]!);
		}
	}
	const parsed = { prefix, rasterPrefix, paletteHeader, bands, bandStartColors };
	sixelBandsCache.set(sequence, parsed);
	return parsed;
}

/** Crop a Sixel image line vertically by slicing its 6-pixel bands in O(bands) time. */
export function cropSixelImageLine(line: string, hiddenRows: number, visibleRows: number): string {
	const span = findSixelSequence(line);
	if (!span) return line;
	const metadata = sixelMetadata(line, span);
	if (!metadata || hiddenRows < 0 || hiddenRows >= metadata.rows || visibleRows <= 0) return line;
	const croppedRows = Math.min(visibleRows, metadata.rows - hiddenRows);
	if (hiddenRows === 0 && croppedRows === metadata.rows) return line;
	const sequence = line.slice(span.start, span.end);
	const parsed = parseSixelBands(sequence);
	if (!parsed || parsed.bands.length === 0) return line;

	// A terminal may paint every encoded band, even past the declared raster height.
	// Fit whole bands to the visible cells rather than rounding into the next text row.
	const { heightPx } = getCellDimensions();
	const startBand = Math.min(parsed.bands.length - 1, Math.floor((hiddenRows * heightPx) / 6));
	const maxHeightPx = croppedRows * heightPx;
	const endBand = Math.min(parsed.bands.length, startBand + Math.max(1, Math.floor(maxHeightPx / 6)));
	const croppedHeightPx = Math.min(maxHeightPx, metadata.heightPx - startBand * 6, (endBand - startBand) * 6);
	const firstBand = parsed.bands[startBand] ?? "";
	const inheritedColor = startBand > 0 ? parsed.bandStartColors[startBand] : undefined;
	const colorPrefix = inheritedColor !== undefined && !firstBand.startsWith("#") ? `#${inheritedColor}` : "";
	const croppedSequence = `${parsed.prefix}${parsed.rasterPrefix ?? `"1;1;${metadata.widthPx};`}${croppedHeightPx}${parsed.paletteHeader}${colorPrefix}${parsed.bands.slice(startBand, endBand).join("-")}\x1b\\`;
	return `${line.slice(0, span.start)}${croppedSequence}${line.slice(span.end)}`;
}

interface LayoutSixel {
	kind: "sixel";
	line: string;
	rows: number;
	cellHeight: number;
	span: SixelSequenceSpan;
	placeholder?: string;
}

export type LayoutImage = LayoutSixel | { kind: "kitty"; line: string; rows: number };

// Scroll frames reuse the document's line array. Key by array and row, never by a megabyte raster.
const layoutSixels = new WeakMap<readonly string[], Map<number, LayoutSixel>>();

/** Resolve only placements the viewport encounters, without splitting the image into bands. */
export function getLayoutImage(lines: readonly string[], row: number): LayoutImage | undefined {
	const line = lines[row];
	if (!line?.includes("\x1b")) return undefined;
	if (line.startsWith(KITTY_PREFIX) || !isSixelImageLine(line)) {
		const kitty = getKittyImageMetadata(line);
		return kitty && { kind: "kitty", rows: kitty.rows, line };
	}
	const cellHeight = getCellDimensions().heightPx;
	let placements = layoutSixels.get(lines);
	const cached = placements?.get(row);
	if (cached?.line === line && cached.cellHeight === cellHeight) return cached;
	const span = findSixelSequence(line);
	if (!span) return undefined;
	const metadata = sixelMetadata(line, span);
	if (!metadata) return undefined;
	if (!placements) {
		placements = new Map();
		layoutSixels.set(lines, placements);
	}
	const placement: LayoutSixel = { kind: "sixel", line, span, rows: metadata.rows, cellHeight };
	placements.set(row, placement);
	return placement;
}

/** Keep side text, or show a marker even if the image is wrapped in styled padding. */
export function sixelFallbackLine(line: string): string {
	const text = stripImageSequences(line);
	return stripTerminalSequences(text).trim() ? text : "[Image]";
}

/** Keep side text, or show a marker even if the image is wrapped in styled padding. */
export function deferredSixelLine(image: LayoutSixel): string {
	if (image.placeholder === undefined) {
		const { line, span } = image;
		image.placeholder = sixelFallbackLine(line.slice(0, span.start) + line.slice(span.end));
	}
	return image.placeholder;
}

/** Crop any top-anchored image line (Kitty or Sixel) to a vertical slice of rows. */
export function cropImageLine(line: string, hiddenRows: number, visibleRows: number): string {
	if (line.includes(KITTY_PREFIX)) return cropKittyImageLine(line, hiddenRows, visibleRows);
	if (line.includes(SIXEL_PREFIX)) return cropSixelImageLine(line, hiddenRows, visibleRows);
	return line;
}

/** Return the number of rows covered by a top-anchored image placement (Kitty or Sixel). */
export function getImagePlacementRows(line: string): number | undefined {
	return getKittyImagePlacementRows(line) ?? getSixelImageMetadata(line)?.rows;
}

function getRegisteredKittyImageMetadataFromControls(controls: string): RegisteredKittyImageMetadata | undefined {
	const imageId = /(?:^|,)i=(\d+)(?:,|$)/.exec(controls)?.[1];
	return imageId === undefined ? undefined : kittyImageMetadata.get(Number.parseInt(imageId, 10));
}

function getRegisteredKittyImageMetadata(line: string): RegisteredKittyImageMetadata | undefined {
	const controls = /\x1b_G([^;]*);/.exec(line)?.[1];
	return controls === undefined ? undefined : getRegisteredKittyImageMetadataFromControls(controls);
}

function getExplicitKittyImageRows(controls: string): number | undefined {
	const value = /(?:^|,)r=(\d+)(?:,|$)/.exec(controls)?.[1];
	if (value === undefined) return undefined;
	const rows = Number.parseInt(value, 10);
	return rows > 0 ? rows : undefined;
}

function getKittyImageRowsFromControls(controls: string, fallbackRows: number): number {
	return getExplicitKittyImageRows(controls) ?? fallbackRows;
}

export function getKittyImageMetadata(line: string): KittyImageMetadata | undefined {
	const metadata = getRegisteredKittyImageMetadata(line);
	if (!metadata) return undefined;
	return {
		imageId: metadata.imageId,
		columns: metadata.columns,
		rows: metadata.rows,
		widthPx: metadata.widthPx,
		heightPx: metadata.heightPx,
	};
}

const KITTY_PLACEMENT_CONTROL_KEYS = new Set([
	"i",
	"p",
	"x",
	"y",
	"w",
	"h",
	"X",
	"Y",
	"c",
	"r",
	"C",
	"U",
	"z",
	"P",
	"Q",
	"H",
	"V",
]);

/** Read the number of rows covered by an image placement without scanning its payload. */
export function getKittyImagePlacementRows(line: string): number | undefined {
	const controls = /\x1b_G([^;]*);/.exec(line)?.[1];
	if (controls === undefined) return undefined;
	const explicitRows = getExplicitKittyImageRows(controls);
	if (explicitRows !== undefined) return explicitRows;
	return getRegisteredKittyImageMetadataFromControls(controls)?.rows;
}

/** Build a placement-only command for an image line emitted by {@link renderImage}. */
export function getKittyImagePlacement(line: string): KittyImagePlacement | undefined {
	const match = /\x1b_G([^;]*);/.exec(line);
	if (!match) return undefined;
	const metadata = getRegisteredKittyImageMetadataFromControls(match[1]);
	if (!metadata) return undefined;

	let commandStart = match.index;
	let commandControls = match[1];
	let transmissionEnd: number;
	while (true) {
		const terminator = line.indexOf("\x1b\\", commandStart + KITTY_PREFIX.length);
		if (terminator === -1) return undefined;
		transmissionEnd = terminator + 2;
		if (!/(?:^|,)m=1(?:,|$)/.test(commandControls)) break;
		commandStart = transmissionEnd;
		if (!line.startsWith(KITTY_PREFIX, commandStart)) return undefined;
		const controlsEnd = line.indexOf(";", commandStart + KITTY_PREFIX.length);
		if (controlsEnd === -1) return undefined;
		commandControls = line.slice(commandStart + KITTY_PREFIX.length, controlsEnd);
	}

	const controls = match[1]
		.split(",")
		.filter((control) => KITTY_PLACEMENT_CONTROL_KEYS.has(control.split("=", 1)[0] ?? ""));
	const sequence = `\x1b_Ga=p,q=2,${controls.join(",")}\x1b\\`;
	return {
		imageId: metadata.imageId,
		transmissionGeneration: metadata.transmissionGeneration,
		transmissionBytes: transmissionEnd - match.index,
		estimatedDecodedBytes: metadata.widthPx * metadata.heightPx * 4,
		rows: getKittyImageRowsFromControls(match[1], metadata.rows),
		sequence,
		replacementLine: `${line.slice(0, match.index)}${sequence}${line.slice(transmissionEnd)}`,
	};
}

export function cropKittyImageLine(line: string, hiddenRows: number, visibleRows: number): string {
	const metadata = getKittyImageMetadata(line);
	const match = /\x1b_G([^;]*);/.exec(line);
	if (!metadata || !match || hiddenRows < 0 || hiddenRows >= metadata.rows || visibleRows <= 0) return line;
	const croppedRows = Math.min(visibleRows, metadata.rows - hiddenRows);
	if (hiddenRows === 0 && croppedRows === metadata.rows) return line;
	const sourceY = Math.floor((metadata.heightPx * hiddenRows) / metadata.rows);
	const sourceEnd = Math.ceil((metadata.heightPx * (hiddenRows + croppedRows)) / metadata.rows);
	const sourceHeight = Math.max(1, Math.min(metadata.heightPx, sourceEnd) - sourceY);
	const controls = match[1].split(",").filter((control) => !/^[yhr]=/.test(control));
	controls.push(`y=${sourceY}`, `h=${sourceHeight}`, `r=${croppedRows}`);
	return `${line.slice(0, match.index)}\x1b_G${controls.join(",")};${line.slice(match.index + match[0].length)}`;
}

function chooseLessDistortedCellCount(upperCount: number, idealCount: number): number {
	if (upperCount <= 1) return upperCount;

	const lowerCount = upperCount - 1;
	const upperDistortion = Math.max(upperCount / idealCount, idealCount / upperCount);
	const lowerDistortion = Math.max(lowerCount / idealCount, idealCount / lowerCount);
	return lowerDistortion < upperDistortion ? lowerCount : upperCount;
}

export function calculateImageCellSize(
	imageDimensions: ImageDimensions,
	maxWidthCells: number,
	maxHeightCells?: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
	optimizeAspectRatio = false,
): ImageCellSize {
	const maxWidth = Math.max(1, Math.floor(maxWidthCells));
	const maxHeight = maxHeightCells === undefined ? undefined : Math.max(1, Math.floor(maxHeightCells));
	const imageWidth = Math.max(1, imageDimensions.widthPx);
	const imageHeight = Math.max(1, imageDimensions.heightPx);

	const widthScale = (maxWidth * cellDimensions.widthPx) / imageWidth;
	const heightScale = maxHeight === undefined ? widthScale : (maxHeight * cellDimensions.heightPx) / imageHeight;
	const scale = Math.min(widthScale, heightScale);

	const scaledWidthPx = imageWidth * scale;
	const scaledHeightPx = imageHeight * scale;
	let columns = Math.max(1, Math.min(maxWidth, Math.ceil(scaledWidthPx / cellDimensions.widthPx)));
	const heightRows = scaledHeightPx / cellDimensions.heightPx;
	let rows = Math.max(1, Math.ceil(heightRows));
	if (maxHeight !== undefined) {
		rows = Math.min(maxHeight, rows);
	}

	if (!optimizeAspectRatio) {
		return { columns, rows };
	}

	if (widthScale <= heightScale) {
		const idealRows = (columns * cellDimensions.widthPx * imageHeight) / (imageWidth * cellDimensions.heightPx);
		rows = chooseLessDistortedCellCount(rows, idealRows);
	} else {
		const idealColumns = (rows * cellDimensions.heightPx * imageWidth) / (imageHeight * cellDimensions.widthPx);
		columns = chooseLessDistortedCellCount(columns, idealColumns);
	}

	return { columns, rows };
}

export function calculateImageRows(
	imageDimensions: ImageDimensions,
	targetWidthCells: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
): number {
	return calculateImageCellSize(imageDimensions, targetWidthCells, undefined, cellDimensions).rows;
}

function sliceBase64Prefix(base64Data: string, maxDecodedBytes: number): { buffer: Buffer; complete: boolean } {
	const neededChars = Math.ceil(maxDecodedBytes / 3) * 4;
	let nonWhitespaceChars = 0;
	let end = 0;
	while (end < base64Data.length && nonWhitespaceChars < neededChars) {
		if (base64Data.charCodeAt(end) > 0x20) {
			nonWhitespaceChars++;
		}
		end++;
	}
	return {
		buffer: Buffer.from(end === base64Data.length ? base64Data : base64Data.slice(0, end), "base64"),
		complete: end === base64Data.length,
	};
}

export function getPngDimensions(base64Data: string): ImageDimensions | null {
	try {
		const { buffer } = sliceBase64Prefix(base64Data, 24);

		if (buffer.length < 24) {
			return null;
		}

		if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
			return null;
		}

		const width = buffer.readUInt32BE(16);
		const height = buffer.readUInt32BE(20);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

function parseJpegDimensions(
	length: number,
	read: (offset: number, length: number) => Buffer,
	complete: boolean,
): { kind: "done"; dimensions: ImageDimensions | null } | { kind: "truncated" } {
	if (length < 2) {
		return complete ? { kind: "done", dimensions: null } : { kind: "truncated" };
	}

	if (read(0, 2).readUInt16BE() !== 0xffd8) {
		return { kind: "done", dimensions: null };
	}

	let exifOrientation: number | undefined;
	let offset = 2;
	while (offset + 2 <= length) {
		const markerBytes = read(offset, 2);
		const marker = markerBytes[1];
		// A marker is prefixed with one or more FF bytes.
		if (markerBytes[0] !== 0xff || marker === 0xff) {
			offset++;
			continue;
		}

		if (marker === 0xd9) return { kind: "done", dimensions: null };
		if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
			offset += 2;
			continue;
		}

		if (marker >= 0xc0 && marker <= 0xc2) {
			if (offset + 9 > length) break;
			const frameHeader = read(offset + 5, 4);
			const height = frameHeader.readUInt16BE(0);
			const width = frameHeader.readUInt16BE(2);
			const rotated = exifOrientation !== undefined && exifOrientation >= 5 && exifOrientation <= 8;
			return {
				kind: "done",
				dimensions: rotated ? { widthPx: height, heightPx: width } : { widthPx: width, heightPx: height },
			};
		}

		if (offset + 4 > length) break;
		const segmentLength = read(offset + 2, 2).readUInt16BE();
		if (segmentLength < 2) {
			return { kind: "done", dimensions: null };
		}
		const segmentEnd = offset + 2 + segmentLength;
		if (marker === 0xe1) {
			if (segmentEnd > length) {
				if (!complete) return { kind: "truncated" };
			} else if (exifOrientation === undefined) {
				const exif = read(offset + 4, segmentLength - 2);
				exifOrientation = parseExifOrientation(exif, 0, exif.length);
			}
		}
		offset = segmentEnd;
	}

	return complete ? { kind: "done", dimensions: null } : { kind: "truncated" };
}

export function getJpegDimensions(base64Data: string): ImageDimensions | null {
	try {
		// Most JPEG SOF0-SOF2 headers precede image scan data within the first 48 KiB.
		const prefix = sliceBase64Prefix(base64Data, 48 * 1024);
		const parsed = parseJpegDimensions(
			prefix.buffer.length,
			(offset, length) => prefix.buffer.subarray(offset, offset + length),
			prefix.complete,
		);
		if (parsed.kind === "done") {
			return parsed.dimensions;
		}
		const bytes = Buffer.from(base64Data, "base64");
		const full = parseJpegDimensions(bytes.length, (offset, length) => bytes.subarray(offset, offset + length), true);
		return full.kind === "done" ? full.dimensions : null;
	} catch {
		return null;
	}
}

export function getGifDimensions(base64Data: string): ImageDimensions | null {
	try {
		const { buffer } = sliceBase64Prefix(base64Data, 10);

		if (buffer.length < 10) {
			return null;
		}

		const sig = buffer.slice(0, 6).toString("ascii");
		if (sig !== "GIF87a" && sig !== "GIF89a") {
			return null;
		}

		const width = buffer.readUInt16LE(6);
		const height = buffer.readUInt16LE(8);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

function parseWebpDimensions(buffer: Buffer, readOrientation: () => number | undefined): ImageDimensions | null {
	if (buffer.length < 30) {
		return null;
	}

	const riff = buffer.slice(0, 4).toString("ascii");
	const webp = buffer.slice(8, 12).toString("ascii");
	if (riff !== "RIFF" || webp !== "WEBP") {
		return null;
	}

	const chunk = buffer.slice(12, 16).toString("ascii");
	if (chunk === "VP8 ") {
		if (buffer.length < 30) return null;
		const width = buffer.readUInt16LE(26) & 0x3fff;
		const height = buffer.readUInt16LE(28) & 0x3fff;
		return { widthPx: width, heightPx: height };
	} else if (chunk === "VP8L") {
		if (buffer.length < 25) return null;
		const bits = buffer.readUInt32LE(21);
		const width = (bits & 0x3fff) + 1;
		const height = ((bits >> 14) & 0x3fff) + 1;
		return { widthPx: width, heightPx: height };
	} else if (chunk === "VP8X") {
		if (buffer.length < 30) return null;
		const width = (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)) + 1;
		const height = (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) + 1;
		// VP8X flags byte bit 3 (0x08) indicates an EXIF metadata chunk (RFC 9649 §2.7).
		if ((buffer[20]! & 0x08) !== 0) {
			const orientation = readOrientation();
			if (orientation !== undefined && orientation >= 5 && orientation <= 8) {
				return { widthPx: height, heightPx: width };
			}
		}
		return { widthPx: width, heightPx: height };
	}

	return null;
}

export function getWebpDimensions(base64Data: string): ImageDimensions | null {
	try {
		const { buffer } = sliceBase64Prefix(base64Data, 30);
		return parseWebpDimensions(buffer, () => parseWebpExifOrientation(Buffer.from(base64Data, "base64")));
	} catch {
		return null;
	}
}

export function getImageDimensions(base64Data: string, mimeType: string): ImageDimensions | null {
	if (mimeType === "image/png") {
		return getPngDimensions(base64Data);
	}
	if (mimeType === "image/jpeg") {
		return getJpegDimensions(base64Data);
	}
	if (mimeType === "image/gif") {
		return getGifDimensions(base64Data);
	}
	if (mimeType === "image/webp") {
		return getWebpDimensions(base64Data);
	}
	return null;
}

/** Inspect a seekable image without loading its pixel data. The reader returns the requested bytes. */
export function readImageDimensions(
	mimeType: string,
	size: number,
	read: (offset: number, length: number) => Buffer,
): ImageDimensions | null {
	switch (mimeType) {
		case "image/png":
			return getPngDimensions(read(0, Math.min(size, 24)).toString("base64"));
		case "image/gif":
			return getGifDimensions(read(0, Math.min(size, 10)).toString("base64"));
		case "image/webp":
			return parseWebpDimensions(read(0, Math.min(size, 30)), () => readWebpExifOrientation(size, read));
		case "image/jpeg": {
			let rangeStart = 0;
			let range: Buffer = Buffer.alloc(0);
			const parsed = parseJpegDimensions(
				size,
				(offset, length) => {
					if (length > 512) return read(offset, length);
					if (offset < rangeStart || offset + length > rangeStart + range.length) {
						rangeStart = offset;
						range = read(offset, Math.min(size - offset, 512));
					}
					const start = offset - rangeStart;
					return range.subarray(start, start + length);
				},
				true,
			);
			return parsed.kind === "done" ? parsed.dimensions : null;
		}
		default:
			return null;
	}
}

export function renderImage(
	base64Data: string,
	imageDimensions: ImageDimensions,
	options: ImageRenderOptions = {},
): { sequence: string; columns: number; rows: number; imageId?: number } | null {
	const caps = getCapabilities();

	if (!caps.images) {
		return null;
	}

	const maxWidth = options.maxWidthCells ?? 80;
	const cellDims = getCellDimensions();
	// Reduce Kitty's cell-aligned distortion without shrinking iTerm2 reservations.
	const size = calculateImageCellSize(
		imageDimensions,
		maxWidth,
		options.maxHeightCells,
		cellDims,
		caps.images === "kitty" || caps.images === "sixel",
	);

	if (caps.images === "kitty") {
		return renderKittyImage(base64Data, imageDimensions, size, options);
	}

	if (caps.images === "iterm2") {
		const sequence = encodeITerm2(base64Data, {
			width: size.columns,
			height: "auto",
			preserveAspectRatio: options.preserveAspectRatio ?? true,
		});
		return { sequence, columns: size.columns, rows: size.rows };
	}

	if (caps.images === "sixel" && sixelEncoding.sync) {
		return renderSixelImage(base64Data, options.mimeType ?? "image/png", imageDimensions, size, sixelEncoding.sync);
	}

	return null;
}

/** Encode a Kitty image with placement metadata for the selected cell grid. */
export function renderKittyImage(
	base64Data: string,
	imageDimensions: ImageDimensions,
	size: ImageCellSize,
	{ imageId, moveCursor }: Pick<ImageRenderOptions, "imageId" | "moveCursor">,
): { sequence: string; columns: number; rows: number; imageId?: number } {
	const { columns, rows } = size;
	if (imageId !== undefined) {
		registerKittyImageMetadata({ ...imageDimensions, columns, rows, imageId });
	}
	const sequence = encodeKitty(base64Data, { columns, rows, imageId, moveCursor });
	return { sequence, columns, rows, imageId };
}

export function renderSixelImage(
	base64Data: string,
	mimeType: string,
	imageDimensions: ImageDimensions,
	size: ImageCellSize,
	encoder: SixelImageEncoder,
): { sequence: string; columns: number; rows: number } | null {
	const cellDims = getCellDimensions();
	const boxWidthPx = size.columns * cellDims.widthPx;
	const boxHeightPx = size.rows * cellDims.heightPx;
	const srcW = Math.max(1, imageDimensions.widthPx);
	const srcH = Math.max(1, imageDimensions.heightPx);
	const scale = Math.min(boxWidthPx / srcW, boxHeightPx / srcH);
	const targetWidthPx = Math.max(1, Math.min(boxWidthPx, Math.round(srcW * scale)));
	const targetHeightPx = Math.max(1, Math.min(boxHeightPx, Math.round(srcH * scale)));
	const rawSequence = encoder({
		base64Data,
		mimeType,
		widthPx: targetWidthPx,
		heightPx: targetHeightPx,
	});
	if (!rawSequence) return null;
	const sequence = ensureSixelRasterAttributes(rawSequence, targetWidthPx, targetHeightPx);
	maxSixelImageRows = Math.max(maxSixelImageRows, size.rows);
	return { sequence, columns: size.columns, rows: size.rows };
}

/** Longest URL that {@link hyperlink} wraps in an OSC 8 sequence. Real links are far shorter. */
const MAX_HYPERLINK_URL_LENGTH = 8192;

/**
 * Wrap text in an OSC 8 hyperlink sequence.
 * The text is rendered as a clickable hyperlink in terminals that support OSC 8
 * (Ghostty, Kitty, WezTerm, iTerm2, VSCode, and others).
 * In terminals that do not support OSC 8, the escape sequences are ignored
 * and only the plain text is displayed.
 *
 * URLs longer than {@link MAX_HYPERLINK_URL_LENGTH} are not linked: wrapping re-opens the link on
 * every line with the full URL, so a multi-megabyte URL would grow memory quadratically.
 *
 * @param text - The visible text to display
 * @param url - The URL to link to
 */
export function hyperlink(text: string, url: string): string {
	if (url.length > MAX_HYPERLINK_URL_LENGTH) {
		return text;
	}
	return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

/** Shorten home-prefixed absolute paths to ~/... for compact display. */
function shortenImagePath(filename: string): string {
	const home = homedir();
	if (home && (filename === home || filename.startsWith(`${home}/`) || filename.startsWith(`${home}\\`))) {
		return `~${filename.slice(home.length)}`;
	}
	return filename;
}

/**
 * Text fallback when the terminal cannot render inline images.
 * Absolute paths are shown shortened (~/...) and, when OSC 8 hyperlinks are
 * available, linked to file:// so the full path remains openable.
 */
export function imageFallback(mimeType: string, dimensions?: ImageDimensions, filename?: string): string {
	const parts: string[] = [];
	if (filename) {
		const display = shortenImagePath(filename);
		if (getCapabilities().hyperlinks && isAbsolute(filename)) {
			parts.push(hyperlink(display, pathToFileURL(filename).href));
		} else {
			parts.push(display);
		}
	}
	parts.push(`[${mimeType}]`);
	if (dimensions) parts.push(`${dimensions.widthPx}x${dimensions.heightPx}`);
	return `[Image: ${parts.join(" ")}]`;
}
