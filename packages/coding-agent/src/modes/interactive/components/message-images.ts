import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
	Container,
	getCapabilities,
	Image,
	type ImageDimensions,
	type ImageProtocol,
	Spacer,
	type ViewportActivationOptions,
} from "@earendil-works/pi-tui";
import { journalImagePreviews } from "../../../core/journal-image-preview.ts";
import { findExisting, localEntry, readCandidates } from "../../../core/tools/path-utils.ts";
import { ensureImageEncoders } from "../../../utils/image-convert.ts";
import { detectSupportedImageMimeTypeFromFile } from "../../../utils/mime.ts";

const SUPPORTED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const REMOTE_SCHEME_RE = /^(?:https?|ftp|data|mailto):/i;

export interface LoadedLocalImage {
	data: string;
	mimeType: string;
	filename: string;
}

export interface MessageImageDisplayOptions {
	cwd?: string;
	showImages?: boolean;
	imageWidthCells?: number;
	onImageLoaded?: () => void;
	/** When true, local file loading is deferred until `activateInViewport({ visible: true })`. */
	deferFileLoad?: boolean | (() => boolean);
}

function hasSupportedImageExtension(candidate: string): boolean {
	const ext = extname(candidate).toLowerCase();
	return SUPPORTED_IMAGE_EXTENSIONS.has(ext);
}

