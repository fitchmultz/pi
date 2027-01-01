// Bounded disk cache
export {
	BoundedDiskCache,
	type BoundedDiskCacheOptions,
	DEFAULT_DISK_CACHE_MAX_AGE_MS,
	DEFAULT_DISK_CACHE_MAX_BYTES,
	DEFAULT_DISK_CACHE_MAX_FILES,
	DEFAULT_DISK_CACHE_PRUNE_INTERVAL_MS,
	DEFAULT_DISK_CACHE_TEMP_MAX_AGE_MS,
	DEFAULT_DISK_CACHE_WRITES_PER_PRUNE,
} from "./bounded-disk-cache.ts";
// Core TUI interfaces and classes

export { Marked, type Token, type Tokens } from "marked";
// Autocomplete support
export {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	CombinedAutocompleteProvider,
	type SlashCommand,
} from "./autocomplete.ts";
// Colors and styling
export {
	backgroundAnsi,
	type Color,
	type ColorMixSpace,
	colorToHex,
	colorToOkhsl,
	colorToOklch,
	colorToRgb,
	foregroundAnsi,
	type IndexedColor,
	indexedColor,
	mixColors,
	type OkhslChannels,
	type OklchChannels,
	type OklchColorValue,
	okhslColor,
	oklchColor,
	parseColor,
	type RgbColorValue,
	rgbColor,
	styleText,
	styleTextWithAnsi,
	type TerminalColorMode,
	type TextAttributes,
	type TextStyle,
} from "./colors.ts";
// Components
export { Box } from "./components/box.ts";
export { CancellableLoader } from "./components/cancellable-loader.ts";
export { Editor, type EditorOptions, type EditorTheme } from "./components/editor.ts";
export { HStack } from "./components/h-stack.ts";
export {
	Image,
	type ImageOptions,
	type ImageTheme,
	type ImageTranscoder,
	setImageTranscoder,
} from "./components/image.ts";
export { Input } from "./components/input.ts";
export { Loader, type LoaderIndicatorOptions } from "./components/loader.ts";
export {
	type DefaultTextStyle,
	Markdown,
	type MarkdownInlineContext,
	type MarkdownOptions,
	type MarkdownRenderDecorator,
	type MarkdownStrongSpan,
	type MarkdownTextDecoration,
	type MarkdownTextSpan,
	type MarkdownTheme,
} from "./components/markdown.ts";
export { MouseRegion, type MouseRegionHandler } from "./components/mouse-region.ts";
export {
	ScrollView,
	type ScrollViewOptions,
	type ScrollViewScrollbar,
	type ScrollViewScrollToOptions,
} from "./components/scroll-view.ts";
export {
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	type SelectListTheme,
	type SelectListTruncatePrimaryContext,
} from "./components/select-list.ts";
export { type SettingItem, SettingsList, type SettingsListTheme } from "./components/settings-list.ts";
export { Spacer } from "./components/spacer.ts";
export { Text } from "./components/text.ts";
export { TruncatedText } from "./components/truncated-text.ts";
export {
	type StackChild,
	type StackEntry,
	type StackEntryOptions,
	type StackOptions,
	VStack,
} from "./components/v-stack.ts";
// Editor component interface (for custom editors)
export type { EditorComponent } from "./editor-component.ts";
export { getExifOrientation } from "./exif-orientation.ts";
// Fuzzy matching
export { type FuzzyMatch, fuzzyFilter, fuzzyMatch } from "./fuzzy.ts";
export {
	type AsyncImageTranscoder,
	type AsyncSixelImageEncoder,
	createImageContentKey,
	flushPendingImageEncodings,
	hasImageTranscoder,
	hasPendingImageEncodings,
	hasSixelEncoder,
	onAsyncImageReady,
	setAsyncImageTranscoder,
	setAsyncSixelEncoder,
} from "./image-encoding.ts";
export {
	activateVisibleScrollComponents,
	CHILD_LAYOUT,
	type ChildLayoutComponent,
	type ChildLayoutNode,
	hasChildLayout,
	isDeferredScrollLayout,
	isViewportActivatable,
	type ViewportActivatable,
	type ViewportActivationOptions,
	withDeferredScrollLayout,
	withoutDeferredScrollLayout,
} from "./image-visibility.ts";
// Keybindings
export {
	getKeybindings,
	getSelectPageIndex,
	type Keybinding,
	type KeybindingConflict,
	type KeybindingDefinition,
	type KeybindingDefinitions,
	type Keybindings,
	type KeybindingsConfig,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
} from "./keybindings.ts";
// Keyboard input handling
export {
	decodeKittyPrintable,
	decodePrintableKey,
	isKeyRelease,
	isKeyRepeat,
	isKittyProtocolActive,
	Key,
	type KeyEventType,
	type KeyId,
	matchesKey,
	parseKey,
	setKittyProtocolActive,
} from "./keys.ts";
// Kitty Unicode placeholders
export {
	deleteKittyUnicodeImage,
	encodeKittyUnicodeUpload,
	renderKittyUnicodePlaceholderLines,
} from "./kitty-unicode.ts";
// LaTeX rendering
export { type RenderLatexOptions, renderLatex } from "./latex.ts";
// Native platform integration
export { getNativeClipboard, type NativeClipboard } from "./native-platform.ts";
export { oklabToOkhslLightness } from "./oklab.ts";
// Program resume reporting (OSC 7577)
export {
	formatProgramResume,
	formatProgramResumeClear,
	type ProgramResumeCommand,
	type ProgramResumeSender,
	takeProgramResumeToken,
} from "./program-resume.ts";
// Program status reporting (OSC 7501)
export { formatProgramStatus, type ProgramStatus } from "./program-status.ts";
export { stripSelectionMetadata } from "./selection-markers.ts";
// Input buffering for batch splitting
export { StdinBuffer, type StdinBufferEventMap, type StdinBufferOptions } from "./stdin-buffer.ts";
// Terminal interface and implementations
export { isAppleTerminalSession, ProcessTerminal, type Terminal } from "./terminal.ts";
// Terminal colors
export {
	parseTerminalColorSchemeReport,
	type RgbColor,
	type TerminalColorScheme,
	type TerminalColors,
} from "./terminal-colors.ts";
// Terminal image support
export {
	allocateImageId,
	type CellDimensions,
	calculateImageRows,
	cropImageLine,
	cropSixelImageLine,
	deleteAllKittyImages,
	deleteKittyImage,
	detectCapabilities,
	encodeITerm2,
	encodeKitty,
	getCapabilities,
	getCellDimensions,
	getGifDimensions,
	getImageDimensions,
	getImagePlacementRows,
	getJpegDimensions,
	getMaxImageRows,
	getPngDimensions,
	getSixelImageMetadata,
	getTerminalColorMode,
	getWebpDimensions,
	hyperlink,
	type ImageDimensions,
	type ImageProtocol,
	type ImageRenderOptions,
	imageFallback,
	isAutoDetectedCapabilities,
	isImageLine,
	isSixelImageLine,
	isTmuxDisplayClient,
	isTmuxEnvironment,
	onCapabilitiesChange,
	parseTmuxProbeOutput,
	probeTmuxCapabilitiesAsync,
	type RefreshCapabilitiesOptions,
	type RefreshCapabilitiesResult,
	refreshCapabilities,
	renderImage,
	resetCapabilitiesCache,
	type SixelEncodeRequest,
	type SixelImageEncoder,
	type SixelImageMetadata,
	setCapabilities,
	setCapabilityOverrides,
	setCellDimensions,
	setSixelEncoder,
	stripImageSequences,
	type TerminalCapabilities,
	type TmuxCapabilities,
	type TmuxCapabilityProbe,
	type TmuxClientCapabilities,
} from "./terminal-image.ts";
export {
	type BoundedRender,
	type ChildLines,
	type Component,
	Container,
	CURSOR_MARKER,
	compositeTuiLine,
	type Focusable,
	isFocusable,
	isViewportTUI,
	type OverlayAnchor,
	type OverlayBounds,
	type OverlayHandle,
	type OverlayMargin,
	type OverlayOptions,
	type OverlayUnfocusOptions,
	RENDERED_CHILD_LINES,
	renderFakeCursor,
	type SizeValue,
	type TUI,
	type TuiInputListener,
	type TuiInputListenerResult,
	type TuiMode,
	type TuiMouseButton,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	type TuiMouseEventType,
	type TuiStopOptions,
	type ViewportTUI,
} from "./tui.ts";
export {
	type AsyncTmuxCapabilityProbe,
	type TranscriptSelection,
	type TranscriptSelectionRange,
	TuiAltScreen,
	type TuiAltScreenOptions,
} from "./tui-alt-screen.ts";
export { TuiMainScreen, type TuiMainScreenRenderState } from "./tui-main-screen.ts";
// Utilities
export {
	getOsc8LinkAtColumn,
	hasVisibleText,
	replaceControlCharacters,
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "./utils.ts";
export type { WheelScrollLines } from "./wheel-scroll.ts";