function normalizeCandidatePath(raw: string): string | null {
	let candidate = raw.trim();
	if (/[\n\r]/.test(candidate)) {
		return null;
	}
	if (candidate.startsWith("<") && candidate.endsWith(">")) {
		candidate = candidate.slice(1, -1).trim();
	}
	if (candidate === "" || REMOTE_SCHEME_RE.test(candidate)) {
		return null;
	}
	if (/^file:\/\//i.test(candidate)) {
		try {
			candidate = fileURLToPath(candidate);
		} catch {
			return null;
		}
	}
	// Strip query/fragment suffixes (e.g. Markdown links like `shot.png?v=1`)
	const cleanForExt = candidate.replace(/[?#].*$/, "");
	if (!hasSupportedImageExtension(cleanForExt)) {
		return null;
	}
	return cleanForExt;
}

// Single-pass tokenizer in priority order:
// 1. Fenced code blocks (skipped)
// 2. Markdown image syntax ![alt](<path>) or ![alt](path "title")
// 3. Inline code spans `path`
// 4. Remote URLs http(s)/ftp/data (skipped so host/path segments are not matched as local files)
// 5. file:// URLs
// 6. Quoted paths "..." or '...' at a token boundary
// 7. Bare, backslash-escaped, or unquoted rooted spaced local paths (with optional leading @)
const IMAGE_TOKEN_RE =
	/(```[\s\S]*?```|~~~[\s\S]*?~~~)|!\[[^\]]*\]\((?:<([^>\n]+)>|((?:[^\s()]|\([^\s()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'))?\)|`([^`\n]+)`|\b(?:https?|ftp):\/\/[^\s"'<>()[\]]+|\bdata:[^\s"'<>()[\]]+|(file:\/\/[^\s"'<>()[\]]+)|(?<=^|[\s([{:;,=])"((?:\\.|[^"\n])+?\.(?:png|jpe?g|gif|webp|bmp)(?:[?#][^\s"]*)?)"|(?<=^|[\s([{:;,=])'((?:\\.|(?!'(?![\p{L}\p{N}]))[^\n])+?\.(?:png|jpe?g|gif|webp|bmp)(?:[?#][^\s']*)?)'(?![\p{L}\p{N}])|(?<=^|[\s([{:;,=])(@?(?:~\/|\.\.?\/|\/)(?:(?:\\ |\([^()/"\n]+\)|[^\s"<>()[\]`,;:])+(?<!\.(?:png|jpe?g|gif|webp|bmp))(?:\s+(?!@?(?:~\/|\.\.?\/|\/))))*(?:\\ |\([^()/"\n]+\)|[^\s"<>()[\]`,;:])+?\.(?:png|jpe?g|gif|webp|bmp))(?=$|[\s)\]}.,;:!?'>])|(?<=^|[\s([{:;,=])(@?(?:\\ |[^\s"<>()[\]`,;:=])(?:\\ |\([^\s()/"\n]+\)|[^\s"<>()[\]`,;:=])*?\.(?:png|jpe?g|gif|webp|bmp))(?=$|[\s)\]}.,;:!?'>])/giu;

const ROOTED_PREFIX_RE = /^@?(?:~\/|\.\.?\/|\/)/;
const EMBEDDED_ROOTED_IMAGE_PATH_RE =
	/(?<=[\s([{:;,=])(@?(?:~\/|\.\.?\/|\/)(?:(?:\\ |\([^()/"\n]+\)|[^\s"<>()[\]`,;:])+(?<!\.(?:png|jpe?g|gif|webp|bmp))(?:\s+(?!@?(?:~\/|\.\.?\/|\/))))*(?:\\ |\([^()/"\n]+\)|[^\s"<>()[\]`,;:])+?\.(?:png|jpe?g|gif|webp|bmp))(?=$|[\s)\]}.,;:!?'>])/gi;

function addQuotedPaths(quoted: string, add: (path: string) => void): void {
	if (ROOTED_PREFIX_RE.test(quoted)) {
		add(quoted);
		return;
	}
	// For non-rooted quoted text (e.g. "check /tmp/shot.png"), prefer any embedded rooted paths
	// instead of extracting bare relative suffixes from spaced filenames.
	EMBEDDED_ROOTED_IMAGE_PATH_RE.lastIndex = 0;
	let foundEmbedded = false;
	let inner = EMBEDDED_ROOTED_IMAGE_PATH_RE.exec(quoted);
	while (inner !== null) {
		foundEmbedded = true;
		add(inner[1].replace(/\\ /g, " "));
		inner = EMBEDDED_ROOTED_IMAGE_PATH_RE.exec(quoted);
	}
	if (!foundEmbedded) {
		add(quoted);
	}
}

function addImageToken(match: RegExpExecArray, add: (path: string) => void): void {
	// Unmatched capture groups are undefined, including every path group for remote URLs and fenced code.
	const direct = match.at(2) ?? match.at(3) ?? match.at(4) ?? match.at(5);
	if (direct !== undefined) {
		add(direct);
		return;
	}
	const quoted = match.at(6) ?? match.at(7);
	if (quoted !== undefined) {
		addQuotedPaths(quoted.replace(/\\ /g, " "), add);
		return;
	}
	const bare = match.at(8) ?? match.at(9);
	if (bare !== undefined) {
		add(bare.replace(/\\ /g, " "));
	}
}

/**
 * Extract deduplicated local image file paths referenced in user or assistant message text.
 * Ignores fenced code blocks and remote URLs (`http://`, `https://`, `data:`).
 */
export function extractLocalImagePaths(text: string): string[] {
	const seen = new Set<string>();
	const add = (raw: string) => {
		const path = normalizeCandidatePath(raw);
		if (path !== null) {
			seen.add(path);
		}
	};
	IMAGE_TOKEN_RE.lastIndex = 0;
	let match = IMAGE_TOKEN_RE.exec(text);
	while (match !== null) {
		addImageToken(match, add);
		match = IMAGE_TOKEN_RE.exec(text);
	}
	return [...seen];
}

function pathCandidates(rawPath: string): string[] {
	const candidates = [rawPath];
	if (rawPath.includes("%")) {
		try {
			const decoded = decodeURIComponent(rawPath);
			if (decoded !== rawPath) {
				candidates.push(decoded);
			}
		} catch {
			// Ignore malformed percent sequences and try literal path only.
		}
	}
	return candidates;
}

/**
 * Resolve and load a local image path for inline TUI display after verifying its file magic bytes.
 * Returns `null` for missing, unreadable, empty, or non-image files.
 */
export async function loadLocalImage(rawPath: string, cwd: string): Promise<LoadedLocalImage | null> {
	for (const candidate of pathCandidates(rawPath)) {
		try {
			const lookup = await findExisting(readCandidates(candidate, cwd), localEntry);
			if (lookup.kind === "failed" || lookup.kind === "missing") {
				continue;
			}
			const resolved = lookup.candidate.absolutePath;
			const fileStat = await stat(resolved);
			if (!fileStat.isFile() || fileStat.size <= 0) {
				continue;
			}

			const mimeType = await detectSupportedImageMimeTypeFromFile(resolved);
			if (mimeType === null || mimeType === "") {
				continue;
			}

			const bytes = await readFile(resolved);
			return {
				data: bytes.toString("base64"),
				mimeType,
				filename: resolved,
			};
		} catch {
			// Try next candidate
		}
	}
	return null;
}

interface ImageSource {
	data: string;
	key: string;
	dimensions?: ImageDimensions;
	mimeType: string;
	widthCells: number;
	filename?: string;
}

function imageSourceKey(item: ImageSource): string {
	return `${item.key}\0${item.mimeType}\0${item.widthCells}\0${item.filename ?? ""}`;
}

/**
 * Renders attached and local-path images inline inside user and assistant message components.
 */
export class MessageImagesContainer extends Container {
	private readonly cwd?: string;
	private showImages: boolean;
	private imageWidthCells: number;
	private readonly onImageLoaded?: () => void;
	private readonly fallbackColor: (text: string) => string;
	private readonly deferFileLoad: boolean | (() => boolean);

	private lastText = "";
	private lastAttached: readonly ImageContent[] = [];
	private lastAllowFileLoad = false;
	private lastImageProtocol?: ImageProtocol;
	private lastExtractSource?: { text: string; hasAttached: boolean };
	private cachedCandidatePaths: string[] = [];
	private lastLoadedPathsKey?: string;
	private loadedFileImages: LoadedLocalImage[] = [];
	private imageSources: ImageSource[] = [];
	private imageComponents: Image[] = [];
	private loadGeneration = 0;
	/** Set once the viewport walk has activated this container. */
	private activatedInViewport = false;
	/** Stored candidate paths for deferred file loading. */
	private pendingFileLoad?: string[];
	private activeLoadPromise?: Promise<void>;

	constructor(fallbackColor: (text: string) => string, options: MessageImageDisplayOptions = {}) {
		super();
		this.fallbackColor = fallbackColor;
		this.cwd = options.cwd;
		this.showImages = options.showImages ?? false;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.onImageLoaded = options.onImageLoaded;
		this.deferFileLoad = options.deferFileLoad ?? false;
	}

	/** Called by the viewport activation walk. Only visible:true triggers deferred file loading. */
	activateInViewport(options: ViewportActivationOptions): Promise<void> | undefined {
		// Only load local files when actually visible — never from the preload buffer,
		// because loading inserts rows and would shift scroll position.
		if (!options.visible) {
			return undefined;
		}
		if (this.activatedInViewport) {
			return this.activeLoadPromise;
		}
		return this.flushPendingFileLoad();
	}

	/** Load pending local files and wait for the current load to finish. */
	flushPendingFileLoad(): Promise<void> | undefined {
		this.activatePendingLoad();
		return this.activeLoadPromise;
	}
	private activatePendingLoad(): void {
		this.activatedInViewport = true;
		const pending = this.pendingFileLoad;
		if (pending) {
			this.pendingFileLoad = undefined;
			this.startFileLoad(pending);
		}
	}

	private shouldDeferFileLoad(): boolean {
		return typeof this.deferFileLoad === "function" ? this.deferFileLoad() : this.deferFileLoad;
	}

	hasImages(): boolean {
		return this.children.length > 0;
	}

	setShowImages(show: boolean): void {
		if (this.showImages === show) {
			return;
		}
		this.showImages = show;
		if (!show) {
			this.resetFileLoads();
			this.clearImages();
			this.invalidate();
			return;
		}
		this.sync(this.lastText, this.lastAttached, this.lastAllowFileLoad);
	}

	setImageWidthCells(widthCells: number): void {
		if (this.imageWidthCells === widthCells) {
			return;
		}
		this.imageWidthCells = widthCells;
		this.rebuildChildren();
	}

	private syncImageProtocol(): void {
		const protocol = getCapabilities().images;
		if (this.lastImageProtocol === undefined || this.lastImageProtocol === protocol) {
			return;
		}
		const previous = this.lastImageProtocol;
		this.lastImageProtocol = protocol;
		if ((previous === null) !== (protocol === null)) {
			this.sync(this.lastText, this.lastAttached, this.lastAllowFileLoad);
		} else if (this.imageComponents.length > 0) {
			ensureImageEncoders(() => {
				this.invalidate();
				this.onImageLoaded?.();
			});
		}
	}

	override invalidate(): void {
		this.syncImageProtocol();
		super.invalidate();
	}

	override render(width: number): readonly string[] {
		this.syncImageProtocol();
		return super.render(width);
	}

	private resetFileLoads(): void {
		this.loadGeneration += 1;
		this.pendingFileLoad = undefined;
		this.activeLoadPromise = undefined;
		this.lastLoadedPathsKey = undefined;
		this.loadedFileImages = [];
	}

	sync(text: string, attachedImages: readonly ImageContent[], allowFileLoad: boolean): void {
		this.lastText = text;
		this.lastAttached = attachedImages;
		this.lastAllowFileLoad = allowFileLoad;
		this.lastImageProtocol = getCapabilities().images;

		if (!this.showImages) {
			this.resetFileLoads();
			this.clearImages();
			return;
		}

		const hasImageProtocol = getCapabilities().images !== null;
		if (!hasImageProtocol) {
			this.resetFileLoads();
			// Keep plain text messages clean when the terminal has no inline image protocol;
			// still show fallbacks for attached image blocks when there is no text.
			if (attachedImages.length > 0 && text.trim() === "") {
				this.rebuildChildren();
			} else {
				this.clearImages();
			}
			return;
		}

		this.rebuildChildren();

		if (allowFileLoad && this.cwd !== undefined && this.cwd !== "") {
			this.syncFiles(this.cwd, this.extractPaths(text, attachedImages.length > 0));
		}
	}

	private extractPaths(text: string, hasAttached: boolean): string[] {
		let candidatePaths = this.cachedCandidatePaths;
		if (
			!this.lastExtractSource ||
			this.lastExtractSource.text !== text ||
			this.lastExtractSource.hasAttached !== hasAttached
		) {
			// `@file` image attachments emit `<file name="/abs/path">...</file>` alongside an ImageContent block
			// that may have been resized. Skip those attachment tags when attached images are already present
			// so resized `@file` images do not reload from disk and render twice.
			const extractableText = hasAttached ? text.replace(/<file\s+name="[^"]*">[\s\S]*?<\/file>/g, " ") : text;
			candidatePaths = extractLocalImagePaths(extractableText);
			this.lastExtractSource = { text, hasAttached };
			this.cachedCandidatePaths = candidatePaths;
		}
		return candidatePaths;
	}

	private syncFiles(cwd: string, candidatePaths: string[]): void {
		const pathsKey = `${cwd}\0${candidatePaths.join("\0")}`;
		if (pathsKey === this.lastLoadedPathsKey) {
			if (!this.shouldDeferFileLoad() && this.pendingFileLoad) {
				this.activatePendingLoad();
			}
			return;
		}
		this.lastLoadedPathsKey = pathsKey;

		if (candidatePaths.length === 0) {
			this.pendingFileLoad = undefined;
			if (this.loadedFileImages.length > 0) {
				this.loadedFileImages = [];
				this.rebuildChildren();
			}
			return;
		}

		// When deferring file loads, store the candidate paths and wait for activation.
		if (this.shouldDeferFileLoad() && !this.activatedInViewport) {
			this.pendingFileLoad = candidatePaths;
			return;
		}

		this.pendingFileLoad = undefined;
		this.startFileLoad(candidatePaths);
	}

	private startFileLoad(candidatePaths: string[]): void {
		const cwd = this.cwd;
		if (cwd === undefined || cwd === "") {
			return;
		}
		const generation = ++this.loadGeneration;
		const promise = this.loadFiles(candidatePaths, cwd, generation);
		this.activeLoadPromise = promise;
		const clear = (): void => {
			if (this.activeLoadPromise === promise) {
				this.activeLoadPromise = undefined;
			}
		};
		void promise.then(clear, clear);
	}

	private async loadFiles(candidatePaths: string[], cwd: string, generation: number): Promise<void> {
		const results = await Promise.all(candidatePaths.map((candidate) => loadLocalImage(candidate, cwd)));
		if (generation !== this.loadGeneration || !this.showImages || getCapabilities().images === null) {
			return;
		}
		const resolvedImages: LoadedLocalImage[] = [];
		const seenFilenames = new Set<string>();
		for (const loaded of results) {
			if (!loaded || seenFilenames.has(loaded.filename)) {
				continue;
			}
			seenFilenames.add(loaded.filename);
			resolvedImages.push(loaded);
		}
		this.loadedFileImages = resolvedImages;
		this.rebuildChildren();
		this.invalidate();
		this.onImageLoaded?.();
	}

	private clearImages(): void {
		if (this.children.length === 0 && this.imageComponents.length === 0) {
			return;
		}
		this.clear();
		this.imageSources = [];
		this.imageComponents = [];
	}

	private collectSources(): ImageSource[] {
		const seenData = new Set<string>();
		const nextSources: ImageSource[] = [];
		const add = (
			data: string,
			mimeType: string,
			filename?: string,
			preview?: ReturnType<typeof journalImagePreviews.get>,
		) => {
			const key = preview ? `blob:${preview.id}` : data;
			if (key === "" || mimeType === "" || seenData.has(key)) {
				return;
			}
			seenData.add(key);
			nextSources.push({
				data,
				key,
				dimensions: preview?.dimensions ?? undefined,
				mimeType,
				widthCells: this.imageWidthCells,
				filename,
			});
		};
		for (const img of this.lastAttached) {
			add(img.data, img.mimeType, undefined, journalImagePreviews.get(img));
		}
		for (const img of this.loadedFileImages) {
			add(img.data, img.mimeType, img.filename);
		}
		return nextSources;
	}
	private rebuildChildren(): void {
		if (!this.showImages) {
			this.clearImages();
			return;
		}

		const nextSources = this.collectSources();
		// Reuse existing Image instances when inputs are unchanged so Kitty image IDs and cached PNG/Sixel data stay stable.
		if (
			nextSources.length === this.imageSources.length &&
			this.children.length === nextSources.length * 2 &&
			nextSources.every((src, idx) => {
				const prev = this.imageSources[idx];
				return (
					prev.key === src.key &&
					prev.mimeType === src.mimeType &&
					prev.widthCells === src.widthCells &&
					prev.filename === src.filename
				);
			})
		) {
			return;
		}

		const reusableByKey = new Map<string, Image>();
		for (let i = 0; i < this.imageSources.length; i++) {
			const prev = this.imageSources[i];
			const comp = this.imageComponents[i];
			reusableByKey.set(imageSourceKey(prev), comp);
		}

		this.clear();
		const nextComponents: Image[] = [];
		for (const item of nextSources) {
			const key = imageSourceKey(item);
			const component =
				reusableByKey.get(key) ??
				new Image(
					item.data,
					item.mimeType,
					{ fallbackColor: this.fallbackColor },
					{ maxWidthCells: item.widthCells, filename: item.filename },
					item.dimensions,
				);
			this.addChild(new Spacer(1));
			this.addChild(component);
			nextComponents.push(component);
			if (item.data !== "") {
				ensureImageEncoders(() => {
					this.invalidate();
					this.onImageLoaded?.();
				});
			}
		}
		this.imageSources = nextSources;
		this.imageComponents = nextComponents;
	}
}
